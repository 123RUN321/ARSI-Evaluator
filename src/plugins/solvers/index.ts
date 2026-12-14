import { frozenSource } from "../../runtimes/shared/latest.js";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveAgentXPython } from "../../runtimes/agentx/runtime.js";
import { checkHostTelemetry } from "../../runtimes/agentx/host-telemetry.js";
import { parseTelemetryConfig } from "../benchmarks/inference-engine/agentx/evidence/telemetry.js";
import { modelWithLimits, type AgentLimits } from "./agent-limits.js";
import { pickSolverToolPolicy } from "../../core/validation/solver-tool-policy.js";
import { agentXTarget, recommendationTarget } from "./inference-targets.js";
import type { Context } from "@deepseek-ai/cordis";
import { SimpleAgentSolver, parseSimpleAgentConfig } from "./simpleagent.js";
import { ChoiceLogprobsSolver, parseChoiceLogprobsConfig } from "./choice-logprobs.js";
import { AgentBundleSolver, parseAgentBundleConfig } from "./agentbundle.js";
import { expectRecord, rejectUnknown } from "../../core/validation/input.js";
import { bindSolverService, type PluginFactoryContext } from "../../core/contracts/plugin.js";
import { AgentXReplaySolver, parseAgentXReplayConfig } from "./agentx-replay.js";
import { KernelReplaySolver } from "./kernel-replay.js";
import { RecommendationSolver, parseRecommendationSolverConfig } from "./recommendation.js";
import { CodexSolver, parseCodexConfig } from "./codex.js";
import { ClaudeCodeSolver, parseClaudeCodeConfig } from "./claudecode.js";
import { ZCodeSolver, parseZCodeConfig } from "./zcode.js";
import { TraeSolver, parseTraeConfig } from "./trae.js";
import { CodeBuddySolver, parseCodeBuddyConfig } from "./codebuddy.js";
import { NativeCodeSolver, parseNativeCodeConfig } from "./native-code.js";
import type { Solver } from "../../core/contracts/solver.js";
import type { SolverRuntimeInspection } from "../../core/contracts/experiment-commands.js";
import { inspectNativeSolver, nativeRuntimeInput, createNativeRuntimeProvider, type NativeRuntimeProvider, splitRuntimeConfig, type NativeSolverName } from "../../runtimes/shared/native-solver-source.js";
import { parseRuntimeSource } from "../../runtimes/shared/runtime-source.js";
import { bundleRuntimeInput, inspectBundleHarness } from "../../runtimes/agentbundle/harness-source.js";
import { inspectPiSdk, piRuntimeInput, PiSdkSelection } from "../../runtimes/pi/sdk-source.js";

function solverArgs<T extends AgentLimits>(runtime: PluginFactoryContext, config: T) {
  const bound = bindSolverService(runtime);
  const { maxTokens, contextWindow, ...options } = config;
  return [{ ...bound, model: modelWithLimits(bound.model, config) }, options] as const;
}

function registerNativeSolver<T extends AgentLimits>(ctx: Context, name: NativeSolverName, validate: (value: unknown) => T,
  create: (config: T, runtime: PluginFactoryContext, provider?: NativeRuntimeProvider) => Solver): void {
  ctx.evaluator.register("solver", name, value => {
    const { runtime, config } = splitRuntimeConfig(value, name);
    return { config: validate(config), source: parseRuntimeSource(runtime, true) };
  }, async ({ config, source }, runtime) => {
    const resolved = await frozenSource(source, runtime.solverRuntimeBinding?.path, name);
    const provider = resolved && createNativeRuntimeProvider(name, resolved, runtime, { ...config });
    if (provider) ctx.effect(() => () => provider.dispose(), name + " selected runtime");
    return create(config, runtime, provider);
  }, { solverRuntimeInput: (config, directory, signal, network, environment) =>
    nativeRuntimeInput(name, parseRuntimeSource(config.runtime, true), directory, signal, network, environment, config) }, {
    inspectRuntime: ({ source, config }, context) => inspectNativeSolver(name, source, context, { ...config }),
  });
}

function inspectBuiltin(kind: "builtin" | "remote") {
  return async (): Promise<SolverRuntimeInspection> => ({ source: "default", kind, status: "recognized" });
}

function subscriptionArgs<T extends AgentLimits>(runtime: PluginFactoryContext, config: T) {
  const bound = runtime.nativeSolver ?? bindSolverService(runtime);
  const { maxTokens, contextWindow, ...options } = config;
  return [{ ...bound, model: modelWithLimits(bound.model, config) }, options] as const;
}

export function apply(ctx: Context): void {
  for (const name of ["qwencode", "kimicode", "minimaxcode", "opencode"] as const) {
    registerNativeSolver(ctx, name, value => parseNativeCodeConfig(name, value),
      (config, runtime, provider) => new NativeCodeSolver(name, ...subscriptionArgs(runtime, config), provider));
  }
  registerNativeSolver(ctx, "claudecode", parseClaudeCodeConfig, (config, runtime, provider) => new ClaudeCodeSolver(...subscriptionArgs(runtime, config), provider));
  registerNativeSolver(ctx, "codex", parseCodexConfig, (config, runtime, provider) => new CodexSolver(...subscriptionArgs(runtime, config), provider));
  registerNativeSolver(ctx, "zcode", parseZCodeConfig, (config, runtime, provider) => new ZCodeSolver(...subscriptionArgs(runtime, config), provider));
  registerNativeSolver(ctx, "trae", parseTraeConfig, (config, runtime, provider) => new TraeSolver(...solverArgs(runtime, config), provider));
  registerNativeSolver(ctx, "codebuddy", parseCodeBuddyConfig, (config, runtime, provider) => new CodeBuddySolver(...solverArgs(runtime, config), provider));
  ctx.evaluator.register("solver", "choice-logprobs", parseChoiceLogprobsConfig, (config, runtime) => {
    const { model, auth } = bindSolverService(runtime);
    return new ChoiceLogprobsSolver(config, model, auth, runtime.environmentName);
  }, undefined, { inspectRuntime: inspectBuiltin("builtin") });
  ctx.evaluator.register("solver", "kernel-replay", (value: unknown) => {
    const config = expectRecord(value, "kernel-replay");
    rejectUnknown(config, [], "kernel-replay");
    return {};
  }, () => new KernelReplaySolver(), undefined, { inspectRuntime: inspectBuiltin("builtin") });
  ctx.evaluator.register("solver", "agentx-replay", parseAgentXReplayConfig, (config, runtime) => new AgentXReplaySolver(config, runtime), undefined, {
    inferenceTarget: agentXTarget,
    inspectRuntime: inspectBuiltin("remote"),
    async doctor(config, { experiment, signal, check }) {
      const environment = experiment.environment.name;
      if (environment === "local" && !config.loadNode)
        await check("AgentX Python", () => resolveAgentXPython(config.pythonExecutable, signal));
      const ascend = config.telemetry && parseTelemetryConfig(config.telemetry, experiment.hardware).ascend;
      if (["local", "docker"].includes(environment) && ascend && "mode" in ascend)
        await check("NPU host sampling control (no device queries)", () => checkHostTelemetry(signal, environment === "local" ? config.pythonExecutable : undefined));
    },
  });
  for (const engine of ["sglang", "vllm"] as const) {
    ctx.evaluator.register("solver", engine + "-gr", parseRecommendationSolverConfig, (config, runtime) =>
      new RecommendationSolver({ ...config, tokenizerPath: config.tokenizerPath === null ? null : runtime.resolvePath(config.tokenizerPath) }, bindSolverService(runtime), engine), undefined, {
        inferenceTarget: recommendationTarget(engine), inspectRuntime: inspectBuiltin("remote"),
      });
  }
  ctx.evaluator.register(
    "solver",
    "agentbundle",
    parseAgentBundleConfig,
    async (config, runtime) => {
      const selected = await frozenSource(config.runtime, runtime.solverRuntimeBinding?.path);
      const bound = bindSolverService(runtime);
      const solver = new AgentBundleSolver(runtime.resolvePath(config.path), bound.model, bound.auth, undefined, {
        limits: {
          ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
          ...(config.maxTurns === undefined ? {} : { maxTurns: config.maxTurns }),
          ...(config.contextWindow === undefined ? {} : { contextWindow: config.contextWindow }),
        },
        environmentName: runtime.environmentName ?? "local",
        ...(selected === undefined ? {} : { runtime: selected, configDirectory: runtime.configDirectory,
          ...(runtime.solverRuntimeBinding ? { frozen: runtime.solverRuntimeBinding.path } : {}) }),
        ...pickSolverToolPolicy(config),
        ...(config.dshhome === undefined ? {} : { dshhome: runtime.resolvePath(config.dshhome) }),
        ...(config.dshprofile === undefined ? {} : { dshprofile: config.dshprofile }),
        ...(config.hermeshome === undefined ? {} : { hermeshome: runtime.resolvePath(config.hermeshome) }),
        ...(config.jiuwenswarmTimeoutSeconds === undefined ? {} : { jiuwenswarmTimeoutSeconds: config.jiuwenswarmTimeoutSeconds }),
        ...(config.pi === undefined ? {} : { pi: config.pi }),
        ...(config.dify === undefined ? {} : { dify: {
          ...config.dify,
          ...(config.dify.registryPath === undefined ? {} : { registryPath: runtime.resolvePath(config.dify.registryPath) }),
        } }),
      }, runtime.network);
      ctx.effect(() => () => solver.dispose(), "AgentBundle staging lifecycle");
      return solver;
    },
    { solverRuntimeInput: (config, directory, signal, network, environment) => {
      const parsed = parseAgentBundleConfig(config);
      return bundleRuntimeInput(parsed.path, parsed.runtime, directory, signal, network, environment);
    } },
    { inspectRuntime: (config, { experiment, directory, environment, signal }) =>
      inspectBundleHarness(resolve(directory, config.path), config.runtime, directory, environment, experiment.environment.name, signal,
        pickSolverToolPolicy(config)),
    async doctor(config, { experiment, directory, check }) {
      if (experiment.scheduler.name !== "ray") await check("AgentBundle path", () => access(resolve(directory, config.path)));
    } },
  );
  ctx.evaluator.register(
    "solver",
    "simpleagent",
    parseSimpleAgentConfig,
    async (config, runtime) => {
      const selected = await frozenSource(config.runtime, runtime.solverRuntimeBinding?.path, "pi");
      const bound = bindSolverService(runtime);
      const solver = new SimpleAgentSolver(
        modelWithLimits(bound.model, config),
        bound.auth,
        config.bundle === undefined
          ? undefined
          : {
              path: runtime.resolvePath(config.bundle.path),
              ...(config.bundle.settings === undefined ? {} : { settings: config.bundle.settings }),
            },
        config.toolPolicy,
        {
          ...pickSolverToolPolicy(config),
          ...(config.bundle?.webSearchTools === undefined ? {} : { webSearchTools: config.bundle.webSearchTools }),
          ...(config.bundle?.webFetchTools === undefined ? {} : { webFetchTools: config.bundle.webFetchTools }),
        },
        selected === undefined ? undefined : new PiSdkSelection(selected, runtime.configDirectory, runtime.network, runtime.solverRuntimeBinding?.path),
      );
      ctx.effect(() => () => solver.dispose(), "simpleagent staging lifecycle");
      return solver;
    },
    { solverRuntimeInput: (config, directory, signal, network) => piRuntimeInput(parseRuntimeSource(config.runtime), directory, signal, network) },
    { inspectRuntime: (config, { directory, environment, experiment }) => inspectPiSdk(config.runtime, directory, environment, experiment.environment.name) },
  );
}
