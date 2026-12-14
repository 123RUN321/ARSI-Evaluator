import { NetworkRuntime } from "../../infrastructure/network/runtime.js";
import { resolve } from "node:path";

import { assertServiceBindings } from "../../core/policies/service-bindings.js";
import { type LoadedConfig } from "../../config/loaded.js";
import type { Benchmark } from "../../core/contracts/benchmark.js";
import type { Metrics } from "../../core/contracts/metrics.js";
import type { RunComponents } from "../../core/contracts/components.js";
import type { PluginRegistry } from "./open-registry.js";
import type { PluginFactoryContext } from "../../core/contracts/plugin.js";
import type { PluginActivation } from "../../core/contracts/plugin-extension.js";
import { fingerprintImageConfig } from "../../core/policies/image-config.js";
import type { ConfigTransportLookup, SolverRuntimeBinding } from "../../core/contracts/config-transport.js";
import { prepareRaySolverRuntime, retainRunSolverRuntime } from "../../infrastructure/ray/solver-runtime-input.js";

export type RunComponentOptions = {
  nativeSolver?: import("../../core/contracts/plugin.js").NativeSolverBinding;
  plugins?: PluginActivation[];
  signal?: AbortSignal;
  solverRuntimeBinding?: SolverRuntimeBinding;
  /** Only the submitting process may resolve a moving release. */
  prepareRuntime?: boolean;
  resumeDirectory?: string;
};

export function createPluginRuntime(config: LoadedConfig, experimentDir: string, pluginPatchPath?: string, onWarning?: (message: string) => void, configTransport?: ConfigTransportLookup, network = new NetworkRuntime(config.network)) {
  assertServiceBindings(config);
  const configDirectory = resolve(experimentDir);
  const services = Object.fromEntries(
    Object.entries(config.auths).map(([name, auth]) => {
      const model = config.experiment.services[name];
      if (!model) throw new TypeError(`missing model for service ${name}`);
      return [name, { model, auth }];
    }),
  );
  const selected = config.experiment.solver.service;
  const model = selected ? config.experiment.services[selected] : undefined;
  const offline: PluginFactoryContext["nativeSolver"] = model?.nativeAuth ? {
    model, native: { source: model.nativeAuth.source ?? "auto", async acquire() {
      throw new Error("Offline configuration cannot grant native credentials");
    } },
  } : undefined;
  return {
    ...(offline ? { nativeSolver: offline } : {}),
    network,
    benchmarkName: config.benchmarkName ?? config.experiment.benchmark.name,
    solverName: config.experiment.solver.name,
    hardware: config.experiment.hardware ?? "npu",
    phaseTimeouts: {
      ...(config.experiment.run.solveTimeoutSeconds === undefined ? {} : { solveTimeoutSeconds: config.experiment.run.solveTimeoutSeconds }),
      ...(config.experiment.run.verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds: config.experiment.run.verifyTimeoutSeconds }),
    },
    imageConfigFingerprint: fingerprintImageConfig(config.experiment as unknown as import("../../core/contracts/task.js").JsonValue, configTransport),
    services,
    ...(config.experiment.solver.service === undefined ? {} : { solverService: config.experiment.solver.service }),
    environmentName: config.experiment.environment.name,
    configDirectory,
    ...(pluginPatchPath === undefined ? {} : { pluginPatchPath }),
    ...(onWarning === undefined ? {} : { onWarning }),
    resolvePath: (path: string) => resolve(configDirectory, path),
  };
}

async function instantiateBenchmark(
  registry: PluginRegistry,
  config: LoadedConfig,
  runtime: PluginFactoryContext,
): Promise<Benchmark> {
  const createBenchmark = registry.ctx.evaluator.prepare("benchmark", config.experiment.benchmark);
  const createVerifier = config.experiment.verifier ? registry.ctx.evaluator.prepare("verifier", config.experiment.verifier) : undefined;
  const route = config.experiment.verifier?.service;
  const boundVerifier = route === undefined ? undefined : runtime.services[route];
  if (route !== undefined && !boundVerifier) throw new TypeError(`Verifier service ${route} is unavailable`);
  const verifier = createVerifier ? await createVerifier({ ...runtime,
    ...(route === undefined ? {} : { verifierService: route }) }) : undefined;
  const benchmark = await createBenchmark({ ...runtime, ...(verifier ? { verifier } : {}) });
  benchmark.validateRun?.(structuredClone(config.experiment));
  return benchmark;
}

/** Resources created here belong to the caller's registry, including on failure. */
export async function createRunComponents(
  registry: PluginRegistry,
  config: LoadedConfig,
  experimentDir: string,
  onWarning?: (message: string) => void,
  imageConfigFingerprint?: string,
  options: RunComponentOptions = {},
): Promise<RunComponents> {
  const plugins = options.plugins ?? [];
  await registry.loadPlugins(plugins.map(plugin => plugin.id));
  const createDecorators = registry.prepareStoreDecorators(plugins);
  const reportingSelections = [
    ...config.experiment.metrics.map(selection => ({ role: "metrics" as const, name: selection.name })),
    { role: "reporter" as const, name: config.experiment.reporter.name },
  ];
  const { ctx, patch, entries, pluginVersions } = registry;
  const reportingProviders = Object.fromEntries(reportingSelections.flatMap(selection => {
    const key = `${selection.role}:${selection.name}`;
    const provider = registry.reportingProviders[key];
    return provider === undefined ? [] : [[key, provider]];
  }));
  // Resolve names and validate every private config before any factory can
  // allocate a workspace, start a process, or perform model I/O.
  const createEnvironment = ctx.evaluator.prepare("environment", config.experiment.environment);
  const createSolver = ctx.evaluator.prepare("solver", config.experiment.solver);
  const createMetrics = config.experiment.metrics.map(selection => ctx.evaluator.prepare("metrics", selection));
  const createReporter = ctx.evaluator.prepare("reporter", config.experiment.reporter);
  const createStore = ctx.evaluator.prepare("store", config.experiment.store);
  const createScheduler = ctx.evaluator.prepare("scheduler", config.experiment.scheduler);

  const runtime = { ...createPluginRuntime(config, experimentDir, patch.patchPath ?? undefined, onWarning, (role, name) => ctx.evaluator.configTransport(role, name)),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(imageConfigFingerprint ? { imageConfigFingerprint } : {}) };
  registry.ctx.effect(() => () => runtime.network.dispose(), "Network client lifecycle");
  const benchmark = await instantiateBenchmark(registry, config, runtime);
  let binding = options.solverRuntimeBinding;
  if (options.prepareRuntime && !binding) {
    const { solver, environment, scheduler } = config.experiment;
    const prepared = await prepareRaySolverRuntime(solver, environment.name, experimentDir,
      (role, name) => ctx.evaluator.configTransport(role, name), options.signal ?? new AbortController().signal,
      options.resumeDirectory, runtime.network, scheduler.name !== "ray");
    if (prepared) {
      registry.ctx.effect(() => prepared.dispose, "Frozen solver runtime");
      binding = prepared.binding;
    }
  }
  const bound = binding ? { ...runtime, solverRuntimeBinding: binding } : runtime;
  const environment = await createEnvironment(bound);
  const solver = await createSolver(options.nativeSolver ? { ...bound, nativeSolver: options.nativeSolver } : bound);
  const reportingRuntime = { configDirectory: runtime.configDirectory, resolvePath: runtime.resolvePath };
  const metrics: Metrics[] = [];
  for (const createMetric of createMetrics) metrics.push(await createMetric(reportingRuntime));
  const reporter = await createReporter(reportingRuntime);
  let store = await createStore(runtime);
  for (const createDecorator of createDecorators) store = await (await createDecorator(runtime))(store);
  const scheduler = await createScheduler(bound);

  return {
    ...(binding ? {
      runtimeReference: { digest: binding.digest, entry: binding.entry },
      async retainRuntime(directory: string, signal: AbortSignal) {
        await retainRunSolverRuntime(directory, { ...binding, dispose: async () => undefined }, signal);
      },
    } : {}),
    benchmark,
    environment,
    solver,
    metrics,
    reporter,
    store,
    scheduler,
    pluginVersions,
    pluginRuntime: {
      configDirectory: runtime.configDirectory,
      ...(patch.patchPath === null ? {} : { patchPath: patch.patchPath }),
      entries: structuredClone(entries),
      reportingProviders,
      ...(plugins.length === 0 ? {} : { plugins: structuredClone(plugins) }),
    },
  };
}

/** Create only the benchmark; the caller keeps ownership of the registry. */
export async function createBenchmark(
  registry: PluginRegistry,
  config: LoadedConfig,
  experimentDir: string,
): Promise<Benchmark> {
  const runtime = createPluginRuntime(config, experimentDir, registry.patch.patchPath ?? undefined);
  registry.ctx.effect(() => () => runtime.network.dispose(), "Network client lifecycle");
  return instantiateBenchmark(registry, config, runtime);
}
