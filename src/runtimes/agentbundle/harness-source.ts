import { rcompare, valid } from "semver";
import { githubRelease, latestNpm, releaseInput, wantsLatest } from "../shared/latest.js";
import { freezeDeepagents } from "../deepagents/lock.js";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { SolverRuntimeInspection } from "../../core/contracts/experiment-commands.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import { copyRuntimeInventory, runtimeInventory, runRuntimeCommand, runtimeSourceIdentity } from "../../infrastructure/runtime-installation/install.js";
import { deepagentsDockerRuntimeInstallation, deepagentsRuntimeInstallation } from "../deepagents/runtime.js";
import { localDshMedia, selectLocalDsh } from "../dsh/local-runtime.js";
import { DSH_VERSION, dshRuntimeInstallation, describeDshBundleRuntime } from "../dsh/runtime.js";
import { hermesRuntimeInstallation, resolveHermesRelease } from "../hermes/runtime.js";
import { JIUWENSWARM_DOCKER_SOURCE_TARGET, JIUWENSWARM_LOCAL_SOURCE_TARGET, JIUWENSWARM_VERSION, jiuwenswarmCheckoutFiles, jiuwenswarmCheckoutVersion, jiuwenswarmDependencyWheels, jiuwenswarmDistributionProbe, jiuwenswarmDockerRuntimeInstallation, jiuwenswarmProcessCliProbe, jiuwenswarmRuntimeInstallation, resolveJiuwenswarmCommand, resolveJiuwenswarmPython } from "../jiuwenswarm/runtime.js";
import { inspectPiSdk, piRuntimeInput } from "../pi/sdk-source.js";
import { PI_VERSION } from "../pi/agentbundle-runtime.js";
import { recipeIdentity } from "../shared/runtime-resolver.js";
import { exactNpmVersion, fileInfo, packageRoot, pathEntries, readPackage, runtimeSourceFiles, unavailable, type RuntimeSource } from "../shared/runtime-source.js";
import type { SolverToolPolicy } from "../../core/validation/solver-tool-policy.js";
import { assertHarnessVersionCompatible, verifyBundleCandidate } from "./sdk.js";

type Candidate = { kind: "checkout" | "package"; version: string; path: string };

async function readProject(path: string) {
  const manifest = join(path, "pyproject.toml");
  if (!(await fileInfo(manifest))?.isFile()) return undefined;
  const { project } = parse(await readFile(manifest, "utf8"));
  if (!project || typeof project !== "object" || Array.isArray(project)) return undefined;
  const name = "name" in project ? project.name : undefined;
  const version = "version" in project ? project.version : undefined;
  if (typeof name === "string" && typeof version === "string") return { name, version };
}

async function detectCheckout(name: string, path: string): Promise<Candidate | undefined> {
  const root = await realpath(path);
  if (name === "dsh") {
    const manifest = await readPackage(root);
    if (manifest?.name === "@deepseek-ai/dsh" && typeof manifest.version === "string" && (await fileInfo(join(root, "lib/bin.js")))?.isFile())
      return { kind: "package", version: manifest.version, path: root };
    if (!(await fileInfo(join(root, "pnpm-lock.yaml")))?.isFile()) return undefined;
    const workspace = await readPackage(join(root, "apps/cli"));
    if (workspace?.name === "@deepseek-ai/dsh" && typeof workspace.version === "string")
      return { kind: "checkout", version: workspace.version, path: root };
    return undefined;
  }
  if (name === "deepagents" && (await fileInfo(root))?.isFile()) {
    const version = /^deepagents-([0-9][A-Za-z0-9.+!]*)-py\d+(?:\.py\d+)*-none-any\.whl$/u.exec(basename(root))?.[1];
    if (version) return { kind: "package", version, path: root };
    return undefined;
  }
  const project = name === "deepagents" && !(await readProject(root))
    ? join(root, "libs/deepagents") : root;
  const python = await readProject(project);
  if (!python) return undefined;
  if (name === "hermes" && python.name === "hermes-agent") {
    for (const file of [".python-version", "pm/cli.py", "scripts/_activation.sh", "uv.lock"]) {
      if (!(await fileInfo(join(root, file)))?.isFile()) throw unavailable(name, `checkout requires ${file} for PM activation`);
    }
    // Hermes uses 0.0.0 in its build metadata and records release versions in its install stamp.
    const stamp = join(root, "install-stamp.json");
    if ((await fileInfo(stamp))?.isFile()) {
      const metadata: unknown = JSON.parse(await readFile(stamp, "utf8"));
      if (metadata && typeof metadata === "object" && "baseVersion" in metadata && typeof metadata.baseVersion === "string")
        return { kind: "checkout", version: exactNpmVersion(metadata.baseVersion, name), path: root };
    }
    if (python.version === "0.0.0")
      throw unavailable(name, "the checkout has no release version in install-stamp.json; supply a stamped release checkout");
    return { kind: "checkout", version: python.version, path: root };
  }
  if (name === "deepagents" && python.name === "deepagents" ||
    name === "jiuwenswarm" && ["jiuwenswarm", "workswarm"].includes(python.name) &&
      (await fileInfo(join(root, "jiuwenswarm/channels/process_cli/main.py")))?.isFile()) {
    return { kind: "checkout", version: python.version, path: project };
  }
}

export async function discoverBundleHarness(name: string, source: Exclude<RuntimeSource, { version: string }>,
  directory: string, env: NodeJS.ProcessEnv): Promise<Candidate> {
  const detected = async (path: string) => {
    if (await fileInfo(path)) return detectCheckout(name, path);
  };
  if ("path" in source) {
    const found = await detected(resolve(directory, source.path));
    if (!found) throw unavailable(name, "runtime.path does not point to a supported source checkout or installable package");
    return found;
  }
  const explicit = env[{ dsh: "DSH_CHECKOUT", deepagents: "DEEPAGENTS_CHECKOUT", hermes: "HERMES_CHECKOUT",
    jiuwenswarm: "JIUWENSWARM_CHECKOUT" }[name] ?? ""];
  if (explicit && (name !== "dsh" || env.DSH_BIN === undefined)) {
    const found = await detected(explicit);
    if (found) return found;
    throw unavailable(name, "the configured local checkout has an unsupported layout");
  }
  if (name === "dsh") {
    const entry = await selectLocalDsh(env);
    const root = await packageRoot(entry.entry, "@deepseek-ai/dsh");
    const found = root && await detected(root);
    if (found) return found;
  }
  if (name === "deepagents") {
    for (const environment of [env.VIRTUAL_ENV, env.CONDA_PREFIX]) {
      if (!environment) continue;
      const library = join(environment, "lib");
      const interpreters = (await fileInfo(library))?.isDirectory() ? await readdir(library) : [];
      const sites = [join(environment, "Lib/site-packages"), ...interpreters.filter(item => /^python3\.\d+$/u.test(item))
        .map(item => join(library, item, "site-packages"))];
      for (const site of sites) {
        if (!(await fileInfo(site))?.isDirectory()) continue;
        for (const item of await readdir(site)) {
          const metadata = join(site, item, "direct_url.json");
          if (!/^deepagents-.*\.dist-info$/u.test(item) || !(await fileInfo(metadata))?.isFile()) continue;
          const { url, dir_info: directory } = JSON.parse(await readFile(metadata, "utf8"));
          if (typeof url === "string" && url.startsWith("file:") && directory?.editable === true) {
            const found = await detected(fileURLToPath(url));
            if (found) return found;
          }
        }
      }
    }
  }
  if (name === "hermes" || name === "jiuwenswarm") {
    const entries = await pathEntries([name === "hermes" ? "hermes" : "jiuwenswarm-process"], env);
    for (const entry of entries) {
      let path = dirname(await realpath(entry));
      for (let depth = 0; depth < 5 && path !== dirname(path); depth++, path = dirname(path)) {
        const found = await detected(path);
        if (found) return found;
      }
    }
  }
  throw unavailable(name, "no portable local installation was found; use runtime.path with the Harness checkout or a supported package");
}

function validateVersion(name: string, version: string) {
  if (name === "jiuwenswarm")
    throw unavailable(name, "runtime.version is unavailable because there is no verified release providing jiuwenswarm-process; use runtime.path or runtime.source: local");
  exactNpmVersion(version, name);
}

function candidateVersion(name: string, version: string) {
  return name === "jiuwenswarm" ? jiuwenswarmCheckoutVersion(version)
    : { compatibility: exactNpmVersion(version, name), distribution: undefined };
}

async function dshWorkspaceSdkBase(files: RuntimeInstallation["files"]): Promise<string> {
  let sdk: string | undefined;
  for (const file of files) {
    if (!file.target.endsWith("/package.json") || (await readPackage(dirname(file.source)))?.name !== "@deepseek-ai/dsh-sdk-client")
      continue;
    if (sdk !== undefined) throw unavailable("dsh", "the selected workspace contains multiple @deepseek-ai/dsh-sdk-client packages");
    sdk = file.target;
  }
  if (sdk === undefined) throw unavailable("dsh", "the selected workspace is missing @deepseek-ai/dsh-sdk-client");
  return sdk;
}

async function latestDeepagents(signal: AbortSignal, network?: NetworkAccess) {
  const index = network?.settings.sources.python.index ?? "https://pypi.org/simple";
  const response = await (network?.fetch ?? fetch)(index.replace(/\/+$/u, "") + "/deepagents/", {
    headers: { accept: "text/html", "cache-control": "no-cache" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throw unavailable("deepagents", "latest release lookup failed with HTTP " + response.status);
  const versions = Array.from((await response.text()).matchAll(/<a\s+([^>]*)>deepagents-(\d+\.\d+\.\d+)-[^<]+\.whl<\/a>/giu))
    .flatMap(([, attributes, version]) => version && valid(version) && !/data-yanked/iu.test(attributes ?? "") ? [version] : []);
  const latest = versions.sort(rcompare)[0];
  if (!latest) throw unavailable("deepagents", "no stable release in the configured Python index");
  return latest;
}

export async function bundleRuntimeInput(bundle: string, source: RuntimeSource | undefined, directory: string,
  signal: AbortSignal, network?: NetworkAccess, environment?: string): Promise<SolverRuntimeInput | undefined> {
  const { harness } = await verifyBundleCandidate(resolve(directory, bundle));
  const name = harness.name;
  if (name === "pi") {
    assertHarnessVersionCompatible(PI_VERSION, harness.versionRange);
    return piRuntimeInput(source, directory, signal, network);
  }
  if (wantsLatest(source)) {
    if (!source && (name === "dify" || name === "jiuwenswarm")) return;
    let version: string;
    if (name === "dsh") version = await latestNpm("@deepseek-ai/dsh", signal, network);
    else if (name === "deepagents") version = await latestDeepagents(signal, network);
    else if (name === "hermes") version = (await githubRelease("NousResearch/hermes-agent", signal, network)).replace(/^v/u, "");
    else throw unavailable(name, "no managed latest release available");
    assertHarnessVersionCompatible(version, harness.versionRange);
    const input = await bundleRuntimeInput(bundle, { version }, directory, signal, network, environment);
    return name === "hermes" ? input : releaseInput(name, version, signal, input);
  }
  if ("version" in source) {
    if (harness.name === "deepagents" && environment === "docker") {
      validateVersion("deepagents", source.version);
      assertHarnessVersionCompatible(source.version, harness.versionRange);
      return freezeDeepagents(resolve(directory, bundle), source.version, undefined, signal, network);
    }
    if (name === "hermes") {
      validateVersion(name, source.version);
      assertHarnessVersionCompatible(source.version, harness.versionRange);
      const commit = await resolveHermesRelease(source.version, signal, network);
      return releaseInput(name, source.version, signal, undefined, { "hermes-commit.json": commit });
    }
    if (name !== "dsh") return;
    validateVersion("dsh", source.version);
    const runtime = await describeDshBundleRuntime("docker", signal, harness.versionRange, undefined, network, source.version);
    return { entry: "runtime", files: runtime.installation.files
      .filter(file => ["package.json", "package-lock.json"].includes(file.target))
      .map(file => ({ ...file, target: "runtime/" + file.target })),
      async dispose() { if (runtime.directory) await rm(runtime.directory, { recursive: true, force: true }); } };
  }
  if (environment === "local" && harness.name === "jiuwenswarm") return;
  if (environment === "docker" && "source" in source)
    throw unavailable(harness.name, "cannot migrate installed dependencies; select runtime.path to build for Docker");
  const found = await discoverBundleHarness(harness.name, source, directory, process.env);
  assertHarnessVersionCompatible(candidateVersion(harness.name, found.version).compatibility, harness.versionRange);
  if (harness.name === "deepagents" && environment === "docker")
    return freezeDeepagents(resolve(directory, bundle), found.version, found, signal, network);
  if (harness.name === "dsh" && found.kind === "package") {
    const stage = await mkdtemp(join(tmpdir(), "evaluator-dsh-package-"));
    const dispose = () => rm(stage, { recursive: true, force: true });
    try {
      const files = await runtimeSourceFiles(found.path, "runtime", signal, "package");
      await copyRuntimeInventory(await runtimeInventory({ id: "dsh", files, commands: [], probes: [] }, "source", signal), stage, signal);
      const root = join(stage, "runtime");
      await runRuntimeCommand({ executable: "npm", args: ["install", "--package-lock-only", "--save-prod", "--save-exact",
        "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "@deepseek-ai/dsh-sdk-client@" + found.version] }, root, signal, network);
      return { entry: "runtime", files: await runtimeSourceFiles(root, "runtime", signal, "package"), dispose };
    } catch (error) { await dispose(); throw error; }
  }
  if ((await fileInfo(found.path))?.isFile()) {
    const entry = `runtime/${basename(found.path)}`;
    return { entry, files: [{ source: found.path, target: entry }] };
  }
  const files = harness.name === "jiuwenswarm" ? await jiuwenswarmCheckoutFiles(found.path, "runtime", signal)
    : await runtimeSourceFiles(found.path, "runtime", signal, found.kind);
  if (harness.name === "jiuwenswarm") {
    files.push(...(await jiuwenswarmDependencyWheels(found.path)).map(file => ({
      source: file.source, target: `runtime/.evaluator-jiuwen-wheels/${basename(file.source)}`,
    })));
  }
  return { entry: "runtime", files };
}

export async function inspectBundleHarness(bundle: string, source: RuntimeSource | undefined, directory: string,
  env: NodeJS.ProcessEnv, environment: string, signal: AbortSignal, policy: SolverToolPolicy = {}): Promise<SolverRuntimeInspection> {
  const selection = !source ? "default" : "version" in source ? "version" : "path" in source ? "path" : "local";
  let name: string | undefined;
  try {
    signal.throwIfAborted();
    const { harness } = await verifyBundleCandidate(bundle);
    name = harness.name;
    const limited = selection === "local" || name === "hermes" || (name === "jiuwenswarm" && source !== undefined) ||
      (name === "deepagents" && environment === "local");
    const details = limited ? { reproducibility: "limited" as const } : {};
    if (environment === "docker" && selection === "local")
      throw unavailable(name, "cannot migrate installed dependencies; select runtime.path to build for Docker");
    if (selection === "local" && (name === "deepagents" || name === "hermes"))
      throw unavailable(name, "this adapter requires a managed Python environment; use runtime.path for an explicit build");
    if (name === "hermes" && Object.keys(policy).some(key => key !== "webSearch" || policy.webSearch !== "enabled"))
      throw unavailable(name, "Hermes cannot enforce the requested tool restrictions");
    if (name === "dsh" && Object.keys(policy).length && !wantsLatest(source) && (!("version" in source) || source.version !== DSH_VERSION))
      throw unavailable(name, "tool policy requires the validated DSH release " + DSH_VERSION);
    if (name === "pi") {
      assertHarnessVersionCompatible(PI_VERSION, harness.versionRange);
      return inspectPiSdk(source, directory, env, environment);
    }
    if (name === "dify") {
      if (source) throw unavailable(name, "configure the remote workflow through agentbundle.dify");
      return { harness: name, source: "default", kind: "remote", status: "recognized" };
    }
    if (wantsLatest(source) && name !== "jiuwenswarm")
      return { ...details, harness: name, source: selection, kind: "managed", version: "latest", status: "recognized" };
    if (!source) {
      assertHarnessVersionCompatible(JIUWENSWARM_VERSION, harness.versionRange);
      return { harness: name, source: selection, kind: "managed", version: JIUWENSWARM_VERSION, status: "recognized" };
    }
    if ("version" in source) {
      validateVersion(name, source.version);
      assertHarnessVersionCompatible(source.version, harness.versionRange);
      return { ...details, harness: name, source: selection, kind: "managed", version: source.version, status: "recognized" };
    }
    const found = await discoverBundleHarness(name, source, directory, env);
    const version = candidateVersion(name, found.version);
    assertHarnessVersionCompatible(version.compatibility, harness.versionRange);
    const diagnostic = name === "dsh" && "source" in source
      ? (await localDshMedia((await selectLocalDsh(env)).entry, version.compatibility)).diagnostic : undefined;
    return { ...details, ...(diagnostic ? { diagnostic } : {}), harness: name, source: selection, kind: found.kind, version: version.distribution ?? version.compatibility, status: "recognized" };
  } catch (error) {
    signal.throwIfAborted();
    return { ...(name ? { harness: name } : {}), source: selection, kind: "unknown", status: "unavailable",
      diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

export class BundleHarnessSelection {
  private stage?: string;
  private dsh?: Awaited<ReturnType<typeof describeDshBundleRuntime>>;
  private pending?: ReturnType<BundleHarnessSelection["prepare"]>;

  constructor(private readonly source: RuntimeSource, private readonly directory: string,
    private readonly environment: string, private readonly network?: NetworkAccess, private readonly frozen?: string) {}

  get(harness: { name: string; versionRange: string }, bundle: string, signal: AbortSignal) {
    return this.pending ??= this.prepare(harness, bundle, signal);
  }

  private async prepare({ name, versionRange }: { name: string; versionRange: string }, bundle: string, signal: AbortSignal): Promise<{
    installation: RuntimeInstallation; version: string; distributionVersion?: string; identity: string; sourceIdentity: string;
    dependencyIdentity?: string; recipeIdentity: string; locked: boolean;
    dshEntry?: string; dshSdkBase?: string; deepagentsTarget?: string; jiuwenswarmPython?: string;
  }> {
    signal.throwIfAborted();
    if (name === "dify") throw unavailable(name, "configure the remote workflow through agentbundle.dify");
    const source = this.frozen && !("version" in this.source) ? { path: this.frozen } : this.source;
    if ("source" in source && (name === "deepagents" || name === "hermes"))
      throw unavailable(name, "cannot reuse the installed Python environment directly; select runtime.path for an explicit build");
    let candidate: Candidate | undefined;
    let version: string;
    let distributionVersion: string | undefined;
    if ("version" in source) {
      validateVersion(name, source.version);
      version = source.version;
    } else {
      candidate = await discoverBundleHarness(name, source, this.directory, process.env);
      const selectedVersion = candidateVersion(name, candidate.version);
      version = selectedVersion.compatibility;
      distributionVersion = selectedVersion.distribution;
    }
    assertHarnessVersionCompatible(version, versionRange);
    const docker = this.environment === "docker";
    const stage = this.stage = await mkdtemp(join(tmpdir(), `evaluator-${name}-selection-`));
    const extra: { dshEntry?: string; dshSdkBase?: string; deepagentsTarget?: string; jiuwenswarmPython?: string } = {};
    let sourceFiles: RuntimeInstallation["files"] = [];
    let installation: RuntimeInstallation;
    switch (name) {
      case "dsh": {
        if (!candidate) {
          if (this.frozen) installation = await dshRuntimeInstallation(signal, version, this.frozen);
          else {
            this.dsh = await describeDshBundleRuntime("docker", signal, versionRange, undefined, this.network, version);
            installation = this.dsh.installation;
          }
          sourceFiles = installation.files.filter(file => file.target === "package-lock.json");
          break;
        }
        const defaults = await dshRuntimeInstallation(signal);
        const files = defaults.files.filter(file => !["package.json", "package-lock.json"].includes(file.target));
        const root = "dsh-candidate";
        sourceFiles = await runtimeSourceFiles(candidate.path, root, signal, candidate.kind);
        files.push(...sourceFiles);
        const commands: RuntimeInstallation["commands"] = [];
        if (candidate.kind === "checkout") {
          const manifest = await readPackage(candidate.path);
          const tool = /^pnpm@(\d+\.\d+\.\d+)/u.exec(String(manifest?.packageManager))?.[1];
          if (!tool) throw unavailable(name, "DSH checkout must declare a pinned pnpm version");
          const command = ["exec", "--yes", "--package=pnpm@" + tool, "--", "pnpm"];
          commands.push({ executable: "npm", args: [...command, "install", "--frozen-lockfile"], cwd: root },
            { executable: "npm", args: [...command, "run", "build"], cwd: root });
          extra.dshEntry = `${root}/apps/cli/lib/bin.js`;
          extra.dshSdkBase = await dshWorkspaceSdkBase(sourceFiles);
        } else {
          // Published DSH lists the SDK as a dev dependency. The installed
          // copy needs it in production for the Evaluator's multimodal runner.
          if (this.frozen) commands.push({ executable: "npm", args: ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: root });
          else commands.push({ executable: "npm", args: ["install", "--save-prod", "--omit=dev", "--ignore-scripts",
            "--no-audit", "--no-fund", `@deepseek-ai/dsh-sdk-client@${version}`], cwd: root });
          extra.dshEntry = `${root}/lib/bin.js`;
          extra.dshSdkBase = `${root}/package.json`;
        }
        installation = { ...defaults, files, commands, probes: [...defaults.probes.slice(1),
          { executable: "node", args: [extra.dshEntry, "--version"] },
          { executable: "node", args: ["dsh-multimodal-runner.mjs", "--probe", extra.dshSdkBase] }] };
        break;
      }
      case "deepagents": {
        const constraints = join(stage, "constraints.txt");
        await writeFile(constraints, `deepagents==${version}\n`);
        const target = candidate?.kind === "package" ? `deepagents-candidate/${basename(candidate.path)}` : "deepagents-candidate";
        sourceFiles = !candidate ? [] : candidate.kind === "package" ? [{ source: candidate.path, target }]
          : await runtimeSourceFiles(candidate.path, target, signal);
        if (candidate) extra.deepagentsTarget = target;
        const locked = docker && this.frozen !== undefined;
        if (locked && this.frozen) {
          const root = candidate ? dirname(this.frozen) : this.frozen;
          sourceFiles.push({ source: join(root, "requirements.txt"), target: "deepagents/requirements.txt" });
        }
        const options = { version, constraints, files: sourceFiles, locked, ...(candidate ? { target } : {}) };
        installation = docker ? await deepagentsDockerRuntimeInstallation(bundle, signal, options)
          : await deepagentsRuntimeInstallation(signal, options);
        break;
      }
      case "hermes": {
        if (candidate) sourceFiles = await runtimeSourceFiles(candidate.path, "hermes-agent", signal);
        const commit = candidate ? undefined : this.frozen
          ? String(JSON.parse(await readFile(join(this.frozen, "hermes-commit.json"), { encoding: "utf8", signal })))
          : await resolveHermesRelease(version, signal, this.network);
        if (commit) {
          const pin = join(stage, "hermes-commit");
          await writeFile(pin, commit);
          sourceFiles.push({ source: pin, target: "hermes/release-commit" });
        }
        installation = await hermesRuntimeInstallation(signal, this.network, docker, { version, ...(commit ? { commit } : {}),
          ...(candidate ? { files: sourceFiles } : {}) });
        if (commit) installation.files.push(...sourceFiles);
        break;
      }
      case "jiuwenswarm": {
        if (!candidate || distributionVersion === undefined) throw unavailable(name, "a headless checkout is required");
        if (docker) {
          sourceFiles = (await jiuwenswarmCheckoutFiles(candidate.path, JIUWENSWARM_DOCKER_SOURCE_TARGET, signal))
            .filter(file => /^(?:pyproject\.toml|MANIFEST\.in|LICENSE|OPEN_SOURCE_SOFTWARE_NOTICE\.md|jiuwenswarm\/|jiuwenbox\/)/u
              .test(file.target.slice(JIUWENSWARM_DOCKER_SOURCE_TARGET.length + 1)));
          installation = await jiuwenswarmDockerRuntimeInstallation(bundle, signal, {
            checkout: candidate.path, files: sourceFiles, version: distributionVersion,
          });
          sourceFiles = [...sourceFiles, ...installation.files.filter(file => file.target.startsWith("jiuwenswarm/deps/"))];
        } else {
          const command = await resolveJiuwenswarmCommand({ JIUWENSWARM_CHECKOUT: candidate.path });
          if (!command) throw unavailable(name, "the checkout has no prepared local jiuwenswarm-process; run uv sync in the checkout or use Docker");
          const python = extra.jiuwenswarmPython = await resolveJiuwenswarmPython(command.command);
          const base = await jiuwenswarmRuntimeInstallation(signal);
          sourceFiles = await jiuwenswarmCheckoutFiles(candidate.path, JIUWENSWARM_LOCAL_SOURCE_TARGET, signal);
          installation = { ...base, files: [...base.files, ...sourceFiles], probes: [...base.probes,
            jiuwenswarmDistributionProbe(python, distributionVersion),
            { ...jiuwenswarmProcessCliProbe(python), env: { PYTHONPATH: `{root}/${JIUWENSWARM_LOCAL_SOURCE_TARGET}` } },
          ] };
        }
        break;
      }
      default:
        throw unavailable(name, "unsupported Bundle Harness");
    }
    const inventory = await runtimeInventory(installation, "source", signal);
    const snapshot = join(stage, "snapshot");
    await copyRuntimeInventory(inventory, snapshot, signal);
    const locks = sourceFiles.filter(file => /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|uv\.lock|poetry\.lock|requirements\.txt)$|\.whl$/u.test(file.target));
    const locked = name === "dsh" ? locks.length > 0 : name === "deepagents" && docker && this.frozen !== undefined;
    return { ...extra, locked, version, identity: inventory.identity,
      recipeIdentity: recipeIdentity(installation, inventory, sourceFiles),
      ...(locks.length ? { dependencyIdentity: runtimeSourceIdentity(inventory, locks.map(f => f.target), version) } : {}),
      ...(distributionVersion === undefined ? {} : { distributionVersion }),
      sourceIdentity: runtimeSourceIdentity(inventory, sourceFiles.filter(file => !locks.includes(file) || file.target.endsWith(".whl"))
        .map(file => file.target), distributionVersion ?? version),
      installation: { ...installation,
        id: `${name}:${inventory.identity}`,
        files: inventory.files.map(file => ({ source: join(snapshot, file.target), target: file.target })) } };
  }

  async dispose() {
    await this.pending?.catch(() => undefined);
    await Promise.all([this.stage, this.dsh?.directory].map(path => path === undefined ? undefined : rm(path, { recursive: true, force: true })));
  }
}
