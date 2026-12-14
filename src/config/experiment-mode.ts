import type { ExperimentMode } from "../core/contracts/config.js";
import { expectNonEmptyString, expectRecord, parseMode, rejectUnknown } from "../core/validation/input.js";
import { profileChain, type ConfigProfile } from "./profile-schema.js";

export function validateBenchmarkMode(name: string, mode: ExperimentMode, profiles: readonly ConfigProfile[]): ConfigProfile[] {
  const chain = profiles.some(p => p.role === "benchmark" && p.id === name) ? profileChain(profiles, "benchmark", name) : [];
  const expected = chain.findLast(p => p.mode)?.mode ?? "harness";
  if (mode !== expected) throw new TypeError(`benchmark ${name} requires mode: ${expected} (selected ${mode})`);
  return chain;
}

function forbidden(row: Record<string, unknown>, fields: string[], prefix: string, message: string) {
  for (const key of fields) if (Object.hasOwn(row, key)) throw new TypeError(prefix + key + " " + message);
}

/** Validate the public document before reading a target file or expanding private plugin options. */
export function validateExperiment(source: Record<string, unknown>, profiles?: readonly ConfigProfile[]) {
  rejectUnknown(source, ["mode", "target", "hardware", "deployment", "gateways", "services", "benchmark", "environment", "scheduler", "store", "metrics", "reporter", "run", "output"], "configuration");
  const mode = parseMode(source.mode);
  if (mode !== "harness") forbidden(source, ["gateways"], "", "requires harness mode");
  const b = typeof source.benchmark === "string" ? { name: source.benchmark } : expectRecord(source.benchmark, "benchmark");
  const name = expectNonEmptyString(b.name, "benchmark.name");
  const chain = profiles ? validateBenchmarkMode(name, mode, profiles) : [];
  forbidden(b, ["evaluationScenario"], "benchmark.", "is chosen internally from the benchmark profile");
  if (mode !== "infer-engine") {
    forbidden(b, ["workload", "concurrency", "collect", "profiling"], "benchmark.", "requires mode: infer-engine");
    forbidden(source, ["target"], "", "requires mode: infer-engine");
    if (mode === "operator") {
      forbidden(source, ["services"], "", "is unused for local operator evaluation");
      forbidden(b, ["solver", "verifier", "scenario"], "benchmark.", "is supplied by the operator profile");
    }
    return chain;
  }
  forbidden(source, ["services"], "", "belongs in target.service");
  forbidden(b, ["scenario", "solver", "verifier"], "benchmark.", "is selected by the workload and target");
  const run = expectRecord(source.run ?? {}, "run");
  forbidden(run, ["taskIds", "maxTasks", "offset", "sampling", "includeTaskAnswer", "scoreAfterSolveTimeout", "verifyTimeoutSeconds"], "run.", "is a task option; select the load with benchmark.workload.requests or benchmark.workload.traces");
  if (typeof source.scheduler === "object") {
    const scheduler = expectRecord(source.scheduler, "scheduler");
    forbidden(scheduler, ["concurrency"], "scheduler.", "is fixed by the profile; use benchmark.concurrency");
    forbidden(expectRecord(scheduler.config ?? {}, "scheduler.config"), ["concurrency"], "scheduler.config.", "is fixed by the profile; use benchmark.concurrency");
  }
  if (source.target === undefined) throw new TypeError("mode: infer-engine requires target");
  const workload = expectRecord(b.workload, "benchmark.workload");
  const type = expectNonEmptyString(workload.type, "benchmark.workload.type");
  const preset = chain.findLast(p => p.workloads?.[type])?.workloads?.[type];
  if (profiles && !preset) throw new TypeError("Unknown benchmark.workload.type " + type + " for " + name);
  if (preset) rejectUnknown(workload, ["type", ...Object.keys(preset.fields)], "benchmark.workload");
  const dataOnly = preset?.dataOnlyActions?.includes(String(workload.action));
  if (dataOnly) forbidden(b, ["concurrency", "collect"], "benchmark.", "cannot be set for a data-only workload");
  const mapped = chain.flatMap(profile => Object.values(profile.workloads ?? {}).flatMap(mapping =>
    [...Object.values(mapping.fields).map(path => path.split(".")[0]!), ...Object.keys(mapping.defaults)]));
  const config = expectRecord(b.config ?? {}, "benchmark.config");
  forbidden(config, ["mode", "measurementMode", "workload", "concurrency", "profiling", "serviceProfiler", "traceCount", "datasets",
    "dataCount", "durationSeconds", "nativeArgs", "nativeConcurrency", "configFile", "remoteConfigFile", "multimodalGeneration", "multimodalManifest", "multimodalAction",
    ...mapped], "benchmark.config.", "belongs in benchmark.workload, benchmark.concurrency, benchmark.collect or benchmark.profiling");
  return chain;
}
