import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { parseKernelConfig, parseKernelManifest } from "../../src/plugins/benchmarks/operator/kernel/index.js";
import { kernelFullCallVerdict } from "../../src/plugins/benchmarks/operator/kernel/full-call.js";

test("full-call replay locks a separate task adapter and measures one selected seed", () => {
  expect(parseKernelConfig({ operation: "full-call", manifest: "tasks.json" }).seeds).toEqual([0]);
  expect(() => parseKernelConfig({ operation: "full-call", manifest: "tasks.json", seeds: [4, 5] })).toThrow(/single seed/i);
  const task = { id: "case", candidate: "src/kernel.py", candidateRoot: "src", problem: "problem.py", referenceKind: "pytorch", replay: "replay.py" };
  expect(parseKernelManifest({ tasks: [task] })[0]?.replay).toBe("replay.py");
  expect(() => parseKernelManifest({ tasks: [{ ...task, replay: "src/kernel.py" }] })).toThrow(/replay/);
});

test("native full-call verdict distinguishes precision failures, infrastructure errors and invalid samples", () => {
  const expected = { caseId: "case", seed: 42, warmup: 1, repeat: 2, rtol: .001, atol: .001, candidateSha256: "a".repeat(64), replaySha256: "b".repeat(64), referenceKind: "pytorch" };
  const fullCall = { ...expected, precisionPassed: true, invocationIds: ["i0"], samplesMs: [1, 3], meanMs: 2,
    environment: { python: "v", torch: "v", torchNpu: "v", triton: "v", cann: "v", driver: "v", device: "npu", visibleDevices: "0" } };
  const value = { ...expected, operation: "full-call", timingScope: "all-invocations-npu-events", status: "passed", error: "", fullCall };
  expect(kernelFullCallVerdict(value, expected)).toMatchObject({ passed: true, details: { protocol: "kernel-full-call/v1", fullCall: { samplesMs: [1, 3], meanMs: 2 } } });
  const nativeOnly = { ...value, fullCall: { ...fullCall, environment: { ...fullCall.environment, triton: null } } };
  expect(kernelFullCallVerdict(nativeOnly, expected).passed).toBe(true);
  expect(() => kernelFullCallVerdict({ ...value, fullCall: { ...fullCall, environment: { ...fullCall.environment, driver: null } } }, expected)).toThrow();
  for (const patch of [{ samplesMs: [1] }, { samplesMs: [0, 4] }, { meanMs: 3 }, { seed: 0 }, { replaySha256: "wrong" }, { invocationIds: ["a", "a"] }])
    expect(() => kernelFullCallVerdict({ ...value, fullCall: { ...fullCall, ...patch } }, expected)).toThrow();
  expect(kernelFullCallVerdict({ ...value, status: "incorrect", error: "mismatch", fullCall: { ...fullCall, precisionPassed: false, meanMs: null, samplesMs: [] } }, expected).passed).toBe(false);
  const abi = { ...value, status: "incorrect", error: "missing recorded argument", fullCall: {
    ...fullCall, precisionPassed: false, meanMs: null, samplesMs: [], invocationIds: [],
    candidateAbiFailure: { hook: "launch", invocationId: "record-3" },
  } };
  expect(kernelFullCallVerdict(abi, expected)).toMatchObject({ passed: false,
    details: { fullCall: { candidateAbiFailure: { hook: "launch", invocationId: "record-3" }, invocationIds: [] } } });
  expect(() => kernelFullCallVerdict({ ...abi, fullCall: { ...abi.fullCall, candidateAbiFailure: undefined } }, expected)).toThrow();
  expect(() => kernelFullCallVerdict({ ...value, status: "infrastructure_error" }, expected)).toThrow(/infrastructure/);
});

const python = process.platform === "win32" ? "python" : "python3";
test.skipIf(spawnSync(python, ["--version"]).status !== 0)("whole-call NPU timing includes output reset and checks the recorded precision cases", () => {
  execFileSync(python, [fileURLToPath(new URL("./test_kernel_full_call.py", import.meta.url))], {timeout: 5000});
});

test("paired timing checks ordered windows, identity, layout coverage and independent means", () => {
  const source = "data/incumbent.py";
  const incumbent = { source, measurementRef: "m1", candidateRef: "c1", sha256: "c".repeat(64) };
  const request = { recordedTiming: { profileLayouts: true, incumbent }, hashes: { [source]: incumbent.sha256 } };
  const expected = { caseId: "case", seed: 3, warmup: 1, repeat: 2, rtol: .001, atol: .001,
    candidateSha256: "a".repeat(64), replaySha256: "b".repeat(64), referenceKind: "pytorch" };
  const paired = { ...incumbent, runtimeSha256: "d".repeat(64), order: ["AB", "BA"], warmupOrder: ["AB"],
    warmupSamplesMs: [7], samplesMs: [4, 6], meanMs: 5 };
  const layouts = [{ key: "wide", representative: "x", invocationIds: ["x", "y"],
    samples: [1, 2].map(deviceUs => ({ deviceUs, resetUs: 0, submitUs: 1 })) }];
  const fullCall = { ...expected, paired, layouts, precisionPassed: true, invocationIds: ["x", "y"],
    warmupSamplesMs: [9], samplesMs: [2, 4], meanMs: 3, environment: {
      python: "v", torch: "v", torchNpu: "v", triton: null, cann: "v", driver: "v", device: "npu", visibleDevices: "0" } };
  const check = (patch: object) => kernelFullCallVerdict({ ...expected, operation: "full-call", error: "",
    timingScope: "all-invocations-npu-events", status: "passed", fullCall: { ...fullCall, ...patch } }, expected, request);
  expect(check({})).toMatchObject({ details: { fullCall: { meanMs: 3, paired: { meanMs: 5 }, layouts } } });
  const layoutTrace = { status: "completed", sha256: "f".repeat(64) };
  const traced = [{ ...layouts[0], deviceTrace: { durationUs: 6, aiv_vec_ratio: 0.75 } }];
  expect(check({ layoutTrace, layouts: traced })).toMatchObject({ details: { fullCall: { layoutTrace, layouts: traced } } });
  expect(check({ layoutTrace: {status:"unavailable",reason:"profiler-setup"} }).passed).toBe(true);
  expect(check({ layouts:undefined, layoutUnavailable:"unsupported-layout" }).passed).toBe(true);
  expect(() => check({ layoutUnavailable:"unsupported-layout" })).toThrow();
  expect(() => check({ layoutTrace })).toThrow();
  expect(() => check({ layouts: traced })).toThrow();
  expect(() => check({ layoutTrace, layouts: [{ ...layouts[0], deviceTrace: { durationUs: -1 } }] })).toThrow();
  for (const patch of [{ order: ["AB", "AB"] }, { sha256: "bad" }, { measurementRef: "other" },
    { samplesMs: [3] }, { meanMs: 7 }, { samplesMs: [0, 10] }])
    expect(() => check({ paired: { ...paired, ...patch } })).toThrow();
  for (const patch of [{ layouts: [] }, { paired: undefined }, { warmupSamplesMs: [] }])
    expect(() => check(patch)).toThrow();
});

test("SDK exposes recorded timing without enabling it for older manifests", async () => {
  const { parseKernelRecordedTiming } = await import("../../src/index.js");
  expect(parseKernelRecordedTiming({profileLayouts: false})).toEqual({profileLayouts: false});
  expect(() => parseKernelRecordedTiming({profileLayouts: "false"})).toThrow();
});

test("recorded comparisons require an isolated source outside the editable tree", () => {
  const task = { id: "case", format: "ascendc", candidate: "src/kernel.py", candidateRoot: "src",
    problem: "problem.py", referenceKind: "pytorch", replay: "replay.py" };
  const parse = (source: string) => parseKernelManifest({ tasks: [{ ...task, recordedTiming: {
    profileLayouts: false, incumbent: { source, measurementRef: "m", candidateRef: "c" } } }] });
  expect(() => parseKernelManifest({ tasks: [{...task, files:["src/helpers.py"],
    recordedTiming:{profileLayouts:false}}] })).toThrow(/single candidate/);
  expect(parse("incumbent.py")[0]?.recordedTiming?.incumbent?.candidateRef).toBe("c");
  for (const path of ["src/kernel.py", "problem.py", "../outside", "replay.py"]) expect(() => parse(path)).toThrow();
});
