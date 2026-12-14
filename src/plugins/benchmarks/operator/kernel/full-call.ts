import type { VerifyResult } from "../../../../core/contracts/result.js";
import { VerificationError } from "../../../../core/errors/verification-error.js";
import { expectNonEmptyString, expectRecord } from "../../../../core/validation/input.js";
import { KERNEL_ENVIRONMENT_FIELDS } from "./strict.js";

import { parseReplayOptions, recordedEvidence } from "./recorded-timing.js";

type ExpectedReplay = {
  caseId: string; seed: number; warmup: number; repeat: number; rtol: number; atol: number;
  candidateSha256: string; referenceKind: string; replaySha256: string;
};

/** Only confirmed precision failures are scored. Unusable replay or timing evidence is an evaluation failure. */
export function kernelFullCallVerdict(value: unknown, expected: ExpectedReplay, request?: { recordedTiming?: unknown; hashes: Record<string, string> }) {
  const record = expectRecord(value, "full-call result");
  const { candidateSha256, referenceKind, ...protocol } = expected;
  if (record.operation !== "full-call" || record.candidateSha256 !== candidateSha256 || record.referenceKind !== referenceKind ||
      record.timingScope !== "all-invocations-npu-events" || typeof record.error !== "string")
    throw new VerificationError("Invalid full-call identity", {});
  if (record.status === "infrastructure_error")
    throw new VerificationError("Full-call infrastructure failure", { error: record.error });
  const valid = record.status === "passed";
  const result = expectRecord(record.fullCall, "full-call evidence");
  if ((!valid && record.status !== "incorrect") || result.precisionPassed !== valid ||
      Object.entries(protocol).some(([key, value]) => result[key] !== value))
    throw new VerificationError("Invalid full-call precision or replay protocol", {});
  let candidateAbiFailure;
  if (result.candidateAbiFailure !== undefined) {
    const failure = expectRecord(result.candidateAbiFailure, "candidate ABI failure");
    if (valid || !record.error) throw new VerificationError("Invalid candidate ABI failure", {});
    candidateAbiFailure = {
      hook: expectNonEmptyString(failure.hook, "candidate hook"),
      invocationId: failure.invocationId === null ? null : expectNonEmptyString(failure.invocationId, "invocation ID"),
    };
  }
  const ids = result.invocationIds;
  if (!Array.isArray(ids) || (candidateAbiFailure ? ids.length !== 0 : ids.length === 0) || new Set(ids).size !== ids.length)
    throw new VerificationError("Invalid full-call invocation IDs", {});
  const invocationIds = ids.map(id => expectNonEmptyString(id, "invocation ID"));
  const observed = expectRecord(result.environment, "full-call environment");
  const environment = Object.fromEntries(KERNEL_ENVIRONMENT_FIELDS.map(key =>
    [key, key === "triton" && observed[key] === null ? null : expectNonEmptyString(observed[key], key)]));
  if (!Array.isArray(result.samplesMs) || result.samplesMs.length !== (valid ? expected.repeat : 0))
    throw new VerificationError("Incomplete full-call samples", {});
  const samplesMs = result.samplesMs.map((ms: unknown) => {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) throw new VerificationError("Invalid full-call sample", {});
    return ms;
  });
  const meanMs = valid ? samplesMs.reduce((a, b) => a + b, 0) / samplesMs.length : null;
  if (meanMs === null ? result.meanMs !== null : (
    !Number.isFinite(meanMs) || typeof result.meanMs !== "number" || !Number.isFinite(result.meanMs) ||
    Math.abs(result.meanMs - meanMs) > 1e-12 * meanMs))
    throw new VerificationError("Invalid full-call mean", {});
  const options = request?.recordedTiming;
  if (options === undefined && (result.paired !== undefined || result.layouts !== undefined))
    throw new VerificationError("Unrequested recorded timing", {});
  const configured = options === undefined ? undefined : expectRecord(options, "recordedTiming");
  const pair = configured?.incumbent === undefined ? undefined : expectRecord(configured.incumbent, "incumbent");
  const evidence = valid && configured && request ? recordedEvidence(result, invocationIds, expected.warmup, expected.repeat,
    parseReplayOptions({ profileLayouts: configured.profileLayouts, ...(pair && { incumbent: {
      candidateRef: pair.candidateRef, measurementRef: pair.measurementRef, source: pair.source } }) }), request.hashes) : {};
  return { passed: valid, score: valid ? 1 : 0, details: {
    protocol: "kernel-full-call/v1", operation: "full-call", timingScope: "all-invocations-npu-events", candidateSha256,
    referenceKind, error: record.error, fullCall: {
      ...protocol, invocationIds, precisionPassed: valid, environment, samplesMs, meanMs, ...evidence,
      ...(candidateAbiFailure && { candidateAbiFailure }),
    },
  } } satisfies VerifyResult;
}
