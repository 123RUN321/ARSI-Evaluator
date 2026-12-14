// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../../../core/validation/input.js";
import { VerificationError } from "../../../../core/errors/verification-error.js";

export type ReplayOptions = {
  profileLayouts: boolean;
  incumbent?: { source: string; candidateRef: string; measurementRef: string };
};

export function parseReplayOptions(value: unknown): ReplayOptions {
  const options = expectRecord(value, "recordedTiming");
  rejectUnknown(options, ["profileLayouts", "incumbent"], "recordedTiming");
  if (typeof options.profileLayouts !== "boolean") throw new TypeError("recordedTiming.profileLayouts must be boolean");
  const profileLayouts = options.profileLayouts;
  if (options.incumbent === undefined) return { profileLayouts };
  const pair = expectRecord(options.incumbent, "incumbent");
  rejectUnknown(pair, ["source", "measurementRef", "candidateRef"], "incumbent");
  return { profileLayouts, incumbent: {
    source: expectNonEmptyString(pair.source, "incumbent.source"),
    measurementRef: expectNonEmptyString(pair.measurementRef, "incumbent.measurementRef"),
    candidateRef: expectNonEmptyString(pair.candidateRef, "incumbent.candidateRef"),
  } };
}

function invalid(reason: string): never {
  throw new VerificationError("Invalid recorded timing: " + reason, {});
}

function list(value: unknown, count: number): unknown[] {
  if (!Array.isArray(value) || value.length !== count) invalid("sample count");
  return value;
}

function duration(ms: unknown, allowZero = false): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || (allowZero ? ms < 0 : ms <= 0)) invalid("duration");
  return ms;
}

function order(value: unknown, count: number) {
  return list(value, count).map((v, i) => {
    const expected = i % 2 === 0 ? "AB" : "BA";
    if (v !== expected) invalid("pair order");
    return expected;
  });
}

export function recordedEvidence(result: Record<string, unknown>, ids: string[], warmup: number, repeat: number,
  options: ReplayOptions, hashes: Record<string, string>) {
  const warmupSamplesMs = list(result.warmupSamplesMs, warmup).map(v => duration(v));
  const pair = options.incumbent;
  if (!!pair !== (result.paired !== undefined)) invalid("pair presence");
  const unavailable = result.layoutUnavailable;
  if (unavailable !== undefined && (unavailable !== "unsupported-layout" || result.layouts !== undefined ||
      result.layoutTrace !== undefined)) invalid("layout status");
  if (options.profileLayouts !== (result.layouts !== undefined || unavailable !== undefined)) invalid("layout presence");
  const layoutKeys = new Set<string>();
  const used = new Set<string>();
  const evidence = () => {
    const p = expectRecord(result.paired, "paired");
    if (!pair || p.candidateRef !== pair.candidateRef || p.measurementRef !== pair.measurementRef ||
        !hashes[pair.source] || p.sha256 !== hashes[pair.source] || typeof p.runtimeSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(p.runtimeSha256) || p.runtimeSha256 === p.sha256) invalid("incumbent identity");
    const samplesMs = list(p.samplesMs, repeat).map(v => duration(v));
    const meanMs = samplesMs.reduce((a, b) => a + b, 0) / repeat;
    if (!Number.isFinite(meanMs) || Math.abs(duration(p.meanMs) - meanMs) > meanMs * 1e-12) invalid("incumbent mean");
    return { measurementRef: pair.measurementRef, candidateRef: pair.candidateRef, sha256: hashes[pair.source]!,
      runtimeSha256: p.runtimeSha256, samplesMs, meanMs, order: order(p.order, repeat), warmupOrder: order(p.warmupOrder, warmup),
      warmupSamplesMs: list(p.warmupSamplesMs, warmup).map(v => duration(v)) };
  };
  const trace = result.layoutTrace === undefined ? undefined : expectRecord(result.layoutTrace, "layout trace");
  if (trace) rejectUnknown(trace, trace.status === "completed" ? ["status", "sha256"] : ["status", "reason"], "layout trace");
  if (trace?.status === "unavailable" && trace.reason !== "profiler-setup" && trace.reason !== "trace-association")
    invalid("layout trace reason");
  if (trace && (!options.profileLayouts || (trace.status !== "unavailable" &&
      (trace.status !== "completed" || typeof trace.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(trace.sha256)))))
    invalid("layout trace");
  const layouts = () => {
    if (!Array.isArray(result.layouts) || result.layouts.length > 64) invalid("layout groups");
    const positions = new Map(ids.map((id, index) => [id, index]));
    const groups = result.layouts.map(raw => {
      const row = expectRecord(raw, "layout");
      const key = expectNonEmptyString(row.key, "layout.key");
      if (key.length > 256 || layoutKeys.has(key)) invalid("layout key");
      layoutKeys.add(key);
      if (!Array.isArray(row.invocationIds) || !row.invocationIds.length) invalid("layout IDs");
      // Calls with the same layout may be interleaved. Preserve their relative order within each group.
      let previous = -1;
      const invocationIds = row.invocationIds.map(rawId => {
        const id = expectNonEmptyString(rawId, "layout invocation");
        const position = positions.get(id);
        if (used.has(id) || position === undefined) invalid("layout coverage");
        if (position <= previous) invalid("layout invocation order");
        previous = position;
        used.add(id);
        return id;
      });
      if (row.representative !== invocationIds[0]) invalid("layout representative");
      const samples = list(row.samples, repeat).map(v => {
        const x = expectRecord(v, "layout sample");
        return { resetUs: duration(x.resetUs, true), submitUs: duration(x.submitUs, true), deviceUs: duration(x.deviceUs) };
      });
      if ((trace?.status === "completed") !== (row.deviceTrace !== undefined)) invalid("layout trace coverage");
      const device = () => {
        const entry = expectRecord(row.deviceTrace, "device trace");
        rejectUnknown(entry, ["durationUs", "aiv_time(us)", "aiv_vec_ratio", "aiv_scalar_ratio", "aiv_mte2_ratio", "aiv_mte3_ratio"], "device trace");
        duration(entry.durationUs);
        return Object.fromEntries(Object.entries(entry).map(([name, value]) => [name, duration(value, true)]));
      };
      return { key, representative: invocationIds[0]!, invocationIds, samples,
        ...(row.deviceTrace !== undefined && { deviceTrace: device() }) };
    });
    if (used.size !== ids.length) invalid("missing layout");
    return groups;
  };
  return { warmupSamplesMs, ...(trace && { layoutTrace: trace }), ...(pair && { paired: evidence() }), ...(unavailable !== undefined ? { layoutUnavailable: unavailable } : options.profileLayouts && { layouts: layouts() }) };
}
