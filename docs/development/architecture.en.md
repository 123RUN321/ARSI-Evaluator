# Source Architecture and Execution Flow

> English | [中文](./architecture.md)

This guide describes current module responsibilities, calls, and resource ownership. Update it with the implementation. See [AGENTS.md](../../AGENTS.md) for repository rules, [plugin development](plugins.en.md) for component contracts and loading, and [Benchmark development](benchmarks.en.md) for adding workloads.

Experiment commands dispatch diagnostics and offline previews to the selected component registrations. Plugins interpret their own configuration and own their probes and command arguments. [Extend doctor and inspect](plugins.en.md#extend-doctor-and-inspect)

Solvers can register offline runtime inspection and an inventory of files to transfer with Ray. Runtime adapters identify the selected source and produce a `RuntimeInstallation`. Environments install it and run probes for the task platform. Ray distributes source files by content digest and resolves the input on each worker before creating the Solver.

## Directory Responsibilities

| Location | Behavior and entry points |
| --- | --- |
| [src/index.ts](../../src/index.ts) | Explicit public API and type exports; internal modules import their implementations directly |
| [src/cli.ts](../../src/cli.ts), [cli/](../../src/cli) | Process signals, command definitions and dispatch, terminal progress, and exit codes |
| [application/](../../src/application) | Run, report, warmup, retry, and diagnostic operations; component creation and disposal; local execution or Ray Jobs deployment |
| [config/](../../src/config) | YAML loading, environment and Profile expansion, validation, and redaction; no Cordis Context or runtime component creation |
| [core/](../../src/core) | Component contracts, source locking, task selection, preparation, scheduling, attempts, recovery, results, and artifacts |
| [plugins/](../../src/plugins) | Implementations of Benchmark, Verifier, Environment, Solver, Metrics, Reporter, Store, and Scheduler |
| [runtimes/](../../src/runtimes) | Installation recipes, bridges, protocols, and assets for specific programs such as Pi, DSH, AgentBundle, and AgentX |
| [infrastructure/](../../src/infrastructure) | Process, shell, container, network, download, installation lock, IPC, transfer, and provenance I/O |

Within core, `contracts/` defines interfaces, `execution/` runs evaluations, `preparation/` prepares tasks, `recovery/` handles resume and retry eligibility, `selection/` selects tasks, `results/` owns result/source rules, and `artifacts/` handles file manifests and trajectories. See the [repository directory tree](../../AGENTS.md#仓库目录结构).

Runtimes publish model messages and tool results as ATIF checkpoints. Core validates attempt identity, reads usage and combines multi-step evidence. Tracer consumes those documents directly and retains a reader for historical JSONL streams.

Config reads and parses configuration without loading plugin modules. [plugin-patch.ts](../../src/config/plugin-patch.ts) reads and validates patches and computes their digests; [load-module.ts](../../src/application/plugins/load-module.ts) resolves modules relative to the patch directory, reads package versions or hashes local files, and performs dynamic imports. Configuration file reads still involve I/O, so config is not entirely pure. Core also performs file I/O and invokes component I/O through contracts; its boundary excludes application assembly and concrete component dependencies. Infrastructure can use Evaluator contracts but does not decide scores, retry eligibility, or scheduling policy.

## Allowed Source Dependencies

This table covers repository source dependencies, not Node built-ins or third-party packages.

| Importing layer | Allowed directories |
| --- | --- |
| core | core |
| config | config, core |
| infrastructure | infrastructure, core, allowlisted config modules |
| runtimes | runtimes, infrastructure, core, allowlisted config modules |
| plugins | plugins, runtimes, infrastructure, core, allowlisted config modules |
| application | application, config, core, plugins, runtimes, infrastructure |
| cli | cli, application, core |

`src/index.ts` and `src/cli.ts` are public export/process entries exempt from the directory table. Other internal modules cannot import the package root or self-import `arsi-evaluator` to bypass the rules. Config, infrastructure, and runtimes also cannot import `core/execution/`.

Run `pnpm check:dependencies`. Rules and the config allowlist live in [check-dependencies.mjs](../../scripts/check-dependencies.mjs); [dependency-baseline.json](../../scripts/dependency-baseline.json) must remain empty. Adding a config file does not automatically permit other layers to import it.

The checker covers static/type imports, re-exports, string-literal dynamic imports, resolvable require calls, missing relative modules, and executable import cycles. Type-only edges obey directory rules but do not form initialization cycles. Additional review is required because:

- Cross-role imports within plugins are allowed; the checker cannot establish whether they serve a valid purpose.
- The config allowlist does not prove freedom from side effects.
- Computed module addresses, code under `assets/`, Python dependencies, and resource URLs are not fully covered.
- Asset copying, process startup, cancellation, and cleanup require build, integration, and distribution checks; zero dependency violations do not establish those behaviors.

## Execution and Resource Ownership

CLI `run` and SDK `Evaluator.run()` use `executeExperiment` in [application/run.ts](../../src/application/run.ts). The ordinary execution path is:

1. [plugins/open-registry.ts](../../src/application/plugins/open-registry.ts) creates a Cordis Context and registers built-in components, bundled repository plugins, and any plugins from an explicit patch.
2. [application/config.ts](../../src/application/config.ts) supplies that registry's Profiles and validators to config. [plugins/create-components.ts](../../src/application/plugins/create-components.ts) calls `createRunComponents(registry, config, directory)` using the same registry.
3. [run-engine.ts](../../src/application/run-engine.ts) supplies retry controls and run identity loading, then calls [core/execution/engine.ts](../../src/core/execution/engine.ts).
4. Core handles sources, selection, recovery, and preparation, schedules through Scheduler, and executes attempts through [run-task.ts](../../src/core/execution/run-task.ts).
5. Application saves metrics/reports and closes the registry on exit, releasing component resources through Cordis effects, including after failure or cancellation.

`runTask()` prepares the task, advances through steps, archives evidence, and saves the result. [run-attempt-step.ts](../../src/core/execution/run-attempt-step.ts) solves, collects, transfers, and verifies one step. On failure it recovers artifacts before the solve environment closes. [attempt-resources.ts](../../src/core/execution/attempt-resources.ts) opens and closes environment sessions, prepared solvers, and private verifiers, and switches the solve environment between phases. A multi-step attempt closes the current step's private verifier and separate verification environment before archiving its evidence and reusing the solve environment for the next step.

A task can declare `artifactDirectory` to publish a same-named workspace directory under `<name>/outputs/` once the solve environment is quiescent. The attempt inventories individual files across steps. Failure and cancellation use the same evidence recovery path.

The top-level experiment `mode` selects its configuration rules and defaults to `harness`. The loader checks the benchmark profile’s mode before reading an inference target. Profiles can supply `example.workload` or `example.config` as starter fields for `init`.

Benchmark YAML profiles set the result layout through `defaults.benchmark.evaluationScenario`. AgentX and AISBench load tests use `inference-engine`. The native AISBench profile maps the prepare and validate values of `benchmark.config.multimodalAction` to `task`. The loader applies this rule after merging user settings and expanding environment variables, and saves the resulting category in the run configuration. GSM8K, operator benchmarks and data preparation use the task layout.

Inference service benchmarks expose `measurementConcurrency` on each enumerated TaskRef. The framework locks the selected points and source together in the manifest and writes one `cN/` directory per concurrency. A null concurrency delegates batching to the native configuration and uses `configured/`. Metric plugins publish category files through `measurementFiles()`. Offline readers use the layout in the saved run manifest.

`createRunComponents` and `createBenchmark` require an existing registry and never open or close it. The former returns `RunComponents` without `dispose()`; the latter returns a Benchmark directly. The registry owns factory resources, including resources allocated before an assembly failure, and its owner closes it in `finally`.

Public [bootstrap](../../src/application/plugins/bootstrap.ts) opens its own registry, closes it on failure, and returns `BootstrappedComponents` (component fields plus `dispose()`) on success. Its signature is `bootstrap(config, directory, patchPath?, onWarning?, imageConfigFingerprint?)`. The caller invokes the returned `dispose()` in `finally`; the registry handles repeated disposal.

`executeExperiment` closes its registry, including one transferred through the internal `execution` option. `executeWarmup` closes registries it opens; the Jobs entry closes a registry lent through `execution`. Preview, diagnosis, and Ray worker entries close their registries on exit. The worker execution function requires a registry and does not perform a no-op component disposal before uploading results. Public `runEngine` closes only the retry controls it creates; it does not open a registry, replace components, or close caller resources.

Benchmark prepares public input and private verification material. Solver receives only public tasks and an execution environment; Benchmark.verify or a private verification runtime scores the result; Store saves results and artifacts. `Benchmark.prepare()` runs before environment creation. Arbitrary additional lifecycle stages after environment startup require contract changes; see [Benchmark lifecycle limits](benchmarks.en.md#limits-for-future-memory-evaluation).

The optional `Benchmark.validatePrerequisites()` hook can read a store snapshot after task preparation and before attempt environment allocation. AgentX uses it to require persisted formal measurements before starting dependent diagnostic runs.

Offline reports use [application/report/](../../src/application/report) to load the Metrics and Reporter registration entries separately, read saved results, and invoke the selected components without loading the full built-in registration entry or running Solver again. Third-party reporting components use the same loadPluginModule function and retain checks against their saved plugin versions. Evidence format changes require checking readers, resume, Metrics, and Reporter together.

### Solver runtime inputs

Cordis Solver factories inject runtime providers. Each CLI declares its source, entry and probes in `adapter.ts` and owns its builder under `assets`. Shared code collects Git or directory inputs and prepares locks. Installation and provenance share a single resolution. The plugin lifecycle releases staging resources. SimpleAgent and AgentBundle share Pi SDK selection while Bundle identity stays separate.

The submitter stages inputs through `solverRuntimeInput`. For managed releases, omitted selections and `latest` resolve once and archive the exact version alongside installation locks or source commits. Inspection reports the selector offline. Workers, resume and retry reuse the archived choice. Portable configuration preserves the selection. The `solverRuntime` field carries the archive digest and relative entry. Coordinators and workers receive an explicit `solverRuntimeBinding`. Generic `resolvePath` handles experiment paths only. Run storage keeps private archives for retries and Jobs excludes them from report downloads. Workers compare complete provenance. Resume allows launcher updates when source and dependencies match.

## Retry, Ray, and Docker

Within Engine, `admitRetryRequests` reads results, checks eligibility, reserves queue slots, and fills request bindings. `prepareRetryTask` replans and prepares dependencies for a new attempt. The internal queue carries the job and its preparation result together. The executor uses the attempt ID to retrieve that result and distinguish on-demand preparation, a task description, ready dependencies, or failed preparation. Pipeline readiness times belong to the corresponding attempt. [Preparation state types](../../src/core/preparation/task-preparation.ts)

The public Scheduler still receives `TaskJob`. Ray workers retain their preparation receipts and validate them before handing a job with ready dependencies to the executor.

[application/retry-control/mailbox.ts](../../src/application/retry-control/mailbox.ts) owns request files, locks, transactions, and IPC; core owns eligibility and queue reservations. The handoff contract is [core/contracts/retry-control.ts](../../src/core/contracts/retry-control.ts). Online retry requests reserve tasks, persist request state and attempt bindings, then `commit` admission only after persistence succeeds. `finally release` releases reservations. Failed persistence must not leave tasks queued; repeated requests must not schedule duplicates. Shutdown stops accepting requests and waits for in-flight transactions before closing the channel.

| Operation | Implementation |
| --- | --- |
| Submit/follow Ray Jobs and download remote results | `application/ray/`, using `infrastructure/ray/` clients |
| Dispatch attempts to Ray nodes | `plugins/schedulers/ray/`, using Ray protocols and the Python driver |
| Load node plugins and execute tasks | `application/ray/node-worker.ts`, using application assembly and core execution |
| Prepare Docker images, runtimes, and sessions | `plugins/environments/docker/environment.ts` |
| Execute, transfer, switch phases, and close a session | `plugins/environments/docker/session.ts` |
| Shared Docker commands, image operations, and build tools | `infrastructure/containers/` |

Ray Jobs deployment and RayScheduler task dispatch operate at different levels. Jobs entries call application operations directly rather than going through CLI argument parsing. Docker preparation still contains several image strategies; they are not each implemented as separate modules.

Docker's `materialize()` and on-demand `prepare()` share `prepareDependencies()` to resolve images and runtimes for the main container, gateway, and Compose services. With a receipt, `prepare()` checks the local images before passing the resolved images to `startSession()`. Main and gateway containers start with `--pull never`. Compose also uses `--no-build`. On startup failure, the startup code cleans up containers, the Compose project, and the gateway before the image lease is released. On success, `DockerSession.dispose()` owns that cleanup and lease release.

Docker reads the build directory's files and permissions to compute the image cache key. On a cache miss, `taskImage()` copies the directory to a snapshot and verifies its contents and permissions before building. AgentX uses the packaged bridge directory, which includes the shared `reasoning_effort.py` module.

When `taskImage()` builds a local task snapshot, it starts a [package relay](../../src/infrastructure/containers/build-package-relay.ts) and supplies build arguments for recognized public PyPI or npm mirrors. The relay retries and falls back by request. `taskImage()` closes it on completion or cancellation. A cached or downloaded image skips this step.

## Benchmarks and Plugin Registration

Benchmarks use `agent-harness/`, `inference-engine/`, and `operator/`, each with its own Profiles and registration `index.ts`. These categories add no YAML category field and no category branches to core execution. See [where to add behavior](benchmarks.en.md#where-to-add-new-behavior).

[src/plugins/index.ts](../../src/plugins/index.ts) composes the existing built-in component registrations. Benchmark, Solver, Environment, Verifier, Store, and Scheduler have their own entries. Metrics and Reporter use [metrics/index.ts](../../src/plugins/metrics/index.ts) and [reporters/index.ts](../../src/plugins/reporters/index.ts) respectively. Plugins under `plugins/<id>/` at the repository root use the manifest discovery mechanism below. Users can load additional third-party plugins with an explicit `--patch`. See [plugin development](plugins.en.md).

Recommendation binds each input length and concurrency to a separate `L<length>-c<concurrency>/` point. Recommendation, AgentX and AISBench share the service profiler in `runtimes/agentx/service-profile.ts`. Each solver supplies its own load callback. The profiler controls the service, samples the serving node and exports traces. Their metrics plugins read the same diagnostic evidence format through `plugins/benchmarks/inference-engine/shared/service-collections.ts` when rebuilding reports.

A feature can span roles. AgentX input/evidence lives in `plugins/benchmarks/inference-engine/agentx/`, execution calls in `plugins/solvers/agentx-replay.ts`, installation/bridging in `runtimes/agentx/`, and metrics/reporting in their respective roles. `evidence/` parses saved results directly without importing registration entries, installers, or samplers; shared versions come from the I/O-free `runtimes/agentx/versions.ts`.

### How repository plugins extend the CLI

The host defines built-in commands in `src/` and provides shared interfaces for plugin discovery, registration, and dispatch. Keep a new repository plugin's manifest, component registration, configuration validation, command declarations and handlers, runtime scripts, and tests in `plugins/<id>/`. The existing interfaces let a plugin add capabilities without importing it, listing its commands, or branching on its name in `src/`. Extend the host interface when plugins need a new shared capability.

1. **Discover plugins.** The build scans `plugins/*/arsi-evaluator-plugin.json`, installs each plugin under `dist/plugins/<id>/`, and writes both `dist/bundled-plugins.patch.yaml` for component registration and `dist/plugins/index.json` for CLI discovery. At runtime the host reads the index first. In a source checkout without the index, it scans the plugin manifests at the repository root. [Build script](../../scripts/build-plugins.mjs) · [Plugin discovery](../../src/application/plugins/catalog.ts)
2. **Load commands.** Before parsing the full argument list, the CLI loads plugin declarations and any explicit `--patch`. A manifest can declare `flags` to add options to `run`, or specify a `cli` module that exports `registerCli()`. A plugin calls `addCommand()` to register a top-level command. The host checks for command and option conflicts and invokes the plugin's handler when the user selects its command. For example, Tracer supplies both `arsi-evaluator tracer` and `run --tracer`. [CLI extension loader](../../src/application/plugins/cli-extensions.ts) · [Tracer manifest](../../plugins/tracer/arsi-evaluator-plugin.json) · [Tracer command registration](../../plugins/tracer/cli-register.ts)
3. **Extend existing commands.** The host owns `doctor` and `inspect`. Plugins can supply callbacks when registering a component. The host invokes the callbacks for the components selected by the experiment and collects their results. For example, the AISBench plugin defines its load-node dependency checks and its `ais_bench` command preview. [Component callback contract](plugins.en.md#extend-doctor-and-inspect) · [AISBench registration](../../plugins/aisbench/index.ts)

## Build, Distribution, and Maintenance

After TypeScript compilation, [package-runtime.mjs](../../scripts/package-runtime.mjs) copies Profiles, Python, runtime assets, and licenses, then generates process entries and integrity manifests. Source has no `adapters/`; a few legacy paths in the package are generated for existing deployments. See [published process entries](plugins.en.md#published-process-entries) for supported paths and installed-package checks.

Pi packaging rewrites only the runner's dependency copies. Preparation modules retain their canonical dependencies and resource locations. The compatibility directory contains standalone dependencies and its own manifest. The packaging script explicitly copies built-in Benchmark Profiles and assets. Compatibility files and repository plugin output are in place before the package digest is calculated.

For cross-module changes, run dependency checks, type checks, and relevant tests. Build/runtime asset changes also require a build and actual installed-package validation. See [plugin development](plugins.en.md), [runtime validation](runtime-validation.en.md), and [repository development rules](../../AGENTS.md#开发流程) for component and real-environment checks.

Update both language versions when responsibilities, calls, or ownership change. Component details belong in plugin/Benchmark guides; user operations belong in user guides. Dated design/task records retain decisions and validation evidence, but must not be the only architecture reference.

## Multimodal input

Benchmarks declare public attachments and stage their locked files through the environment. Core checks attachment declarations and Solver capabilities. Runtime adapters read environment-local files, verify digests, render explicit PDF pages, and construct Harness messages. See [multimodal development](multimodal.md).
