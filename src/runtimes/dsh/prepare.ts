import { normalizeAllowedHosts } from "../../core/policies/network-policy.js";
import { resolveModelInput } from "../multimodal/model.js";
import { loadAttachments, requireInputModalities } from "../multimodal/input.js";
import { consumePiRunner } from "../pi/process.js";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, posix } from "node:path";
import { parse, stringify } from "yaml";
import { pickSolverToolPolicy } from "../../core/validation/solver-tool-policy.js";
import { expectRecord } from "../../core/validation/input.js";

import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { AttemptContext, PreparedSolver } from "../../core/contracts/solver.js";

import { canonicalJson } from "../../core/results/run-manifest.js";
import { AgentBundleError, cliJson, cliOutput, parseInstalledBundle, parseVerifiedBundle, type VerifiedBundle } from "../agentbundle/cli.js";
import { DSH_VERSION } from "./runtime.js";

import { DSH_AUTH_ENV, DSH_ENDPOINT_PROVIDER, dshModelPatch, dshPermissionPatch, dshSdkPatch } from "./model.js";
import { consumeDsh } from "./protocol.js";

import { acquireRuntimeLock } from "../../infrastructure/runtime-installation/lock.js";
import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";
import { localDshMedia, localDshLauncher, type LocalDsh } from "./local-runtime.js";

import { type BundlePreparation, sameCandidate, customHomeDirectory, writeHomeConfig, claimPersistentState, preparedAttempt } from "../agentbundle/preparation-state.js";
export async function prepareDsh(
  preparation: BundlePreparation & { localDsh?: LocalDsh; dshEntry?: string; dshSdkBase?: string },
  session: EnvironmentSession,
  context: AttemptContext,
  candidate: VerifiedBundle,
): Promise<PreparedSolver> {
  preparation = { ...preparation, model: await resolveModelInput(preparation.model) };
  const runtime = session.runtime!;
  const stateRoot = runtime.stateRoot;
  if (stateRoot === undefined)
    throw new AgentBundleError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "agentbundle requires an environment-prepared state directory",
    );
  const local = runtime.persistent;
  const path = local ? join : posix.join;
  const node = local ? process.execPath : "node";
  const profile = preparation.options.dshprofile ?? "evaluator";
  const policy = pickSolverToolPolicy(preparation.options);
  const { tools, webSearch, webFetch } = policy;
  const restricted = Object.keys(policy).length > 0;
  const permissionPatch = dshPermissionPatch();
  // Isolated environments expose the model API at a mapped loopback endpoint;
  // the original configured endpoint stays authoritative in run records.
  const mapping = session.modelEndpoint;
  const modelPatch =
    mapping && preparation.model.endpoint === mapping.originEndpoint
      ? dshModelPatch({ ...preparation.model, endpoint: mapping.baseUrl })
      : dshModelPatch(preparation.model);
  // Preserve existing cache identities when the default profile is used.
  const identity = createHash("sha256")
    .update(
      canonicalJson({
        candidate,
        runtime: runtime.identity,
        modelPatch,
        permissions: permissionPatch,
        ...(restricted ? { toolPolicy: policy } : {}),
        ...(profile === "evaluator" ? {} : { profile }),
      }),
    )
    .digest("hex");
  // DSH creates deeply nested operation logs. A 96-bit directory keeps the
  // Windows path below legacy mkdir limits; local reuse verifies the full
  // identity marker before the shortened directory is admitted.
  const configuredHome = local ? preparation.options.dshhome : undefined;
  const customHome = configuredHome !== undefined;
  let state =
    configuredHome !== undefined ? await customHomeDirectory(configuredHome) : path(stateRoot, identity.slice(0, 24));
  let home = state;
  let dsh = preparation.dshEntry ? path(runtime.root, preparation.dshEntry)
    : path(runtime.root, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  const cli = path(runtime.root, "agentbundle", "run.mjs");
  const systemEnv = local
    ? runtimeProcessEnvironment()
    : { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
  const hostPath = Object.entries(systemEnv).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const env = {
    ...systemEnv,
    PATH: `${path(runtime.root, "node_modules", ".bin")}${local ? delimiter : ":"}${hostPath}`,
    HOME: home,
    USERPROFILE: home,
    DSH_BIN: dsh,
    DSH_HOME: home,
    DSH_PERMISSION_MODE: "danger-full-access",
    DSH_TELEMETRY_DISABLED: "1",
    AGENT_BUNDLE_REGISTRY: path(state, "registry.json"),
  };
  const start = session.start.bind(session);
  const command = (args: string[]) => ({
    executable: node,
    args: [cli, "--json", ...args, "--harness-version", candidate.harness.actualVersion ?? DSH_VERSION],
    cwd: runtime.root,
    env: preparation.network?.environment("runtime", env, runtime.persistent ? "host" : "container") ?? env,
    inheritEnv: false,
    input: null,
  });
  // Explicit homes need a location-based lock: different identities must not
  // concurrently write the same home or its shared model settings.
  const release = local
    ? await acquireRuntimeLock(
        customHome ? path(state, ".evaluator.lock") : path(stateRoot, `${identity}.lock`),
        context.signal,
      )
    : async () => {};
  try {
    if (local) state = await claimPersistentState(customHome ? dirname(state) : stateRoot, state, identity);
    const outputHook = path(runtime.root, "dsh-output-hook.mjs");
    if (local && preparation.localDsh) dsh = await localDshLauncher(preparation.localDsh, state, outputHook);
    home = state;
    env.HOME = home;
    env.DSH_BIN = dsh;
    env.USERPROFILE = home;
    env.DSH_HOME = home;
    env.AGENT_BUNDLE_REGISTRY = path(state, "registry.json");
    const bundle = local ? preparation.path : path(state, "bundle");
    if (!local) await session.upload(preparation.path, bundle, context.signal);
    const verified = parseVerifiedBundle(
      await cliJson(start, command(["verify", bundle, "--expect-digest", candidate.digest]), context.signal),
    );
    sameCandidate(candidate, verified);
    // run.mjs asks the SDK to force the install, so a matching stamp is not reused.
    const installed = parseInstalledBundle(
      await cliJson(start, command(["install", bundle, "--home", home, "--profile", profile]), context.signal),
    );
    sameCandidate(candidate, installed);
    if (installed.home !== home || installed.profile !== profile)
      throw new AgentBundleError("SOLVER_PROTOCOL_INVALID", "CLI installed outside the requested home or profile");
    await mkdir(context.paths.agent, { recursive: true });
    const modelFile = join(context.paths.agent, "model.patch.yaml");
    const permissions = join(context.paths.agent, "permissions.patch.yaml");
    await writeFile(modelFile, modelPatch, { mode: 0o600 });
    await writeFile(permissions, permissionPatch, { mode: 0o600 });
    const patch = path(state, "permissions.patch.yaml");
    const modelOverlay = path(state, "model.patch.yaml");
    if (customHome) {
      // This user-selected host directory is outside the environment's
      // managed upload roots; only the local solver writes these two files.
      await writeHomeConfig(modelOverlay, modelPatch);
      await writeHomeConfig(patch, permissionPatch);
    } else {
      await session.upload(modelFile, modelOverlay, context.signal);
      await session.upload(permissions, patch, context.signal);
    }
    const overlays = [modelOverlay, patch];
    const fallbackFetch = webFetch !== "disabled" && policy.mcp !== "disabled";
    const fallback = candidate.harness.actualVersion === DSH_VERSION && tools !== "none" &&
      (webSearch !== "disabled" || fallbackFetch);
    const network = session.solveNetwork;
    if (restricted || fallback) {
      const policyPatch = path(state, "tools.patch.yaml");
      const rows: Record<string, unknown>[] = restricted ? [
        { insert: [{ id: "evaluator-tool-policy", name: path(runtime.root, "dsh-tool-policy.mjs"), config: policy }] },
      ] : [];
      if (fallback) {
        rows.push({ insert: [{ id: "evaluator-search", name: path(runtime.root, "runtimes", "dsh", "assets", "search.mjs"),
          config: { search: webSearch !== "disabled", fetch: fallbackFetch,
            ...(typeof network === "object" ? { allowedHosts: normalizeAllowedHosts(network.allowedHosts) } : {}) } }] });
      }
      if (tools === "none") rows.unshift({ id: "tool-executor-native", disabled: false }, { id: "tool-executor-ptc", disabled: true });
      if (restricted) {
        const dump = await cliOutput(start, {
          executable: node, args: [dsh, "--profile", profile, "--dump-config"], cwd: session.workdir,
          env, inheritEnv: false, input: null,
        }, context.signal);
        const tree: unknown = parse(dump);
        if (!Array.isArray(tree)) throw new AgentBundleError("SOLVER_PROTOCOL_INVALID", "DSH composed Profile is not a patch list");
        for (const item of tree) {
          if (typeof item?.name !== "string" || typeof item.id !== "string") continue;
          const module = item.name.replace(/^@deepseek-ai\/dsh-/u, "");
          if ((policy.mcp === "disabled" && ["mcp-client", "mcp-resources"].includes(module)) ||
              (policy.skills === "disabled" && /^(skill($|-)|tool-skill$)/u.test(module)) ||
              (policy.subagent === "disabled" && /^(tool-)?subagent($|-)/u.test(module))) {
            rows.unshift({ id: item.id, disabled: true });
          }
          if (module === "tool-web" && (webSearch || webFetch)) {
            rows.unshift({ id: item.id,
              ...(webSearch === "enabled" || webFetch === "enabled" ? { disabled: false } : {}),
              config: { ...expectRecord(item.config ?? {}, "DSH tool-web config"),
                ...(webSearch === undefined ? {} : { search: webSearch === "enabled" }),
                ...(webFetch === undefined ? {} : { fetch: webFetch === "enabled" }) },
            });
          }
        }
      }
      const content = stringify(rows);
      if (customHome) await writeHomeConfig(policyPatch, content);
      else {
        const file = join(context.paths.agent, "tools.patch.yaml");
        await writeFile(file, content, { mode: 0o600 });
        await session.upload(file, policyPatch, context.signal);
      }
      overlays.push(policyPatch);
    }
    context.signal.throwIfAborted();
    await writeFile(
      join(context.paths.agent, "installation.json"),
      JSON.stringify({ ...installed, runtimeIdentity: runtime.identity, preparationIdentity: identity }),
      { mode: 0o600 },
    );
    return preparedAttempt(
      release,
      async (input, signal) => {
        const attemptOverlays = [...overlays];
        const resources: Record<string, unknown>[] = [];
        if (policy.mcp !== "disabled") {
          for (const [index, server] of (input.mcpServers ?? []).entries()) {
            if (server.transport !== "http") throw new AgentBundleError("CONFIG_INVALID", "DSH task MCP requires streamable HTTP");
            resources.push({ id: "evaluator-task-mcp-" + index, name: "@deepseek-ai/dsh-mcp-client",
              config: { transport: "streamable-http", serverName: server.name, url: server.url, failOnStartupError: true } });
          }
        }
        if (policy.skills !== "disabled" && input.skillsDirectories?.length) {
          resources.push({ id: "evaluator-task-skills", name: "@deepseek-ai/dsh-skill-filesystem",
            config: { providerName: "evaluator-task", includeDefaultRoots: false, customSkillDirs: input.skillsDirectories } });
        }
        if (resources.length) {
          const file = join(context.paths.agent, "task-resources.patch.yaml");
          const overlay = path(state, "task-resources.patch.yaml");
          const content = stringify([{ insert: resources }]);
          await writeFile(file, content, { mode: 0o600 });
          if (customHome) await writeHomeConfig(overlay, content);
          else await session.upload(file, overlay, signal);
          attemptOverlays.push(overlay);
        }
        if (input.attachments?.length) {
          if (candidate.harness.actualVersion !== undefined && candidate.harness.actualVersion !== DSH_VERSION) {
            throw new AgentBundleError("BENCHMARK_UNSUPPORTED", `DSH multimodal input requires validated version ${DSH_VERSION}`);
          }
          requireInputModalities(input, (preparation.model.inputModalities ?? ["text"]).filter(kind => kind !== "pdf"));
          if (local && preparation.localDsh) {
            const { entry, version } = preparation.localDsh;
            const { diagnostic } = await localDshMedia(entry, version);
            if (diagnostic) throw new AgentBundleError("BENCHMARK_UNSUPPORTED", diagnostic);
          }
          const media = await loadAttachments(input, session, { ...context, signal });
          const sdkPatch = join(context.paths.agent, "sdk.patch.yaml");
          await writeFile(sdkPatch, dshSdkPatch(profile, session.workdir));
          const sdkOverlay = path(state, "sdk.patch.yaml");
          if (customHome) await writeHomeConfig(sdkOverlay, await readFile(sdkPatch, "utf8"));
          else await session.upload(sdkPatch, sdkOverlay, signal);
          signal.throwIfAborted();
          return start({ executable: node, args: [path(runtime.root, "dsh-multimodal-runner.mjs")], cwd: session.workdir,
            env: { ...env, [DSH_AUTH_ENV]: preparation.auth.value }, inheritEnv: false,
            input: Buffer.from(JSON.stringify({ dsh, home, profile, key: context.key, patches: [...attemptOverlays, sdkOverlay],
              moduleBase: local && preparation.localDsh ? preparation.localDsh.entry
                : path(runtime.root, preparation.dshSdkBase ?? "package.json"),
              workdir: session.workdir, outputDir: session.agentOutputDir, prompt: input.prompt, media,
              provider: preparation.model.endpoint === null ? preparation.model.provider : DSH_ENDPOINT_PROVIDER, model: preparation.model.name,
              reasoningEffort: preparation.model.reasoningEffort })), }, signal);
        }
        return start(
          {
            executable: node,
            args: [...(local && preparation.localDsh ? [] : ["--import", outputHook]), dsh, "--profile", profile,
              ...attemptOverlays.flatMap(overlay => ["--patch", overlay]), "--json"],
            cwd: session.workdir,
            env: { ...env, [DSH_AUTH_ENV]: preparation.auth.value, EVALUATOR_DSH_OUTPUT_DIR: session.agentOutputDir },
            inheritEnv: false,
            input: Buffer.from(input.prompt),
          },
          signal,
        );
      },
      (handle, solveContext, signal, input) => input.attachments?.length
        ? consumePiRunner(handle, preparation.auth.value, join(solveContext.paths.agent, "stderr.log"), signal, solveContext.warning, solveContext.activity)
        : consumeDsh(handle, { ...solveContext, signal, environment: session, modelName: preparation.model.name }, preparation.auth.value),
      ["text", "image"],
    );
  } catch (error) {
    await release();
    throw error;
  }
}

  /**
   * Docker deepagents preparation: the venv and bundle were baked into the
   * solver image at build time (design/20260929-01 §2.1), so prepare only
   * cross-checks the image content against the locked candidate, records the
   * installation evidence and returns the in-container solve handle. The image
   * is immutable and the container is single-attempt, so no runtime lock is
   * needed.
   */
