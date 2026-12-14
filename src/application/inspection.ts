import { dirname, resolve } from "node:path";
import { loadConfig, loadedConfigSecrets } from "./config.js";
import { openPluginRegistry } from "./plugins/open-registry.js";
import { createBenchmark } from "./plugins/create-components.js";
import { formatError, redactEvidence } from "../core/errors/diagnostics.js";
import { exportConfig } from "../config/export.js";
import { redactNetwork } from "../config/network-schema.js";
import type { LoadedConfig } from "../config/loaded.js";
import type { CliOverrides } from "../core/contracts/config.js";
import type { SolverRuntimeInspection } from "../core/contracts/experiment-commands.js";
import type { ProgressListener } from "../core/progress/progress.js";
import { progressOperation } from "../core/progress/progress-operation.js";
import { enumerateSelectedTasks } from "../core/selection/task-selection.js";
import { diagnose } from "./diagnostics/doctor.js";
import { diagnoseDownloads } from "./diagnostics/downloads.js";

type InspectionOptions = {
  file: string;
  overrides: CliOverrides;
  patchPath?: string;
  networkConfigPath?: string;
  onLoaded?: (config: LoadedConfig) => void;
};

async function inspectRuntime(registry: Awaited<ReturnType<typeof openPluginRegistry>>,
  context: import("../core/contracts/experiment-commands.js").ExperimentCommandContext, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  let runtime: SolverRuntimeInspection = { source: "plugin", kind: "plugin", status: "recognized" };
  for (const entry of registry.ctx.evaluator.experimentCommands(context.experiment, "inspectRuntime")) {
    if (entry.role !== "solver" || !entry.commands.inspectRuntime) continue;
    runtime = await entry.commands.inspectRuntime(entry.config, { ...context, environment: env, signal });
  }
  if (runtime.status === "recognized" && runtime.harness && runtime.kind !== "remote") {
    const platform = context.experiment.environment;
    runtime.validation = { layout: "passed", toolPolicy: runtime.version === "latest" ? "pending" : "passed", protocol: "pending",
      platform: platform.name === "docker" && !platform.config.platform ? "pending" : "passed" };
  }
  return runtime;
}

export async function inspectExperiment(options: InspectionOptions & { env?: NodeJS.ProcessEnv; signal?: AbortSignal }) {
  const registry = await openPluginRegistry(options.patchPath, { plugins: (options.overrides.plugins ?? []).map(plugin => plugin.id) });
  const env = options.env ?? process.env;
  const secrets = [options.overrides.apiKey ?? ""];
  try {
    const config = await loadConfig(resolve(options.file), options.overrides, env, {
      registry, allowMissingAuth: true, validatePlugins: true,
      ...(options.networkConfigPath === undefined ? {} : { networkConfigPath: options.networkConfigPath }),
    });
    options.onLoaded?.(config);
    secrets.push(...loadedConfigSecrets(config));
    // Offline config keeps references without resolving credentials. A preview may echo one in an argument.
    for (const auth of Object.values(config.auths)) {
      const value = auth.reference && env[auth.reference];
      if (value) secrets.push(value);
    }
    if (!config.network) throw new Error("Loaded configuration has no network settings");
    const origins = config.resolution?.origins ?? {};
    const settings = config.experiment.benchmark.config;
    const context = { experiment: config.experiment, directory: dirname(resolve(options.file)), origins };
    const signal = options.signal ?? new AbortController().signal;
    const previews = [];
    for (const entry of registry.ctx.evaluator.experimentCommands(config.experiment, "inspect")) {
      const preview = entry.commands.inspect?.(entry.config, context);
      if (preview) previews.push({ role: entry.role, name: entry.name, invocation: redactEvidence(preview, secrets) });
    }
    const selection = config.experiment.solver;
    const environment = config.experiment.environment;
    const platform = environment.config.platform;
    const runtime = await inspectRuntime(registry, context, env, signal);
    const [first] = previews;
    const gatewayBindings = Object.entries(config.serviceGateways ?? {}).map(([name, gateway]) => {
      const service = config.experiment.services[name];
      return [name, { gateway, model: service?.name, protocol: service?.api, endpoint: service?.endpoint }] as const;
    });
    return {
      document: {
        mode: config.experiment.mode ?? "harness",
        origins,
        ...(Object.values(config.experiment.services).some(service => service.nativeAuth) ? {
          nativeBindings: Object.fromEntries(Object.entries(config.experiment.services).filter(([, service]) => service.nativeAuth)
            .map(([name, service]) => [name, { harness: config.experiment.solver.name, model: service.name, source: service.nativeAuth?.source ?? "auto" }])),
        } : {}),
        ...(gatewayBindings.length ? { gatewayBindings: Object.fromEntries(gatewayBindings) } : {}),
        ...(settings.measurementMode ? { measurement: {
          collect: settings.measurementMode, concurrency: settings.nativeConcurrency ? "configured" : settings.concurrency,
        } } : {}),
        ...(first && previews.length === 1 ? { invocation: first.invocation } : {}),
        ...(previews.length > 1 ? { invocations: previews } : {}),
        solverRuntime: redactEvidence({
          solver: selection.name, environment: environment.name,
          ...(environment.name === "docker" ? {
            platform: platform === "linux/amd64" || platform === "linux/arm64" ? platform : "pending",
          } : {}),
          ...runtime,
        }, secrets),
        experiment: exportConfig(config),
        network: { configPath: config.network.origin, digest: config.network.digest, settings: redactNetwork(config.network.settings) },
      },
      runtimeCredentials: JSON.stringify(config.persisted).includes("[runtime-provided]"),
      exitCode: runtime.status === "unavailable" ? 2 : 0,
    };
  } catch (error) {
    throw new Error(formatError(error, secrets));
  } finally { await registry.dispose(); }
}

export async function diagnoseExperiment(options: InspectionOptions & { env?: NodeJS.ProcessEnv }, signal: AbortSignal, log: (text: string) => void) {
  const registry = await openPluginRegistry(options.patchPath, { plugins: (options.overrides.plugins ?? []).map(plugin => plugin.id) });
  try {
    const config = await loadConfig(resolve(options.file), options.overrides, options.env ?? process.env, { registry,
      ...(options.networkConfigPath === undefined ? {} : { networkConfigPath: options.networkConfigPath }) });
    options.onLoaded?.(config);
    signal.throwIfAborted();
    await createBenchmark(registry, config, dirname(resolve(options.file)));
    const checks = await diagnose(config, options.file, signal, registry);
    const network = await diagnoseDownloads({ config, configPath: options.file,
      ...(options.patchPath === undefined ? {} : { patchPath: options.patchPath }) }, signal, log);
    return { checks, network };
  } finally { await registry.dispose(); }
}

export async function previewExperiment(options: InspectionOptions & {
  taskIds?: readonly string[];
  onProgress: ProgressListener;
  onDiagnostic: (phase: string, error: unknown) => void;
}, signal: AbortSignal): Promise<{ taskIds: string[] | null; exitCode: number }> {
  const { onProgress: progress } = options;
  let registry: Awaited<ReturnType<typeof openPluginRegistry>> | undefined;
  let phase = "config";
  let exitCode = 0;
  let taskIds: string[] | null = null;
  try {
    progress({ phase, message: `Loading and validating ${resolve(options.file)}` });
    registry = await openPluginRegistry(options.patchPath, { plugins: (options.overrides.plugins ?? []).map(plugin => plugin.id) });
    const config = await loadConfig(resolve(options.file), options.overrides, process.env, {
      registry, allowMissingAuth: true,
      ...(options.networkConfigPath === undefined ? {} : { networkConfigPath: options.networkConfigPath }),
    });
    if (options.taskIds !== undefined) {
      const run = { ...config.experiment.run };
      delete run.sampling;
      delete run.offset;
      config.experiment.run = { ...run, maxTasks: null, taskIds: [...options.taskIds] };
    }
    options.onLoaded?.(config);
    if (config.experiment.solver.config.runtime !== undefined) {
      const runtime = await inspectRuntime(registry, { experiment: config.experiment, directory: dirname(resolve(options.file)),
        origins: config.resolution?.origins ?? {} }, process.env, signal);
      if (runtime.status === "unavailable") throw new Error(runtime.diagnostic ?? "Solver runtime unavailable");
    }
    phase = "bootstrap";
    progress({ phase, message: `Initializing benchmark plugin: ${config.experiment.benchmark.name}` });
    const benchmark = await createBenchmark(registry, config, dirname(resolve(options.file)));
    phase = "source";
    const source = await progressOperation(progress, { phase, message: `Preparing dataset ${config.experiment.benchmark.name} (checking the cache and downloading as needed)` }, signal,
      activity => benchmark.resolveSource(null, signal, activity));
    phase = "enumerate";
    const { selected } = await progressOperation(progress, { phase, message: `Reading tasks from ${source.source} revision=${source.revision}` }, signal,
      activity => enumerateSelectedTasks(benchmark, source, config.experiment.run, signal, activity));
    signal.throwIfAborted();
    taskIds = selected.map(ref => ref.id);
  } catch (error) {
    options.onDiagnostic(phase, error);
    exitCode = signal.aborted ? 130 : 2;
  } finally {
    try {
      progress({ phase: "dispose", message: "Releasing benchmark resources" });
    } finally {
      try { await registry?.dispose(); }
      catch (error) { options.onDiagnostic("dispose", error); if (exitCode !== 130) exitCode = 1; }
    }
  }
  return { taskIds, exitCode };
}
