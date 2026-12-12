import { checkAgentLimits, modelWithLimits, parseAgentOptions, type AgentLimits } from "./agent-limits.js";
import { localDshIdentity } from "../../runtimes/dsh/local-runtime.js";
import { rm } from "node:fs/promises";
import { sameCandidate } from "../../runtimes/agentbundle/preparation-state.js";
import { preparePi } from "../../runtimes/pi/prepare.js";
import { prepareJiuwenswarm, prepareJiuwenswarmDocker } from "../../runtimes/jiuwenswarm/prepare.js";
import { prepareHermes } from "../../runtimes/hermes/prepare.js";
import { prepareDsh } from "../../runtimes/dsh/prepare.js";
import { prepareDify } from "../../runtimes/dify/prepare.js";
import { parseDifyOptions, type DifyOptions } from "../../runtimes/dify/config.js";
import { DIFY_RUNNER_VERSION, difyRuntimeInstallation } from "../../runtimes/dify/runtime.js";
import { prepareDeepagentsDocker, prepareDeepagentsLocal } from "../../runtimes/deepagents/prepare.js";
import { createHash } from "node:crypto";

import type { ModelConfig, RuntimeAuth } from "../../core/contracts/config.js";
import { assertJsonValue, expectNonEmptyString, expectPositiveInteger, expectRecord, rejectUnknown } from "../../core/validation/input.js";
import type { EnvironmentSession, RuntimeInstallation, RuntimeRequirement } from "../../core/contracts/environment.js";
import type { AttemptContext, PreparedSolver, Solver, SolverProvenance } from "../../core/contracts/solver.js";
import type { SolveResult } from "../../core/contracts/result.js";
import type { JsonValue, PublicTask } from "../../core/contracts/task.js";
import { canonicalJson } from "../../core/results/run-manifest.js";
import { pickSolverToolPolicy, sessionToolPolicy, parseWebToolNames, toolPolicyProvenance, unsupportedToolPolicy, type SolverToolPolicy, type WebToolNames } from "../../core/validation/solver-tool-policy.js";
import { AgentBundleError, type VerifiedBundle } from "../../runtimes/agentbundle/cli.js";
import { DSH_VERSION, describeDshBundleRuntime, type DshBundleRuntime } from "../../runtimes/dsh/runtime.js";
import { AGENT_BUNDLE_CORE_VERSION, assertHarnessVersionCompatible, verifyBundleCandidate } from "../../runtimes/agentbundle/sdk.js";

import { DEEPAGENTS_VERSION, deepagentsBundleRuntimeInstallation, deepagentsPythonProvenance } from "../../runtimes/deepagents/runtime.js";
import { HERMES_VERSION, hermesRuntimeInstallation } from "../../runtimes/hermes/runtime.js";

import { JIUWENSWARM_VERSION, jiuwenswarmBundleRuntimeInstallation } from "../../runtimes/jiuwenswarm/runtime.js";
import { PI_VERSION, describePiBundleRuntime, disposePiBundleRuntime, type PiBundleRuntime } from "../../runtimes/pi/agentbundle-runtime.js";
import { verifyPiBundleIntegrity } from "../../runtimes/pi/integrity.js";
import { parseRuntimeSource, type RuntimeSource } from "../../runtimes/shared/runtime-source.js";
import { BundleHarnessSelection } from "../../runtimes/agentbundle/harness-source.js";
import { PiSdkSelection } from "../../runtimes/pi/sdk-source.js";

type DshOptions = { dshhome?: string; dshprofile?: string; environmentName?: string };
type HermesOptions = { hermeshome?: string };
type JiuwenswarmOptions = { jiuwenswarmhome?: string; jiuwenswarmTimeoutSeconds?: number };
type PiOptions = { pi?: { settings?: Record<string, JsonValue> } & WebToolNames };
type HarnessOptions = DshOptions & HermesOptions & JiuwenswarmOptions & PiOptions & SolverToolPolicy & {
  limits?: AgentLimits; dify?: DifyOptions; runtime?: RuntimeSource; frozen?: string; configDirectory?: string;
};

export function parseAgentBundleConfig(
  value: unknown,
): { path: string } & AgentLimits & HarnessOptions {
  const config = expectRecord(value, "agentbundle");
  const policy = parseAgentOptions(config, "agentbundle", ["path", "dshhome", "dshprofile",
    "hermeshome", "jiuwenswarmhome", "jiuwenswarmTimeoutSeconds", "pi", "dify", "runtime"]);
  const result: { path: string } & AgentLimits & HarnessOptions = {
    path: expectNonEmptyString(config.path, "agentbundle.path"), ...policy,
  };
  if (config.dshhome !== undefined) result.dshhome = expectNonEmptyString(config.dshhome, "agentbundle.dshhome");
  if (config.dshprofile !== undefined) {
    result.dshprofile = expectNonEmptyString(config.dshprofile, "agentbundle.dshprofile");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(result.dshprofile))
      throw new TypeError("agentbundle.dshprofile must match /^[a-z0-9][a-z0-9-]*$/");
  }
  if (config.hermeshome !== undefined) result.hermeshome = expectNonEmptyString(config.hermeshome, "agentbundle.hermeshome");
  if (config.jiuwenswarmhome !== undefined)
    result.jiuwenswarmhome = expectNonEmptyString(config.jiuwenswarmhome, "agentbundle.jiuwenswarmhome");
  if (config.jiuwenswarmTimeoutSeconds !== undefined)
    result.jiuwenswarmTimeoutSeconds = expectPositiveInteger(config.jiuwenswarmTimeoutSeconds, "agentbundle.jiuwenswarmTimeoutSeconds");
  if (config.pi !== undefined) {
    const pi = expectRecord(config.pi, "agentbundle.pi");
    rejectUnknown(pi, ["settings", "webSearchTools", "webFetchTools"], "agentbundle.pi");
    result.pi = parseWebToolNames(pi, "agentbundle.pi", policy);
    if (pi.settings !== undefined) {
      const settings = expectRecord(pi.settings, "agentbundle.pi.settings");
      assertJsonValue(settings, "agentbundle.pi.settings");
      result.pi.settings = settings;
    }
  }
  if (config.dify !== undefined) result.dify = parseDifyOptions(config.dify);
  const runtime = parseRuntimeSource(config.runtime);
  if (runtime !== undefined) result.runtime = runtime;
  return result;
}

type RuntimeAdapter = { installation(harness: string, signal: AbortSignal): Promise<RuntimeInstallation> };

/** Harness name → the exact version the evaluator pins and probes for. */
const SUPPORTED_HARNESSES: Record<string, string> = {
  dsh: DSH_VERSION,
  deepagents: DEEPAGENTS_VERSION,
  hermes: HERMES_VERSION,
  jiuwenswarm: JIUWENSWARM_VERSION,
  pi: PI_VERSION,
};

/**
 * Local harnesses have pinned versions. Remote Dify records its declared range
 * separately because the runner version does not identify the platform version.
 */
async function resolveHarnessVersion(name: string, signal: AbortSignal): Promise<string | undefined> {
  signal.throwIfAborted();
  return SUPPORTED_HARNESSES[name];
}

export class AgentBundleSolver implements Solver {
  private candidate: VerifiedBundle | undefined;
  private installationIdentity: string | undefined;
  private harnessVersion: string | undefined;
  private readonly piRuntime: PiBundleRuntime = {};
  private piArtifactDigest: string | undefined;
  private piConfigurationDigest: string | undefined;
  private dshRuntime: DshBundleRuntime | undefined;
  private selectedHarness?: BundleHarnessSelection;
  private selectedPi?: PiSdkSelection;
  private selected?: Awaited<ReturnType<BundleHarnessSelection["get"]>> | Awaited<ReturnType<PiSdkSelection["get"]>>;

  constructor(
    private readonly path: string,
    private readonly model: ModelConfig,
    private readonly auth: RuntimeAuth,
    private readonly adapter: RuntimeAdapter | undefined = undefined,
    private readonly options: HarnessOptions = {},
    private readonly network?: import("../../core/contracts/network.js").NetworkAccess,
  ) {}

  async dispose(): Promise<void> {
    try {
      await disposePiBundleRuntime(this.piRuntime);
    } finally {
      const directory = this.dshRuntime?.directory;
      await Promise.all([this.selectedHarness?.dispose(), this.selectedPi?.dispose(),
        directory === undefined ? undefined : rm(directory, { recursive: true, force: true })]);
    }
  }

  private async installation(harness: VerifiedBundle["harness"], signal: AbortSignal, lockedVersion?: string): Promise<RuntimeInstallation> {
    if (this.adapter) return this.adapter.installation(harness.name, signal);
    if (this.options.runtime !== undefined) {
      const directory = this.options.configDirectory ?? process.cwd();
      if (harness.name === "pi") {
        this.selectedPi ??= new PiSdkSelection(this.options.runtime, directory, this.network, this.options.frozen);
        const base = await describePiBundleRuntime(this.path, this.piArtifactDigest, this.piConfigurationDigest, this.piRuntime, signal);
        return (this.selected = await this.selectedPi.get(base, signal)).installation;
      }
      if (harness.name === "dsh" && "source" in this.options.runtime && this.options.environmentName === "local") {
        this.dshRuntime = await describeDshBundleRuntime("local", signal, harness.versionRange, this.dshRuntime, this.network);
        return this.dshRuntime.installation;
      }
      this.selectedHarness ??= new BundleHarnessSelection(this.options.runtime, directory, this.options.environmentName ?? "local", this.network, this.options.frozen);
      return (this.selected = await this.selectedHarness.get(harness, this.path, signal)).installation;
    }
    if (harness.name === "dify") return difyRuntimeInstallation(signal);
    if (harness.name === "deepagents") return deepagentsBundleRuntimeInstallation(this.path, this.options.environmentName, signal);
    if (harness.name === "jiuwenswarm") return jiuwenswarmBundleRuntimeInstallation(this.path, this.options.environmentName, signal);
    if (harness.name === "hermes") return hermesRuntimeInstallation(signal, this.network, this.options.environmentName === "docker");
    if (harness.name === "pi") return describePiBundleRuntime(this.path, this.piArtifactDigest, this.piConfigurationDigest, this.piRuntime, signal);
    this.dshRuntime = await describeDshBundleRuntime(
      this.options.environmentName, signal, harness.versionRange, this.dshRuntime, this.network, lockedVersion,
    );
    return this.dshRuntime.installation;
  }

  requirements(): RuntimeRequirement[] {
    // Hermes and jiuwenswarm are host binaries (Python); only the vendored CLI
    // needs node, and that runs under process.execPath in local mode. A docker
    // jiuwenswarm prepare runs that CLI from the image's node instead, so this
    // one combination declares node the way DSH and deepagents do. DSH and
    // deepagents pin node 24.
    const harness = this.candidate?.harness.name;
    if (harness === "dify") return [{ name: "node", version: "24.x", platform: "any" }];
    if (harness === "hermes" || harness === "jiuwenswarm" && this.options.environmentName !== "docker")
      return [{ name: "shell", version: "any", platform: "any" }];
    return [
      { name: "node", version: "24.x", platform: "any" },
      { name: "shell", version: "any", platform: "any" },
    ];
  }

  async provenance(signal: AbortSignal, previous?: SolverProvenance): Promise<SolverProvenance> {
    signal.throwIfAborted();
    const identified = await verifyBundleCandidate(this.path);
    const policy = pickSolverToolPolicy(this.options);
    const harness = identified.harness.name;
    if (harness === "dify" || harness === "hermes") {
      if (this.options.limits?.maxTokens !== undefined && this.model.maxTokens !== undefined)
        throw new AgentBundleError("CONFIG_INVALID", `${harness}: agentbundle.maxTokens conflicts with the selected service's maxTokens; declare it in one place`);
      for (const field of ["maxTurns", "contextWindow"] as const) {
        if (this.options.limits?.[field] !== undefined)
          throw new AgentBundleError("CONFIG_INVALID", `${harness} does not allow overriding ${field} through this Bundle adapter`);
      }
    } else {
      checkAgentLimits(harness, { ...this.model, ...this.options.limits });
    }
    const supplementaryOnly = harness === "hermes";
    if (supplementaryOnly && Object.keys(policy).some(key => key !== "webSearch" || policy.webSearch !== "enabled")) {
      unsupportedToolPolicy(harness, "the bundle can install its own tools and middleware; this runtime can add search but cannot enforce the requested restrictions");
    }
    const method = { dsh: "cordis-tools", pi: "pi-sdk", jiuwenswarm: "jiuwenswarm-rail", deepagents: "langchain-middleware", hermes: "hermes-mcp" }[identified.harness.name];
    if (Object.keys(policy).length > 0 && method === undefined) {
      unsupportedToolPolicy(identified.harness.name, "tool policy is unavailable for this Bundle harness");
    }
    const dify = identified.harness.name === "dify";
    if (!dify && SUPPORTED_HARNESSES[identified.harness.name] === undefined)
      throw new AgentBundleError("ENV_RUNTIME_INSTALL_FAILED", `unsupported harness: ${identified.harness.name}`);
    if (dify && this.options.dify === undefined)
      throw new AgentBundleError("ENV_RUNTIME_INSTALL_FAILED", "Dify bundles require agentbundle.dify.baseUrl");
    if (!dify && this.options.dify !== undefined)
      throw new AgentBundleError("ENV_RUNTIME_INSTALL_FAILED", "agentbundle.dify settings are only accepted for Dify bundles");
    if (identified.harness.name === "pi") {
      this.piArtifactDigest = await verifyPiBundleIntegrity(this.path);
      this.piConfigurationDigest = createHash("sha256")
        .update(canonicalJson(this.options.pi?.webSearchTools || this.options.pi?.webFetchTools
          ? { ...this.options.pi, ...policy } as JsonValue
          : (this.options.pi?.settings ?? {}) as JsonValue))
        .digest("hex");
    } else if (this.options.pi !== undefined) {
      throw new AgentBundleError("ENV_RUNTIME_INSTALL_FAILED", "agentbundle.pi settings are only accepted for pi bundles");
    }
    const lockedVersion = previous?.bundle === identified.digest && previous.harness === "dsh"
      ? previous.harnessVersion : undefined;
    const installation = await this.installation(identified.harness, signal, lockedVersion);
    const harnessVersion = this.selected && identified.harness.name !== "pi" ? this.selected.version
      : identified.harness.name === "dsh" && this.dshRuntime
      ? this.dshRuntime.version
      : await resolveHarnessVersion(identified.harness.name, signal);
    if (!dify && harnessVersion === undefined)
      throw new AgentBundleError("ENV_RUNTIME_INSTALL_FAILED", `unsupported harness: ${identified.harness.name}`);
    if (harnessVersion !== undefined) assertHarnessVersionCompatible(harnessVersion, identified.harness.versionRange);
    if (identified.harness.name === "dsh" && Object.keys(policy).length > 0 && (harnessVersion !== DSH_VERSION || (this.options.runtime && !("version" in this.options.runtime)))) {
      unsupportedToolPolicy("dsh", `tool policy requires the validated runtime ${DSH_VERSION}`);
    }
    const reverified = await verifyBundleCandidate(this.path, identified.digest);
    if (reverified.harness.name !== identified.harness.name || reverified.digest !== identified.digest) {
      throw new AgentBundleError("SOURCE_CHANGED", "bundle changed while identifying the harness");
    }
    const candidate: VerifiedBundle = {
      ...reverified,
      harness: { ...reverified.harness, ...(harnessVersion === undefined ? {} : { actualVersion: harnessVersion }) },
    };
    signal.throwIfAborted();
    if (this.candidate) sameCandidate(this.candidate, candidate);
    this.candidate = candidate;
    if (this.installationIdentity !== undefined && installation.id !== this.installationIdentity) {
      throw new AgentBundleError("SOURCE_CHANGED", "solver runtime assets changed after the run was locked");
    }
    this.installationIdentity = installation.id;
    this.harnessVersion = harnessVersion;
    const provenance: SolverProvenance = {
      bundle: candidate.digest,
      harness: candidate.harness.name,
      ...(harnessVersion === undefined ? {} : { harnessVersion }),
      cliVersion: AGENT_BUNDLE_CORE_VERSION,
      installation: installation.id,
      ...(method === undefined ? {} : toolPolicyProvenance(policy, method)),
    };
    if (dify) {
      provenance.harnessVersionRange = candidate.harness.versionRange;
      provenance.runnerVersion = DIFY_RUNNER_VERSION;
    }
    if (identified.harness.name === "pi") {
      const artifact = this.piArtifactDigest;
      const configuration = this.piConfigurationDigest;
      if (artifact === undefined || configuration === undefined) {
        throw new AgentBundleError("ENV_RUNTIME_INSTALL_FAILED", "Pi bundle identity was not retained after verification");
      }
      provenance.artifact = artifact;
      provenance.configuration = configuration;
    }
    if (identified.harness.name === "deepagents") {
      provenance.pythonRuntime = await deepagentsPythonProvenance(this.options.environmentName, signal);
    }
    if (this.dshRuntime?.localDsh && this.options.runtime) {
      provenance.runtimeSelection = "local";
      provenance.runtimeReproducibility = "limited";
      const { entry, version } = this.dshRuntime.localDsh;
      const identity = await localDshIdentity(entry, version, signal);
      provenance.runtimeSourceContent = identity.source;
      provenance.runtimeDependencyContent = identity.dependencies;
      provenance.installation = "external-dsh:" + createHash("sha256").update(installation.id).digest("hex");
    }
    if (this.selected !== undefined) {
      const request = this.options.runtime;
      provenance.runtimeSelection = request && "source" in request ? "local" : request && "version" in request ? request.requested ?? "version" : "path";
      provenance.runtimeReproducibility = provenance.runtimeSelection === "local" ||
        ("locked" in this.selected && !this.selected.locked) ? "limited" : "locked";
      if (this.selected.dependencyIdentity) provenance.runtimeDependencyContent = this.selected.dependencyIdentity;
      provenance.runtimeContent = this.selected.identity;
      provenance.runtimeRecipeContent = this.selected.recipeIdentity;
      provenance.runtimeSourceContent = this.selected.sourceIdentity;
      if ("distributionVersion" in this.selected && this.selected.distributionVersion !== undefined)
        provenance.runtimeDistributionVersion = this.selected.distributionVersion;
      if (identified.harness.name === "pi") provenance.piSdkVersion = this.selected.version;
    }
    return provenance;
  }

  async runtimeInstallation(signal: AbortSignal): Promise<RuntimeInstallation> {
    if (!this.candidate) await this.provenance(signal);
    const candidate = this.candidate;
    if (candidate === undefined)
      throw new AgentBundleError("ENV_RUNTIME_INSTALL_FAILED", "agentbundle did not lock a candidate identity");
    const installation = await this.installation(candidate.harness, signal);
    if (installation.id !== this.installationIdentity)
      throw new AgentBundleError("SOURCE_CHANGED", "solver runtime assets changed after the run was locked");
    return installation;
  }

  async prepare(session: EnvironmentSession, context: AttemptContext): Promise<PreparedSolver> {
    if (!this.candidate) await this.provenance(context.signal);
    const candidate = this.candidate;
    const runtime = session.runtime;
    const options = sessionToolPolicy(candidate?.harness.name ?? "agentbundle", this.options, session);
    if (candidate && ["dify", "hermes"].includes(candidate.harness.name) && options.webSearch === "disabled") {
      unsupportedToolPolicy(candidate.harness.name, "the workflow owns web tools and cannot guarantee that hosted search is disabled");
    }
    const model = modelWithLimits(this.model, this.options.limits ?? {});
    if (candidate?.harness.name === "dify" && this.options.dify !== undefined)
      return prepareDify(this.path, this.options.dify, session, context, candidate, model);
    if (!candidate || !runtime?.stateRoot)
      throw new AgentBundleError(
        "ENV_RUNTIME_INSTALL_FAILED",
        "agentbundle requires an environment-prepared runtime and state directory",
      );
    const extra = this.selected;
    const bundle = { network: this.network, path: this.path, model, auth: this.auth, options,
      harnessVersion: this.harnessVersion,
      ...(extra && "deepagentsTarget" in extra && extra.deepagentsTarget ? { deepagentsTarget: extra.deepagentsTarget } : {}),
      ...(extra && "jiuwenswarmPython" in extra && extra.jiuwenswarmPython ? { jiuwenswarmPython: extra.jiuwenswarmPython } : {}),
      ...(extra && "dshEntry" in extra && extra.dshEntry ? { dshEntry: extra.dshEntry } : {}),
      ...(extra && "dshSdkBase" in extra && extra.dshSdkBase ? { dshSdkBase: extra.dshSdkBase } : {}),
    };
    if (candidate.harness.name === "deepagents") {
      if (this.options.environmentName === "docker") return prepareDeepagentsDocker(bundle, session, context, candidate);
      return prepareDeepagentsLocal(bundle, session, context, candidate);
    }
    if (candidate.harness.name === "hermes") return prepareHermes(bundle, session, context, candidate);
    if (candidate.harness.name === "jiuwenswarm") {
      if (this.options.environmentName === "docker") return prepareJiuwenswarmDocker(bundle, session, context, candidate);
      return prepareJiuwenswarm(bundle, session, context, candidate);
    }
    if (candidate.harness.name === "pi") return preparePi({ ...bundle, piArtifactDigest: this.piArtifactDigest }, session, context, candidate);
    return prepareDsh({ ...bundle, ...(this.dshRuntime?.localDsh ? { localDsh: this.dshRuntime.localDsh } : {}) }, session, context, candidate);
  }

  async solve(_input: PublicTask, _session: EnvironmentSession, _context: AttemptContext): Promise<SolveResult> {
    throw new AgentBundleError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "agentbundle must be executed through its prepared attempt handle",
    );
  }
}
