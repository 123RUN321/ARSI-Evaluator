import { createHash } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, isAbsolute, posix, sep } from "node:path";
import type { Benchmark } from "../../../../core/contracts/benchmark.js";
import type { SourceLock, TaskRef, PreparedTask } from "../../../../core/contracts/task.js";
import type { EnvironmentSession, EnvironmentSpec } from "../../../../core/contracts/environment.js";
import type { SolveResult, VerifyResult, EvaluationKind } from "../../../../core/contracts/result.js";
import { expectRecord, expectNonEmptyString, expectPositiveInteger, rejectUnknown } from "../../../../core/validation/input.js";
import { type EffectiveConfig } from "../../../../core/contracts/config.js";
import type { HardwareKind } from "../../../../core/contracts/hardware.js";
import { lockedCandidateFiles, type KernelRequest } from "./runtime/request.js";
import { assertKernelHardware, createKernelBackend, type KernelBackend } from "./runtime/backend.js";
import { parseKernelSeeds } from "./runtime/seeds.js";
import { MAX_KERNEL_TIMER_MS } from "./runtime/execution.js";
import { parseKernelContract, kernelContractDigest } from "./strict.js";
import { parseReplayOptions } from "./recorded-timing.js";
import { kernelFullCallVerdict } from "./full-call.js";
import { kernelBenchVerdict, kernelVerdict, kernelProfileVerdict } from "./result.js";

import { parseAssessmentHotspots } from "./hotspots.js";

export function relativeFile(value: unknown, label: string): string {
  const path = expectNonEmptyString(value, label);
  if (isAbsolute(path) || path.includes("\\") || path.includes("\0") || path.split("/").some(p => p === ".." || p === "." || !p) || posix.normalize(path) !== path)
    throw new TypeError(`${label} must be a relative file without traversal`);
  return path;
}

function positiveTimer(value: unknown, name: string, millisecondsPerUnit = 1): number {
  const duration = expectPositiveInteger(value, name);
  if (duration * millisecondsPerUnit > MAX_KERNEL_TIMER_MS) throw new TypeError(`${name} exceeds the Node timer range`);
  return duration;
}

export function parseKernelConfig(value: unknown) {
  const c = expectRecord(value, "kernel");
  rejectUnknown(c, ["operation", "manifest", "python", "device", "seeds", "rtol", "atol", "warmup", "repeat", "timeoutSeconds", "outputLimitBytes", "cleanupGraceMs", "cleanupTimeoutMs", "profiling"], "kernel");
  const p = expectRecord(c.profiling ?? {}, "profiling");
  rejectUnknown(p, ["enabled", "collection", "warmup", "attemptTimeoutSeconds", "maxAttempts", "retryDelayMs", "roundNum", "msprofBin", "deviceName", "cacheEnabled", "cacheDir", "cacheMaxEntries"], "profiling");
  if (p.enabled !== undefined && typeof p.enabled !== "boolean") throw new TypeError("profiling.enabled must be boolean");
  if (p.cacheEnabled !== undefined && typeof p.cacheEnabled !== "boolean") throw new TypeError("profiling.cacheEnabled must be boolean");
  if (p.roundNum !== undefined && !Number.isSafeInteger(p.roundNum)) throw new TypeError("profiling.roundNum must be an integer");
  if (p.retryDelayMs !== undefined && (!Number.isSafeInteger(p.retryDelayMs) || Number(p.retryDelayMs) < 0))
    throw new TypeError("profiling.retryDelayMs must be a non-negative integer");
  const operations = ["evaluate", "precision", "bench", "profile", "full-call"] as const;
  const operation = operations.find(value => value === (c.operation ?? "evaluate"));
  if (operation === undefined)
    throw new TypeError("kernel.operation must be evaluate, precision, bench, profile or full-call");
  const independentProfile = operation === "profile";
  const independentBench = operation === "bench";
  const collection = p.collection === undefined ? "PipeTimeline,Default" : p.collection;
  if (collection !== "Default" && collection !== "PipeTimeline,Default")
    throw new TypeError("profiling.collection must be Default or PipeTimeline,Default");
  const profiling = {
    enabled: p.enabled ?? independentProfile,
    collection,
    warmup: expectPositiveInteger(p.warmup ?? 25, "profiling.warmup"),
    attemptTimeoutSeconds: positiveTimer(p.attemptTimeoutSeconds ?? 300, "profiling.attemptTimeoutSeconds", 1000),
    maxAttempts: expectPositiveInteger(p.maxAttempts ?? 2, "profiling.maxAttempts"),
    ...(p.retryDelayMs === undefined ? {} : { retryDelayMs: p.retryDelayMs as number }),
    roundNum: p.roundNum === undefined ? 1 : p.roundNum as number,
    cacheEnabled: p.cacheEnabled ?? !independentProfile,
    ...(p.cacheMaxEntries === undefined ? {} : { cacheMaxEntries: expectPositiveInteger(p.cacheMaxEntries, "profiling.cacheMaxEntries") }),
    ...(p.msprofBin === undefined ? {} : { msprofBin: expectNonEmptyString(p.msprofBin, "profiling.msprofBin") }),
    ...(p.deviceName === undefined ? {} : { deviceName: expectNonEmptyString(p.deviceName, "profiling.deviceName") }),
    ...(p.cacheDir === undefined ? {} : { cacheDir: expectNonEmptyString(p.cacheDir, "profiling.cacheDir") }),
  } as const;
  const timeoutSeconds = positiveTimer(c.timeoutSeconds ??
    (profiling.enabled ? profiling.maxAttempts * profiling.attemptTimeoutSeconds + 300 : 300), "timeoutSeconds", 1000);
  const processOptions = {
    ...(c.outputLimitBytes === undefined ? {} : { outputLimitBytes: expectPositiveInteger(c.outputLimitBytes, "outputLimitBytes") }),
    cleanupGraceMs: positiveTimer(c.cleanupGraceMs ?? 100, "cleanupGraceMs"),
    cleanupTimeoutMs: positiveTimer(c.cleanupTimeoutMs ?? 3000, "cleanupTimeoutMs"),
  };
  const nonnegative = (value: unknown, name: string) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new TypeError(`${name} must be finite and nonnegative`);
    return value;
  };
  const device = nonnegative(c.device ?? 0, "device");
  if (!Number.isSafeInteger(device)) throw new TypeError("device must be an integer");
  const seeds = parseKernelSeeds(c.seeds ?? (independentProfile || independentBench || operation === "full-call" ? [0] : [0, 1, 2]));
  if ((independentBench || operation === "full-call") && seeds.length !== 1) throw new TypeError(`Independent ${operation} requires a single seed`);
  if ((independentBench || operation === "full-call" || operation === "precision") && profiling.enabled)
    throw new TypeError(`kernel.operation=${operation} requires profiling.enabled=false; use operation=profile for diagnostics`);
  if (independentProfile) {
    if (seeds.length !== 1) throw new TypeError("Independent profile requires a single seed");
    if (!profiling.enabled) throw new TypeError("Independent profile requires profiling.enabled=true");
    if (profiling.cacheEnabled) throw new TypeError("Independent profile requires cacheEnabled=false; callers own evidence reuse");
  }
  return { operation, manifest: expectNonEmptyString(c.manifest, "manifest"),
    python: expectNonEmptyString(c.python ?? "python3", "python"), device, seeds,
    rtol: nonnegative(c.rtol ?? 0.001, "rtol"), atol: nonnegative(c.atol ?? 0.001, "atol"),
    warmup: expectPositiveInteger(c.warmup ?? (independentBench ? 25 : 5), "warmup"),
    repeat: expectPositiveInteger(c.repeat ?? (independentBench ? 100 : 20), "repeat"),
    ...processOptions,
    timeoutSeconds, profiling };
}
export type KernelConfig = ReturnType<typeof parseKernelConfig>;

export function parseKernelManifest(value: unknown) {
  const m = expectRecord(value, "kernel manifest");
  rejectUnknown(m, ["tasks"], "kernel manifest");
  if (!Array.isArray(m.tasks) || !m.tasks.length) throw new TypeError("Expected nonempty tasks");
  const ids = new Set<string>();
  return m.tasks.map((value, index) => {
    const t = expectRecord(value, `tasks[${index}]`);
    rejectUnknown(t, ["id", "problem", "candidate", "candidateRoot", "files", "referenceKind", "outputIndices", "contract", "replay", "format", "assessedHotspots", "recordedTiming"], "kernel task");
    if (t.format !== undefined && t.format !== "triton-ascend" && t.format !== "ascendc")
      throw new TypeError("Unknown kernel task format");
    if (t.assessedHotspots !== undefined && t.format !== "ascendc") throw new TypeError("Assessed hotspots require format ascendc");
    const id = expectNonEmptyString(t.id, "task.id");
    if (ids.has(id)) throw new TypeError(`Duplicate kernel task: ${id}`);
    ids.add(id);
    if (t.referenceKind !== "pytorch" && t.referenceKind !== "original-kernel") throw new TypeError("referenceKind must be pytorch or original-kernel");
    const files = t.files ?? [];
    if (!Array.isArray(files)) throw new TypeError("files must be an array");
    const indices = t.outputIndices;
    if (indices !== undefined && (!Array.isArray(indices) || !indices.length || indices.some(i => !Number.isSafeInteger(i) || i < 0) || new Set(indices).size !== indices.length))
      throw new TypeError("outputIndices must be unique nonnegative integers");
    const problem = relativeFile(t.problem, "problem");
    const candidate = relativeFile(t.candidate, "candidate");
    const candidateRoot = relativeFile(t.candidateRoot, "candidateRoot");
    if (!candidate.startsWith(`${candidateRoot}/`) || problem === candidateRoot || problem.startsWith(`${candidateRoot}/`))
      throw new TypeError("candidateRoot must contain the candidate and exclude the reference");
    const replay = t.replay === undefined ? undefined : relativeFile(t.replay, "replay");
    if (replay !== undefined && (replay === problem || replay === candidateRoot || replay.startsWith(`${candidateRoot}/`)))
      throw new TypeError("replay must be a separate task-owned file outside candidateRoot");
    const recordedTiming = t.recordedTiming === undefined ? undefined : parseReplayOptions(t.recordedTiming);
    if (recordedTiming && (!replay || t.format !== "ascendc")) throw new TypeError("recordedTiming requires Ascend C replay");
    if (recordedTiming && files.some(f => typeof f === "string" && f.startsWith(candidateRoot + "/") && f !== candidate))
      throw new TypeError("recordedTiming requires a single candidate file");
    if (recordedTiming?.incumbent) {
      const source = relativeFile(recordedTiming.incumbent.source, "incumbent.source");
      if ([problem, replay, candidateRoot].includes(source) || source.startsWith(candidateRoot + "/") || files.includes(source))
        throw new TypeError("Expected an independent incumbent file");
    }
    return { id, problem, candidate, candidateRoot, ...(recordedTiming && { recordedTiming }), ...(t.format === undefined ? {} : { format: t.format }),
      ...(t.assessedHotspots === undefined ? {} : { assessedHotspots: parseAssessmentHotspots(t.assessedHotspots) }),
      ...(replay === undefined ? {} : { replay }),
      files: files.map(f => relativeFile(f, "files")), referenceKind: t.referenceKind,
      ...(t.contract === undefined ? {} : { contract: parseKernelContract(t.contract) }),
      ...(indices === undefined ? {} : { outputIndices: indices as number[] }) };
  });
}
export type KernelTask = ReturnType<typeof parseKernelManifest>[number];

const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export class KernelBenchmark implements Benchmark {
  readonly evaluationKind: EvaluationKind;
  readonly validateSourceOnCompletedResume = true;
  private readonly backend: KernelBackend;
  constructor(private readonly config: KernelConfig, hardware: HardwareKind = "npu") {
    this.backend = createKernelBackend(hardware, config);
    this.evaluationKind = (config.operation === "profile" || config.operation === "bench") ? "performance" : "quality";
  }

  validateRun(config: EffectiveConfig): void {
    assertKernelHardware(config.hardware ?? "npu");
    if (config.environment.name !== "local" || config.scheduler.name !== "local" || (config.scheduler.config.concurrency ?? 1) !== 1)
      throw new TypeError("kernel requires local environment and local scheduler concurrency 1");
    if (config.solver.name !== "kernel-replay") throw new TypeError("kernel requires the locked kernel-replay solver");
    if (config.verifier !== undefined) throw new TypeError("kernel uses its built-in verifier; remove benchmark.verifier");
  }

  private async dataFile(path: string, regular = false): Promise<string> {
    const root = await realpath(dirname(this.config.manifest));
    if (regular) {
      const parts = path.split("/");
      for (let index = 0; index < parts.length; index++) {
        const item = await lstat(join(root, ...parts.slice(0, index + 1)));
        if (item.isSymbolicLink() || (index === parts.length - 1 ? !item.isFile() : !item.isDirectory()))
          throw new TypeError(`Candidate source must be a safe regular file: ${path}`);
      }
    }
    const file = await realpath(join(root, path));
    const rel = relative(root, file);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("Kernel data file escapes manifest directory");
    return file;
  }

  async resolveSource(previous: SourceLock | null, signal: AbortSignal): Promise<SourceLock> {
    signal.throwIfAborted();
    const manifest = await readFile(this.config.manifest);
    const tasks = parseKernelManifest(JSON.parse(manifest.toString("utf8")));
    const paths = [...new Set(tasks.flatMap(t => [t.problem, t.candidate, ...t.files, ...(t.replay ? [t.replay] : []), ...(t.recordedTiming?.incumbent ? [t.recordedTiming.incumbent.source] : [])]))].sort();
    const files = [{ path: "manifest.json", sha256: digest(manifest), origin: this.config.manifest }];
    for (const path of paths) {
      signal.throwIfAborted();
      const origin = await this.dataFile(path, tasks.some(task => path.startsWith(`${task.candidateRoot}/`) || task.replay === path || task.recordedTiming?.incumbent?.source === path));
      files.push({ path: `data/${path}`, sha256: digest(await readFile(origin)), origin });
    }
    for (const { path, origin } of this.backend.runtimeFiles(tasks.some(task => !!task.recordedTiming))) {
      files.push({ path, origin, sha256: digest(await readFile(origin)) });
    }
    const revision = digest(JSON.stringify(files.map(({ path, sha256 }) => ({ path, sha256 }))));
    if (previous && (previous.source !== "kernel-v1" || previous.revision !== revision)) throw new Error("Kernel evaluation source changed since locking");
    signal.throwIfAborted();
    return { source: "kernel-v1", revision, files, metadata: { tasks } };
  }

  async *enumerate(source: SourceLock, signal: AbortSignal): AsyncIterable<TaskRef> {
    for (const task of parseKernelManifest(source.metadata)) {
      signal.throwIfAborted();
      yield { id: task.id, recordKey: task.id };
    }
  }

  async prepare(ref: TaskRef, source: SourceLock, signal: AbortSignal): Promise<PreparedTask> {
    await this.resolveSource(source, signal);
    const task = parseKernelManifest(source.metadata).find(t => t.id === ref.id && t.id === ref.recordKey);
    if (!task) throw new Error("Unknown kernel task reference");
    const file = (path: string) => {
      const item = source.files.find(f => f.path === path);
      if (!item) throw new Error(`Missing locked file: ${path}`);
      return item;
    };
    const candidate = file(`data/${task.candidate}`);
    if (this.config.operation === "full-call" && task.replay === undefined) throw new Error("Full-call requires a task replay adapter");
    if (task.recordedTiming && !["evaluate", "full-call"].includes(this.config.operation))
      throw new TypeError("recordedTiming only supports evaluate and full-call");
    const pair = task.recordedTiming?.incumbent;
    const selected = [...new Set([...(pair ? [pair.source] : []), task.problem, ...task.files, ...(task.replay ? [task.replay] : [])])].map(path => file(`data/${path}`))
      .filter(item => item.path !== candidate.path);
    selected.push(...this.backend.runtimeFiles(!!task.recordedTiming).map(item => file(item.path)));
    const hashes = Object.fromEntries([...selected.map(f => [f.path, f.sha256]), [candidate.path, candidate.sha256]]);
    const candidateRoot = `data/${task.candidateRoot}`;
    const candidateTreeSha256 = task.format === "ascendc" ? digest(JSON.stringify({
      entry: posix.relative(candidateRoot, candidate.path), files: lockedCandidateFiles({ candidateRoot, hashes }),
    })) : undefined;
    if (task.format === "ascendc") {
      if (this.config.seeds.length !== 1) throw new Error("Ascend C assessment requires one timing seed per case");
      if (this.config.operation === "evaluate" && !task.contract) throw new Error("Ascend C assessment requires a strict contract");
      if (this.config.operation === "profile") {
        const observed = task.assessedHotspots;
        if (!observed || observed.candidateSha256 !== candidate.sha256 || observed.candidateTreeSha256 !== candidateTreeSha256 ||
            observed.caseId !== task.id || observed.seed !== this.config.seeds[0])
          throw new Error("Ascend C profile requires assessed hotspots for this candidate tree, case and seed; rerun evaluate before profiling");
      } else if (task.assessedHotspots) throw new Error("Only an independent profile accepts assessed hotspots");
    }
    const env = (initialFiles: EnvironmentSpec["initialFiles"]): EnvironmentSpec => ({ workdir: ".", image: null, runtime: [], initialFiles,
      env: this.backend.environment() });
    return {
      input: { id: task.id, prompt: "Submit the frozen kernel artifact for independent evaluation.", payload: { candidateSha256: candidate.sha256 } },
      verification: { ...(task.format === undefined ? {} : { format: task.format }),
        ...(task.assessedHotspots === undefined ? {} : { assessedHotspots: task.assessedHotspots }), caseId: task.id, operation: this.config.operation, candidate: candidate.path, dataRoot: "data", candidateSha256: candidate.sha256,
        candidateRoot, ...(candidateTreeSha256 && { candidateTreeSha256 }), ...(task.replay ? { replay: `data/${task.replay}` } : {}),
        ...(task.recordedTiming && { recordedTiming: { profileLayouts: task.recordedTiming.profileLayouts,
          ...(pair && { incumbent: { ...pair, source: "data/" + pair.source, sha256: file("data/" + pair.source).sha256 } }) } }),
        files: selected.map(f => ({ source: f.origin, target: f.path })),
        problem: `data/${task.problem}`, referenceKind: task.referenceKind, outputIndices: task.outputIndices ?? null,
        seeds: this.config.seeds, rtol: this.config.rtol, atol: this.config.atol, warmup: this.config.warmup, repeat: this.config.repeat,
        profiling: this.config.profiling,
        ...(task.contract === undefined ? {} : { contract: task.contract, contractSha256: kernelContractDigest(task.contract) }),
        hashes },
      solveEnv: env([{ source: candidate.origin, target: candidate.path }]),
      verifyEnv: null, transfer: null, verificationMode: "shared",
      artifactCollection: { kind: "artifacts", workdir: ".", paths: [candidate.path] },
      phaseTimeoutSeconds: { verify: this.config.timeoutSeconds },
    };
  }

  async verify(task: PreparedTask, result: SolveResult, session: EnvironmentSession | null, signal: AbortSignal): Promise<VerifyResult> {
    if (!session) throw new Error("Kernel verification requires a private environment session");
    const { files, ...descriptor } = expectRecord(task.verification, "kernel verification descriptor");
    const hashes = Object.fromEntries(Object.entries(expectRecord(descriptor.hashes, "kernel source hashes"))
      .map(([path, hash]) => [path, expectNonEmptyString(hash, "locked source hash")]));
    const request: KernelRequest = { ...descriptor, hashes, candidateRoot: expectNonEmptyString(descriptor.candidateRoot, "candidateRoot") };
    if (result.finalText !== request.candidateSha256) throw new Error("Solver submitted a different kernel identity");
    const active = AbortSignal.any([signal, AbortSignal.timeout(this.config.timeoutSeconds * 1000)]);
    if (!Array.isArray(files)) throw new Error("Missing verifier files");
    // Local sessions cannot restore archives; inject private materials only after the Solver finishes.
    for (const item of files) {
      const file = expectRecord(item, "verifier file");
      if (typeof file.source !== "string" || typeof file.target !== "string") throw new Error("Invalid verifier file");
      await session.upload(file.source, file.target, active);
    }
    const value = await this.backend.execute(request, session, active);
    const candidateFiles = lockedCandidateFiles(request);
    if (this.config.operation === "profile") {
      const verdict = kernelProfileVerdict(value, String(request.candidateSha256), String(request.referenceKind), {
        caseId: String(request.caseId), seed: this.config.seeds[0]!, warmup: this.config.profiling.warmup ?? 25,
        collection: this.config.profiling.collection,
        ...(request.assessedHotspots === undefined ? {} : { assessedHotspots: parseAssessmentHotspots(request.assessedHotspots) }),
        inputUnmodified: request.contract === undefined || parseKernelContract(request.contract).inputUnmodified,
        problemSha256: expectNonEmptyString(hashes[String(request.problem)], "problem source hash"),
        candidateFiles,
        ...(request.contractSha256 === undefined ? {} : { contractSha256: String(request.contractSha256) }),
      });
      await writeFile(join(session.verifierOutputDir, "kernel-profile-result.json"), JSON.stringify(verdict.details, null, 2), "utf8");
      return verdict;
    }
    const replayVerdict = (raw: unknown) => kernelFullCallVerdict(raw, {
      caseId: String(request.caseId), seed: this.config.seeds[0]!, warmup: this.config.warmup, repeat: this.config.repeat,
      atol: this.config.atol, rtol: this.config.rtol, candidateSha256: String(request.candidateSha256),
      referenceKind: String(request.referenceKind), replaySha256: expectNonEmptyString(hashes[String(request.replay)], "replay source hash"),
    }, request);
    if (this.config.operation === "full-call") return replayVerdict(value);
    if (this.config.operation === "bench")
      return kernelBenchVerdict(value, String(request.candidateSha256), String(request.referenceKind));
    const strict = kernelVerdict(value, String(request.candidateSha256), String(request.referenceKind), candidateFiles, this.config.profiling.enabled,
      request.contract === undefined ? undefined : { contract: parseKernelContract(request.contract), protocol: this.config }, this.config.operation,
      request.format === "ascendc" ? { caseId: String(request.caseId), seed: this.config.seeds[0]!,
        candidateTreeSha256: expectNonEmptyString(request.candidateTreeSha256, "candidate tree digest") } : undefined);
    if (!request.recordedTiming || !strict.passed) return strict;
    const recorded = replayVerdict(await this.backend.execute({ ...request, operation: "full-call" }, session, active));
    if (!strict.details || typeof strict.details !== "object" || Array.isArray(strict.details))
      throw new Error("Missing strict evidence");
    // Keep strict timing for diagnostics. Its single-case reference cannot establish a replay speedup.
    const { assessment, hotspots, profiling, profilingRequested, ...strictTiming } = strict.details;
    const replay = recorded.details;
    return { ...recorded, details: {
      protocol: "kernel-v1", operation: this.config.operation, candidateSha256: replay.candidateSha256, referenceKind: replay.referenceKind,
      ...(assessment && { assessment }), ...(hotspots && { hotspots }),
      ...(profilingRequested && { profilingRequested }), ...(profiling && { profiling }),
      status: recorded.passed ? "passed" : "incorrect", error: replay.error, timingScope: replay.timingScope,
      candidateMs: replay.fullCall.meanMs, referenceMs: null, speedup: null, strictTiming, recordedTiming: replay,
    } };
  }
}
