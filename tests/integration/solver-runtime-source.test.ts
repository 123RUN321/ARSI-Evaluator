import { bootstrap } from "../../src/application/plugins/bootstrap.js";
import { loadConfig as loadExperiment } from "../../src/application/config.js";
import { NetworkRuntime } from "../../src/infrastructure/network/runtime.js";
import { frozenSource, latestNpm } from "../../src/runtimes/shared/latest.js";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { runCli } from "../../src/cli/main.js";
import type { PluginFactoryContext } from "../../src/core/contracts/plugin.js";
import type { Solver } from "../../src/core/contracts/solver.js";
import { assertResumeSolverProvenance, assertSolverProvenance } from "../../src/core/results/solver-provenance.js";
import { runDockerCommand } from "../../src/infrastructure/containers/command.js";
import { DockerRuntime } from "../../src/infrastructure/containers/runtime.js";
import { PINNED_NODE_IMAGE, type DockerCommand } from "../../src/infrastructure/containers/runtime-contract.js";
import { copyRuntimeArchive, prepareRaySolverRuntime, readRunSolverRuntime, receiveRuntimeArchive, retainRunSolverRuntime, runtimeArchivePath,
  solverRuntimeReference, stageSolverRuntime } from "../../src/infrastructure/ray/solver-runtime-input.js";
import { prepareLocalRuntime, runRuntimeCommand } from "../../src/infrastructure/runtime-installation/install.js";
import { TransferClient } from "../../src/infrastructure/transfer/client.js";
import { startTransferReceiver } from "../../src/infrastructure/transfer/https.js";
import { BundleHarnessSelection, bundleRuntimeInput, discoverBundleHarness, inspectBundleHarness } from "../../src/runtimes/agentbundle/harness-source.js";
import { codexRuntimeInstallation } from "../../src/runtimes/codex/runtime.js";
import { localDshIdentity } from "../../src/runtimes/dsh/local-runtime.js";
import { inspectPiSdk, PiSdkSelection } from "../../src/runtimes/pi/sdk-source.js";
import { discoverNativeSolver, nativeRuntimeInput, createNativeRuntimeProvider } from "../../src/runtimes/shared/native-solver-source.js";
import { parseRuntimeSource, runtimeSourceFiles } from "../../src/runtimes/shared/runtime-source.js";
import { createGatewayCertificate } from "../fixtures/ray/gateway-certificate.js";

const roots: string[] = [];
const signal = new AbortController().signal;
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "evaluator-solver-source-"));
  roots.push(root);
  const candidate = join(root, "candidate");
  await mkdir(join(candidate, "bin"), { recursive: true });
  await writeFile(join(candidate, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.167.0", bin: { codex: "./bin/codex.js" } }));
  await writeFile(join(candidate, "bin", "codex.js"), [
    'if (process.argv.includes("--version")) console.log("codex-cli 0.167.0");',
    'else if (process.argv.includes("--help")) console.log("--json --ephemeral");',
    'else if (process.argv.includes("mcp")) console.log("[]");',
    'else console.log("modified runtime");',
  ].join("\n"));
  return root;
}

function select(root: string, mode: "local" | "docker", source: NonNullable<ReturnType<typeof parseRuntimeSource>>,
  runtimeInstallation: NonNullable<Solver["runtimeInstallation"]> = codexRuntimeInstallation) {
  const context: PluginFactoryContext = {
    environmentName: mode, configDirectory: root, services: {}, resolvePath: path => join(root, path),
  };
  const solver = createNativeRuntimeProvider("codex", source, context, {}, runtimeInstallation);
  return { solver, dispose: solver.dispose };
}

test("inspect resolves configured sources offline and rejects an unrecognized path", async () => {
  const root = await fixture();
  const yaml = join(root, "experiment.yaml");
  const stdout: string[] = [];
  const stderr: string[] = [];
  const cli = { out: (line: string) => stdout.push(line), error: (line: string) => stderr.push(line) };
  const write = (runtime: unknown) => writeFile(yaml, stringify({
    services: { default: { model: "fixture", base_url: "https://model.invalid/v1", api_key: "${UNSET_SOLVER_RUNTIME_TEST_KEY}" } },
    benchmark: { name: "terminalbench", solver: { name: "codex", config: { runtime } } },
    environment: { name: "docker", config: { dockerExecutable: "absent-docker-fixture", platform: "linux/amd64" } },
  }));
  await write({ path: "./candidate" });
  expect(await runCli(["inspect", yaml], cli)).toBe(0);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({
    solver: "codex", harness: "codex", source: "path", version: "0.167.0", kind: "package",
    status: "recognized", platform: "linux/amd64",
  });
  await write({ version: "0.166.0" });
  expect(await runCli(["inspect", yaml], cli)).toBe(0);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({ source: "version", version: "0.166.0" });
  await write({ path: "./missing" });
  expect(await runCli(["inspect", yaml], cli)).toBe(2);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({ status: "unavailable", diagnostic: expect.stringContaining("not readable") });
  await write({ source: "local", path: "./candidate" });
  expect(await runCli(["inspect", yaml], cli)).toBe(2);
  expect(stderr.join("\n")).toContain("select exactly one");
});

test.each([
  "codex", "claudecode", "codebuddy", "qwencode", "kimicode", "minimaxcode", "opencode", "zcode", "trae",
])("inspect recognizes the default %s independently of Docker and credentials", async name => {
  const root = await fixture();
  const yaml = join(root, "experiment.yaml");
  const stdout: string[] = [];
  await writeFile(yaml, stringify({
    services: { default: { model: "fixture", base_url: "https://model.invalid/v1", api_key: "${UNSET_SOLVER_RUNTIME_TEST_KEY}" } },
    benchmark: { name: "terminalbench", solver: name },
    environment: { name: "docker", config: { dockerExecutable: "absent-docker-fixture", platform: "linux/amd64" } },
  }));
  expect(await runCli(["inspect", yaml], { out: line => stdout.push(line), error: () => {} })).toBe(0);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({
    solver: name, harness: name, source: "default", kind: "managed", status: "recognized", version: "latest",
  });
});

test("inspect rejects a native Linux arm64 candidate for an explicit Linux amd64 experiment", async () => {
  const root = await fixture();
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  elf.writeUInt16LE(183, 18);
  await writeFile(join(root, "native-codex"), elf);
  const yaml = join(root, "experiment.yaml");
  await writeFile(yaml, stringify({
    services: { default: { model: "fixture", base_url: "https://model.invalid/v1", api_key: "${UNSET_SOLVER_RUNTIME_TEST_KEY}" } },
    benchmark: { name: "terminalbench", solver: { name: "codex", config: { runtime: { path: "./native-codex" } } } },
    environment: { name: "docker", config: { platform: "linux/amd64" } },
  }));
  const stdout: string[] = [];
  expect(await runCli(["inspect", yaml], { out: line => stdout.push(line), error: () => {} })).toBe(2);
  expect(JSON.parse(stdout.at(-1)!).solverRuntime).toMatchObject({
    status: "unavailable", diagnostic: expect.stringMatching(/linux\/arm64.*linux\/amd64/u),
  });
});

test("Pi inspection requires the selected package's built export", async () => {
  const root = await fixture();
  await writeFile(join(root, "candidate/package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent",
    version: "1.2.3", exports: { ".": { import: "./dist/index.js" } } }));
  const inspect = () => inspectPiSdk({ path: "candidate" }, root, {});
  expect(await inspect()).toMatchObject({ status: "unavailable", diagnostic: expect.stringContaining("missing its built JavaScript entry") });
  await mkdir(join(root, "candidate/dist"));
  await writeFile(join(root, "candidate/dist/index.js"), "export {};");
  expect(await inspect()).toMatchObject({ status: "recognized", version: "1.2.3", kind: "package" });
});

test("ZCode discovers a built CommonJS entry and requires its provider resources", async () => {
  const root = await fixture();
  const candidate = join(root, "candidate");
  const entry = join(candidate, "zcode.cjs");
  await writeFile(entry, "console.log('0.17.1');");
  const detect = () => discoverNativeSolver("zcode", { path: entry }, root, {}, "local");
  await expect(detect()).rejects.toThrow(/provider\/zcode-builtin\.json/u);
  await mkdir(join(candidate, "provider"));
  await writeFile(join(candidate, "provider/zcode-builtin.json"), "{}");
  await expect(detect()).resolves.toMatchObject({ kind: "package", entry: "zcode.cjs" });
});

test("Hermes recognizes the release stamped onto a checkout with placeholder project metadata", async () => {
  const root = await fixture();
  const candidate = join(root, "candidate");
  await writeFile(join(candidate, "pyproject.toml"), '[project]\nname = "hermes-agent"\nversion = "0.0.0"\n');
  await mkdir(join(candidate, "scripts"));
  await mkdir(join(candidate, "pm"));
  for (const file of [".python-version", "pm/cli.py", "uv.lock"]) await writeFile(join(candidate, file), "");
  const detect = () => discoverBundleHarness("hermes", { path: "candidate" }, root, {});
  await expect(detect()).rejects.toThrow(/_activation\.sh/u);
  await writeFile(join(candidate, "scripts/_activation.sh"), "");
  await expect(detect()).rejects.toThrow(/install-stamp\.json/u);
  await writeFile(join(candidate, "install-stamp.json"), JSON.stringify({ baseVersion: "0.21.6", displayVersion: "0.21.6" }));
  await expect(detect()).resolves.toMatchObject({ kind: "checkout", version: "0.21.6" });
});

test("a PATH binary in an npm platform package wins over a same-named launcher manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "evaluator-platform-bin-"));
  roots.push(root);
  const bin = join(root, "vendor/linux/bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.167.0-linux-x64" }));
  const elf = Buffer.alloc(64);
  elf.writeUInt32BE(0x7f454c46);
  elf[4] = 2;
  elf.writeUInt16LE(0x3e, 18);
  await writeFile(join(bin, "codex"), elf, { mode: 0o755 });
  const resolve = (platform: "linux/amd64" | "linux/arm64") =>
    discoverNativeSolver("codex", { source: "local" }, root, { PATH: bin }, "docker", platform);
  expect(await resolve("linux/amd64")).toMatchObject({ kind: "binary", entry: "codex", platform: "linux/amd64" });
  await expect(resolve("linux/arm64")).rejects.toThrow(/linux\/amd64/u);
});

test("local DSH identifies the optional SDK separately and reports missing or incompatible image support", async () => {
  const root = await mkdtemp(join(tmpdir(), "evaluator-local-dsh-"));
  roots.push(root);
  const modules = join(root, "node_modules/@deepseek-ai");
  const entry = join(modules, "dsh/lib/bin.js");
  const version = "0.2.2-rc.1";
  await mkdir(join(modules, "dsh/lib"), { recursive: true });
  await writeFile(entry, "throw Error('inspection must not execute the CLI')");
  await writeFile(join(modules, "dsh/package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version }));
  const bundle = join(process.cwd(), "tests/fixtures/agentbundle/dsh-deepswe");
  const inspect = () => inspectBundleHarness(bundle, { source: "local" }, root, { DSH_BIN: entry }, "local", signal);
  expect(await inspect()).toMatchObject({ status: "recognized", diagnostic: expect.stringContaining("dsh-sdk-client") });
  const before = await localDshIdentity(entry, version, signal);
  for (const [name, specifier] of [["dsh-sdk-client", "."], ["dsh-llm", "./assistant-stream"]] as const) {
    const dir = join(modules, name);
    await mkdir(dir);
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "@deepseek-ai/" + name, version, exports: { [specifier]: "./index.js" } }));
    await writeFile(join(dir, "index.js"), "throw Error('inspection must not load the SDK')");
  }
  expect((await inspect()).diagnostic).toBeUndefined();
  const installed = await localDshIdentity(entry, version, signal);
  expect(installed.source).toBe(before.source);
  expect(installed.dependencies).not.toBe(before.dependencies);
  await writeFile(join(modules, "dsh-sdk-client/index.js"), "throw Error('modified SDK')");
  expect((await localDshIdentity(entry, version, signal)).dependencies).not.toBe(installed.dependencies);
  await writeFile(join(modules, "dsh-sdk-client/package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-sdk-client", version: "0.1.0" }));
  expect((await inspect()).diagnostic).toContain("0.1.0");
});

test.each(["package", "checkout"] as const)("DSH multimodal SDK probe resolves from the selected %s", async kind => {
  const root = await fixture();
  const candidate = join(root, "candidate");
  const bundle = join(process.cwd(), "tests/fixtures/agentbundle/dsh-deepswe");
  const version = "0.2.2-rc.1";
  const workspace = kind === "checkout";
  const cli = workspace ? join(candidate, "apps/cli") : candidate;
  const sdkRoot = workspace ? "dsh-candidate/packages/sdk-client" : "dsh-candidate/node_modules/@deepseek-ai/dsh-sdk-client";
  await mkdir(join(cli, "lib"), { recursive: true });
  await writeFile(join(cli, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh", version }));
  await writeFile(join(cli, "lib/bin.js"), `console.log(${JSON.stringify(version)});`);
  if (workspace) {
    await writeFile(join(candidate, "package.json"), JSON.stringify({ packageManager: "pnpm@11.7.0" }));
    await writeFile(join(candidate, "pnpm-lock.yaml"), "");
    await mkdir(join(candidate, "packages/sdk-client"), { recursive: true });
    await writeFile(join(candidate, "packages/sdk-client/package.json"), '{"name":"@deepseek-ai/dsh-sdk-client"}');
  }
  const selected = new BundleHarnessSelection({ path: "candidate" }, root, "local");
  try {
    const { installation, dshSdkBase } = await selected.get({ name: "dsh", versionRange: version }, bundle, signal);
    expect(dshSdkBase).toBe(workspace ? `${sdkRoot}/package.json` : "dsh-candidate/package.json");
    if (!workspace) expect(installation.commands[0]?.args).toContain(`@deepseek-ai/dsh-sdk-client@${version}`);
    const runner = installation.files.find(file => file.target === "dsh-multimodal-runner.mjs")!;
    const probe = installation.probes.find(probe => probe.args.includes("--probe"))!;
    await writeFile(join(root, runner.target), await readFile(runner.source));
    const llmRoot = workspace ? `${sdkRoot}/node_modules/@deepseek-ai/dsh-llm` : "dsh-candidate/node_modules/@deepseek-ai/dsh-llm";
    for (const [path, name, exports, code] of [
      [sdkRoot, "@deepseek-ai/dsh-sdk-client", ".", "export class DeepSeekHarness {}"],
      [llmRoot, "@deepseek-ai/dsh-llm", "./assistant-stream", "export function lastAssistantStreamChunk() {}"],
    ] as const) {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(join(root, path, "package.json"), JSON.stringify({ name, exports: { [exports]: "./index.mjs" } }));
      await writeFile(join(root, path, "index.mjs"), code);
    }
    await expect(runRuntimeCommand(probe, root, signal)).resolves.toBeUndefined();
  } finally { await selected.dispose(); }
}, 30_000);

test("JiuwenSwarm refuses an unverified release and uses a Python prerelease checkout across inspection, staging and preparation", async () => {
  const root = await fixture();
  const checkout = join(root, "candidate");
  const bundle = join(process.cwd(), "tests/fixtures/agentbundle/jiuwenswarm");
  const cli = join(checkout, "jiuwenswarm/channels/process_cli");
  const bin = join(checkout, ".venv", process.platform === "win32" ? "Scripts" : "bin");
  for (const directory of [cli, bin, join(checkout, ".evaluator-jiuwen-wheels")]) await mkdir(directory, { recursive: true });
  await writeFile(join(checkout, "pyproject.toml"), '[project]\nname = "workswarm"\nversion = "0.2.5.beta1"\n');
  await writeFile(join(cli, "main.py"), "");
  for (const directory of ["jiuwenswarm/runtime/session", "jiuwenswarm/server/runtime/session", "sessions"]) {
    await mkdir(join(checkout, directory), { recursive: true });
    await writeFile(join(checkout, directory, "__init__.py"), "");
  }
  for (const name of process.platform === "win32" ? ["jiuwenswarm-process.exe", "python.exe"] : ["jiuwenswarm-process", "python"]) {
    const executable = join(bin, name);
    await writeFile(executable, "");
    await chmod(executable, 0o755);
  }
  for (const distribution of ["openjiuwen", "intelli_router"])
    await writeFile(join(checkout, `.evaluator-jiuwen-wheels/${distribution}-1.0.0-py3-none-any.whl`), "");
  vi.stubEnv("JIUWENSWARM_CHECKOUT", checkout);
  const harness = { name: "jiuwenswarm", versionRange: ">=0.2,<0.3" };
  for (const environment of ["local", "docker"]) {
    const source = { version: "0.2.5" };
    const rejected = new BundleHarnessSelection(source, root, environment);
    try {
      await expect(inspectBundleHarness(bundle, source, root, process.env, environment, signal)).resolves.toMatchObject({
        status: "unavailable", diagnostic: expect.stringContaining("no verified release"),
      });
      await expect(rejected.get(harness, bundle, signal)).rejects.toThrow("no verified release");
    } finally { await rejected.dispose(); }
  }
  for (const source of [{ path: "candidate" }, { source: "local" as const }]) {
    await expect(inspectBundleHarness(bundle, source, root, process.env, "local", signal)).resolves.toMatchObject({
      status: "recognized", version: "0.2.5b1",
    });
    const input = await bundleRuntimeInput(bundle, source, root, signal);
    expect(input?.files.map(file => file.target)).toEqual(expect.arrayContaining([
      "runtime/jiuwenswarm/channels/process_cli/main.py", "runtime/.evaluator-jiuwen-wheels/openjiuwen-1.0.0-py3-none-any.whl",
      "runtime/jiuwenswarm/runtime/session/__init__.py", "runtime/jiuwenswarm/server/runtime/session/__init__.py",
    ]));
    expect(input?.files.some(file => /\/(?:\.venv|sessions)\//u.test(file.target))).toBe(false);
    const selected = new BundleHarnessSelection(source, root, "local");
    try {
      const prepared = await selected.get(harness, bundle, signal);
      expect(prepared.version).toBe("0.2.5");
      expect(prepared.distributionVersion).toBe("0.2.5b1");
      expect(prepared.installation.probes.some(probe => probe.args.at(-1) === "0.2.5b1")).toBe(true);
      expect(prepared.installation.probes.at(-1)?.env?.PYTHONPATH).toBe("{root}/jiuwenswarm-candidate");
      expect(prepared.installation.files.map(file => file.target)).toContain("jiuwenswarm-candidate/jiuwenswarm/runtime/session/__init__.py");
    } finally { await selected.dispose(); }
  }
}, 30_000);

test("a changed Evaluator launcher preserves selected-runtime resume, while worker and legacy checks retain recipe validation", async () => {
  const root = await fixture();
  const launcher = join(root, "launcher.mjs");
  const runtimeInstallation = async (active: AbortSignal) => {
    const base = await codexRuntimeInstallation(active);
    const file = { source: launcher, target: "test-launcher.mjs" };
    return { ...base, files: [...base.files, file], launcherFiles: [...base.launcherFiles ?? [], file] };
  };
  const original = select(root, "local", { path: "candidate" }, runtimeInstallation);
  const updated = select(root, "local", { path: "candidate" }, runtimeInstallation);
  try {
    await writeFile(launcher, "export const launcher = 1;");
    const locked = await original.solver.provenance!(signal);
    const { runtimeSourceContent: _content, ...legacy } = locked;
    expect(() => assertResumeSolverProvenance(legacy, locked)).not.toThrow();
    await writeFile(launcher, "export const launcher = 2;");
    const actual = await updated.solver.provenance!(signal);
    expect(actual.runtimeContent).not.toBe(locked.runtimeContent);
    expect(locked.runtimeRecipeContent).toBeTruthy();
    expect(actual.runtimeRecipeContent).not.toBe(locked.runtimeRecipeContent);
    expect(actual.runtimeSourceContent).toBe(locked.runtimeSourceContent);
    expect(() => assertResumeSolverProvenance(locked, actual)).not.toThrow();
    expect(() => assertResumeSolverProvenance(legacy, actual)).toThrow("SOURCE_CHANGED");
    expect(() => assertSolverProvenance(locked, actual)).toThrow("SOURCE_CHANGED");
  } finally { await Promise.all([original.dispose(), updated.dispose()]); }
});

test("Pi managed SDK provenance uses its locked dependencies independently of the recipe", async () => {
  const root = await fixture();
  const sdk = "@earendil-works/pi-coding-agent";
  const manifest = join(root, "package.json");
  const lock = join(root, "package-lock.json");
  await writeFile(manifest, JSON.stringify({ dependencies: { [sdk]: "1.1.0" } }));
  const writeLock = (integrity: string, dependency: string, other: string) => writeFile(lock, JSON.stringify({
    packages: {
      [`node_modules/${sdk}`]: { integrity, dependencies: { "sdk-dependency": "^1.0.0" } },
      "node_modules/sdk-dependency": { version: dependency },
      "node_modules/evaluator-dependency": { integrity: other },
    },
  }));
  const get = async (id: string) => {
    const selected = new PiSdkSelection({ version: "1.1.0" }, root);
    try {
      return await selected.get({ id, files: [{ source: manifest, target: "package.json" }, { source: lock, target: "package-lock.json" }],
        commands: [], probes: [] }, signal);
    } finally { await selected.dispose(); }
  };
  await writeLock("sha512-sdk", "1.0.0", "sha512-other");
  const first = await get("evaluator-first");
  await writeLock("sha512-sdk", "1.0.0", "sha512-updated");
  const next = await get("evaluator-next");
  expect(next.identity).not.toBe(first.identity);
  expect(next.recipeIdentity).toBe(first.recipeIdentity);
  expect(next.sourceIdentity).toBe(first.sourceIdentity);
  await writeLock("sha512-sdk", "1.1.0", "sha512-updated");
  expect((await get("evaluator-next")).sourceIdentity).not.toBe(first.sourceIdentity);
  await writeLock("sha512-changed-sdk", "1.0.0", "sha512-updated");
  expect((await get("evaluator-next")).sourceIdentity).not.toBe(first.sourceIdentity);
});

test("a local candidate is snapshotted and a same-version byte change gets a new identity", async () => {
  const root = await fixture();
  const npm = join(root, "node_modules", "@openai");
  await mkdir(npm, { recursive: true });
  await rename(join(root, "candidate"), join(npm, "codex"));
  await writeFile(join(root, process.platform === "win32" ? "codex.cmd" : "codex"), "fixture npm shim");
  vi.stubEnv("PATH", [root, process.env.PATH].join(delimiter));
  const original = select(root, "local", { path: join(npm, "codex") });
  try {
    const locked = await original.solver.provenance!(signal);
    await appendFile(join(npm, "codex", "bin", "codex.js"), '\n// Candidate changed\n');
    const installation = await original.solver.runtimeInstallation!(signal);
    const prepared = await prepareLocalRuntime(installation, join(root, "cache"), signal);
    const entry = JSON.parse(await readFile(join(prepared.root, "selected-cli.json"), "utf8")).entry;
    expect(await readFile(join(prepared.root, entry), "utf8")).not.toContain("Candidate changed");
    const updated = select(root, "local", { path: join(npm, "codex") });
    try {
      const newIdentity = await updated.solver.provenance!(signal);
      expect(newIdentity.harnessVersion).toBe(locked.harnessVersion);
      expect(newIdentity.runtimeContent).not.toBe(locked.runtimeContent);
      expect(() => assertResumeSolverProvenance(locked, newIdentity)).toThrow("SOURCE_CHANGED");
    } finally { await updated.dispose(); }
  } finally { await original.dispose(); }
});

test("Ray snapshot moves the actual selected files, leaves credentials out and rejects a changed archive", async () => {
  const root = await fixture();
  await writeFile(join(root, "candidate", ".env"), "SECRET=do-not-stage");
  const selection = { name: "codex", config: { runtime: { path: "candidate" } } };
  const lookup = () => ({ solverRuntimeInput: (config: Record<string, unknown>, directory: string, active: AbortSignal) =>
    nativeRuntimeInput("codex", parseRuntimeSource(config.runtime), directory, active) });
  const payload = (await stageSolverRuntime(selection, "docker", root, lookup, signal))!;
  const second = (await stageSolverRuntime(selection, "docker", root, lookup, signal))!;
  try {
    expect(second.digest).toBe(payload.digest);
    const reference = solverRuntimeReference({ ...selection, config: { runtime: { path: `.solver-runtime/${payload.digest}/${payload.entry}` } } });
    expect(reference).toEqual({ digest: payload.digest, entry: "runtime" });
    const bytes = await readFile(payload.file);
    const upload = new AbortController();
    async function* interruptedUpload() {
      yield bytes.subarray(0, 10);
      upload.abort();
      yield bytes.subarray(10);
    }
    const inbox = join(root, "inbox");
    await expect(receiveRuntimeArchive(inbox, payload.digest, interruptedUpload(), upload.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await readdir(inbox)).toEqual([]);
    const archive = await receiveRuntimeArchive(inbox, payload.digest, (async function* () { yield bytes; })(), signal);
    expect(archive).toBe(runtimeArchivePath(inbox, payload.digest));
    const node = join(root, "node-cache");
    const prepare = () => copyRuntimeArchive(archive, node, payload.digest, signal);
    const [first, concurrent] = await Promise.all([prepare(), prepare()]);
    expect(first).toBe(concurrent);
    expect(await readFile(join(first, "runtime/bin/codex.js"), "utf8")).toContain("modified runtime");
    await expect(readFile(join(first, "runtime/.env"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const run = join(root, "run");
    await retainRunSolverRuntime(run, payload, signal);
    await appendFile(join(root, "candidate/bin/codex.js"), "\n// changed after the run");
    const saved = await readRunSolverRuntime(run, signal);
    expect(saved?.digest).toBe(payload.digest);
    expect(await readFile(join(saved!.path, "bin/codex.js"), "utf8")).not.toContain("changed after the run");
    await expect(prepareRaySolverRuntime(selection, "docker", root, lookup, signal, run)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    await appendFile(archive, "changed");
    await expect(copyRuntimeArchive(archive, join(root, "new-node"), payload.digest, signal)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
  } finally { await Promise.all([second.dispose(), payload.dispose()]); }
});

test.skipIf(spawnSync("openssl", ["version"], { windowsHide: true }).status !== 0)(
  "Ray worker receives its selected runtime over the authenticated collector", async () => {
    const root = await fixture();
    const security = join(root, "security");
    await mkdir(security);
    await createGatewayCertificate(security);
    const token = randomUUID() + randomUUID();
    const ca = await readFile(join(security, "cert.pem"));
    const selection = { name: "codex", config: { runtime: { path: "candidate" } } };
    const payload = (await stageSolverRuntime(selection, "docker", root, () => ({ solverRuntimeInput: (config, directory, active) =>
      nativeRuntimeInput("codex", parseRuntimeSource(config.runtime), directory, active) }), signal))!;
    const server = await startTransferReceiver({ cert: ca, key: await readFile(join(security, "key.pem")), token, solverRuntime: payload });
    try {
      const rejected = new TransferClient({ endpoint: server.url, token: token + "wrong", ca });
      await expect(rejected.solverRuntime(join(root, "denied-cache"), payload.digest, signal)).rejects.toMatchObject({ status: 401 });
      const client = new TransferClient({ endpoint: server.url, token, ca });
      const node = await client.solverRuntime(join(root, "worker-cache"), payload.digest, signal);
      expect(await readFile(join(node, "runtime/bin/codex.js"), "utf8")).toContain("modified runtime");
    } finally { await server.close(); await payload.dispose(); }
  },
);

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1")("Docker executes the selected package as the image user", async () => {
  const root = await fixture();
  const active = AbortSignal.timeout(180_000);
  const configuredVersion = process.env.EVALUATOR_TEST_SOLVER_RELEASE;
  const selected = select(root, "docker", configuredVersion ? { version: configuredVersion } : { path: "candidate" });
  const images: string[] = [];
  const command: DockerCommand = (args, options) => {
    if (args[0] === "build") images.push(args[args.indexOf("--tag") + 1]!);
    return runDockerCommand("docker", args, options);
  };
  try {
    const installation = await selected.solver.runtimeInstallation!(active);
    if (configuredVersion) {
      const again = select(root, "docker", { version: configuredVersion });
      try { expect(await again.solver.provenance!(active)).toEqual(await selected.solver.provenance!(active)); }
      finally { await again.dispose(); }
    }
    const docker = new DockerRuntime(command);
    const prepared = await docker.prepare(PINNED_NODE_IMAGE, [], active, undefined, undefined, installation);
    const launch = [
      'import { selectedCli } from "./runtimes/shared/assets/selected-cli.mjs";',
      'import { execFileSync } from "node:child_process";',
      'const { executable, prefix } = selectedCli(process.cwd(), "/opt/evaluator-agent/node_modules/@openai/codex/bin/codex.js");',
      'if (process.getuid() !== 1000) throw Error("unexpected task user");',
      `process.stdout.write(execFileSync(executable, [...prefix${configuredVersion ? ', "--version"' : ""}]));`,
    ].join("\n");
    const result = await command(["run", "--rm", "--network", "none", "--user", "1000:1000", "--workdir", "/opt/evaluator-agent",
      "--entrypoint", "/usr/local/bin/node", prepared.image, "--input-type=module", "-e", launch], { signal: active });
    expect(result.stdout.trim()).toBe(configuredVersion ? `codex-cli ${configuredVersion}` : "modified runtime");
  } finally { await selected.dispose(); }
}, 210_000);

test.skipIf(process.env.EVALUATOR_TEST_DOCKER !== "1")("Docker builds the current contents of a Qwen workspace and reuses its image", async () => {
  const root = await fixture();
  const active = AbortSignal.timeout(180_000);
  const workspace = join(root, "qwen");
  await mkdir(join(workspace, "packages/cli"), { recursive: true });
  await writeFile(join(workspace, "package.json"), JSON.stringify({
    name: "@qwen-code/qwen-code", version: "1.0.0",
    scripts: { build: 'node -e "require(\'node:fs\').mkdirSync(\'dist\', {recursive:true})"',
      bundle: 'node -e "require(\'node:fs\').copyFileSync(\'candidate.cjs\', \'dist/cli.js\')"' },
  }));
  await writeFile(join(workspace, "package-lock.json"), JSON.stringify({
    name: "@qwen-code/qwen-code", version: "1.0.0", lockfileVersion: 3,
    packages: { "": { name: "@qwen-code/qwen-code", version: "1.0.0" } },
  }));
  await writeFile(join(workspace, "packages/cli/package.json"), JSON.stringify({ name: "@qwen-code/qwen-code", version: "1.0.0" }));
  await writeFile(join(workspace, "candidate.cjs"), [
    'if (process.argv.includes("--version")) console.log("1.0.0");',
    'else if (process.argv.includes("--help")) console.log("--acp");',
    'else if (process.argv.includes("--acp")) process.stdin.once("data", () => console.log(JSON.stringify({id:1,result:{protocolVersion:1,agentCapabilities:{}}})));',
    'else console.log("an uncommitted candidate");',
  ].join("\n"));
  await mkdir(join(workspace, "dist"));
  await writeFile(join(workspace, "dist/cli.js"), "throw Error('stale build');");
  const solver = createNativeRuntimeProvider("qwencode", { path: "qwen" }, {
    environmentName: "docker", configDirectory: root, services: {}, resolvePath: path => join(root, path),
  }, {});
  const dispose = solver.dispose;
  const command: DockerCommand = (args, options) => runDockerCommand("docker", args, options);
  try {
    const { dockerPackages, ...installation } = await solver.runtimeInstallation!(active);
    expect(dockerPackages).toContain("git");
    // This minimal workspace has no Git-backed dependencies or scripts.
    const docker = new DockerRuntime(command);
    const image = await docker.prepare(PINNED_NODE_IMAGE, [], active, undefined, undefined, installation);
    const reused = await docker.prepare(PINNED_NODE_IMAGE, [], active, undefined, undefined, installation);
    expect(reused.digest).toBe(image.digest);
    const output = await command(["run", "--rm", "--network", "none", "--entrypoint", "/usr/local/bin/node",
      image.image, "/opt/evaluator-agent/source/dist/cli.js"], { signal: active });
    expect(output.stdout.trim()).toBe("an uncommitted candidate");
  } finally { await dispose(); }
}, 210_000);

test("Git checkout keeps session code, new files and working-tree bytes", async () => {
  const root = await fixture();
  const git = (...args: string[]) => expect(spawnSync("git", args, { cwd: root }).status).toBe(0);
  git("init", "-q");
  const paths = ["package.json", "bun.lock", "packages/opencode/script/build.ts", "packages/opencode/src/index.ts",
    "packages/opencode/src/session/schema.ts"];
  for (const path of paths) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), path.endsWith("json") ? '{"packageManager":"bun@1.3.0"}' : "original");
  }
  await writeFile(join(root, ".gitignore"), "ignored.ts\n");
  git("add", ".");
  const snapshot = async () => {
    const input = (await nativeRuntimeInput("opencode", { path: root }, root, signal))!;
    try { return input.files.map(f => f.target); }
    finally { await input.dispose?.(); }
  };
  await writeFile(join(root, "ignored.ts"), "ignored");
  await writeFile(join(root, "new.ts"), "new");
  await rm(join(root, "candidate/bin/codex.js"));
  expect(await snapshot()).toContain("runtime/packages/opencode/src/session/schema.ts");
  expect(await snapshot()).toContain("runtime/new.ts");
  expect(await snapshot()).not.toContain("runtime/ignored.ts");
  expect(await snapshot()).not.toContain("runtime/candidate/bin/codex.js");
  await writeFile(join(root, ".env"), "private");
  git("add", ".env");
  await expect(snapshot()).rejects.toThrow(/sensitive/i);
});

test("explicit pinned version includes the actual dependency lock", async () => {
  const root = await fixture();
  const lock = join(root, "lock.json");
  const get = async (integrity: string) => {
    await writeFile(lock, JSON.stringify({ packages: { "node_modules/@openai/codex": { version: "0.167.0", integrity } } }));
    const selected = select(root, "local", { version: "0.167.0" }, async active => {
      const base = await codexRuntimeInstallation(active);
      return { ...base, files: base.files.map(file => file.target === "package-lock.json" ? { ...file, source: lock } : file) };
    });
    try { return await selected.solver.provenance!(signal); }
    finally { await selected.dispose(); }
  };
  const a = await get("first"), b = await get("second");
  expect(a.runtimeDependencyContent).toBeTruthy();
  expect(() => assertResumeSolverProvenance(a, b)).toThrow("SOURCE_CHANGED");
});

test("unlocked package dependencies are frozen before installation", async () => {
  const root = await fixture();
  const dir = join(root, "candidate");
  const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  manifest.dependencies = { example: "file:./vendor/example" };
  await mkdir(join(dir, "vendor/example"), { recursive: true });
  await writeFile(join(dir, "vendor/example/package.json"), '{"name":"example","version":"1.0.0"}');
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
  const selected = select(root, "local", { path: "candidate" });
  try {
    const installation = await selected.solver.runtimeInstallation!(signal);
    expect(installation.files.some(f => f.target === "candidate/package-lock.json")).toBe(true);
    expect((await selected.solver.provenance!(signal)).runtimeDependencyContent).toBeTruthy();
    await prepareLocalRuntime(installation, join(root, "cache"), signal);
  } finally { await selected.dispose(); }
}, 30000);

test("custom builds run only during installation, from the frozen working tree and with the declared arguments", async () => {
  const root = await fixture();
  const project = join(root, "unusual");
  await mkdir(join(project, "tools"), { recursive: true });
  await writeFile(join(project, "tools/build.cjs"), 'require("node:fs").copyFileSync("../implementation.cjs", "../cli.cjs")');
  await writeFile(join(project, "implementation.cjs"), await readFile(join(root, "candidate/bin/codex.js")));
  const request = { path: "unusual", build: [{ executable: "node", args: ["build.cjs"], cwd: "tools" }],
    entry: { executable: "node", args: ["cli.cjs", "prefix"] } };
  for (const invalid of [{ ...request, path: undefined }, { ...request, version: "0.167.0" },
    { ...request, entry: { executable: "node", args: ["../file"] } },
    { ...request, build: [{ executable: "node", cwd: "../escape" }] }])
    expect(() => parseRuntimeSource(invalid, true)).toThrow();
  expect(() => parseRuntimeSource(request)).toThrow();
  const selected = select(root, "local", parseRuntimeSource(request, true)!);
  try {
    const [installation, info] = await Promise.all([selected.solver.runtimeInstallation!(signal), selected.solver.provenance!(signal)]);
    expect(info.runtimeReproducibility).toBe("limited");
    expect(() => assertResumeSolverProvenance(info, info)).toThrow("SOURCE_CHANGED");
    await expect(readFile(join(project, "cli.cjs"))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(project, "implementation.cjs"), "throw Error('changed')");
    const prepared = await prepareLocalRuntime(installation, join(root, "cache"), signal);
    expect(JSON.parse(await readFile(join(prepared.root, "selected-cli.json"), "utf8"))).toMatchObject({
      entry: "source/cli.cjs", args: ["prefix"], sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    await expect(readFile(join(project, "cli.cjs"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await selected.dispose(); }
}, 30_000);

test("local uses installed modules in place and records a dependency-only edit", async () => {
  const root = await fixture();
  const installed = join(root, "node_modules/@openai/codex");
  const dep = join(installed, "node_modules/local-dep");
  await mkdir(join(root, "node_modules/@openai"), { recursive: true });
  await rename(join(root, "candidate"), installed);
  await mkdir(dep, { recursive: true });
  // Some published packages (e.g. formdata-polyfill) use a repository username.
  // A host-only identity must still cover the dependency without staging that URL.
  await writeFile(join(dep, "package.json"), JSON.stringify({
    name: "local-dep", version: "1.0.0", repository: "git+https://author@github.com/example/local-dep.git",
  }));
  await writeFile(join(dep, "index.js"), 'module.exports = 1');
  const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
  await writeFile(join(installed, "package.json"), JSON.stringify({ ...manifest, dependencies: { "local-dep": "1.0.0" } }));
  await appendFile(join(installed, "bin/codex.js"), '\nif (require("local-dep") !== 1) process.exit(1);');
  await writeFile(join(root, process.platform === "win32" ? "codex.cmd" : "codex"), "fixture shim");
  vi.stubEnv("PATH", [root, process.env.PATH].join(delimiter));
  const first = select(root, "local", { source: "local" });
  const second = select(root, "local", { source: "local" });
  try {
    await expect(runtimeSourceFiles(dep, "published", signal, "package")).rejects.toThrow(/credential-bearing/);
    const installation = await first.solver.runtimeInstallation!(signal);
    expect(installation.commands.map(command => command.executable)).not.toContain("npm");
    const prepared = await prepareLocalRuntime(installation, join(root, "cache"), signal);
    expect(JSON.parse(await readFile(join(prepared.root, "selected-cli.json"), "utf8")).entry).toBe(await realpath(join(installed, "bin/codex.js")));
    const info = await first.solver.provenance!(signal);
    await writeFile(join(dep, "index.js"), 'module.exports = 2');
    const changed = await second.solver.provenance!(signal);
    expect(info.runtimeSourceContent).toBe(changed.runtimeSourceContent);
    expect(info.runtimeDependencyContent).not.toBe(changed.runtimeDependencyContent);
    await expect(nativeRuntimeInput("codex", { source: "local" }, root, signal)).rejects.toThrow("external dependencies");
  } finally { await Promise.all([first.dispose(), second.dispose()]); }
}, 30_000);

test("retained release locks are sufficient for a fresh worker and for offline resume", async () => {
  const root = await fixture();
  const request = { version: "0.167.0" };
  const solver = { name: "codex", config: { runtime: request } };
  const lookup = () => ({ solverRuntimeInput: () => nativeRuntimeInput("codex", request, root, signal) });
  const prepared = (await prepareRaySolverRuntime(solver, "docker", root, lookup, signal))!;
  const run = join(root, "run");
  try {
    const binding = prepared.binding;
    await retainRunSolverRuntime(run, { ...binding, dispose: prepared.dispose }, signal);
    const resumed = (await prepareRaySolverRuntime(solver, "docker", root, () => {
      throw Error("Resume tried to rediscover a frozen release");
    }, signal, run))!;
    const worker = createNativeRuntimeProvider("codex", request, {
      environmentName: "docker", configDirectory: root, services: {}, resolvePath: path => join(root, path),
      solverRuntimeBinding: resumed.binding,
    }, {});
    const original = select(root, "docker", request);
    try {
      expect(await worker.provenance(signal)).toEqual(await original.solver.provenance!(signal));
      expect((await worker.runtimeInstallation(signal)).files.some(file => file.source === join(resumed.binding.path, "package-lock.json"))).toBe(true);
    } finally { await Promise.all([worker.dispose(), original.dispose(), resumed.dispose()]); }
  } finally { await prepared.dispose(); }
});

test.each([undefined, { version: "latest" }])("locks the default release once and resumes offline (%j)", async request => {
  const root = await fixture();
  const network = new NetworkRuntime();
  const fetch = vi.spyOn(network, "fetch").mockResolvedValueOnce(Response.json({ name: "@openai/codex", version: "0.167.0" }))
    .mockResolvedValue(new Response(null, { status: 503 }));
  const solver = { name: "codex", config: request ? { runtime: request } : {} };
  const lookup = () => ({ solverRuntimeInput: () => nativeRuntimeInput("codex", parseRuntimeSource(request), root, signal, network) });
  const prepared = await prepareRaySolverRuntime(solver, "docker", root, lookup, signal);
  try {
    if (!prepared) throw Error("Expected a retained default release");
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toMatch(/@openai%2fcodex\/latest$/u);
    const run = join(root, "run");
    await retainRunSolverRuntime(run, { ...prepared.binding, dispose: prepared.dispose }, signal);
    const resumed = await prepareRaySolverRuntime(solver, "docker", root, lookup, signal, run);
    if (!resumed) throw Error("Missing archived runtime");
    const selected = await frozenSource(request, resumed.binding.path, "codex");
    expect(selected).toEqual({ version: "0.167.0", requested: "latest" });
    expect(await readFile(join(resumed.binding.path, "package-lock.json"), "utf8")).toContain("@openai/codex");
    expect(fetch).toHaveBeenCalledOnce();
    await resumed.dispose();
    await expect(prepareRaySolverRuntime(solver, "docker", root, lookup, signal)).rejects.toThrow("HTTP 503");
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { await prepared?.dispose(); await network.dispose(); }
});

test("latest follows the registry tag on each new resolution and rejects invalid metadata", async () => {
  const network = new NetworkRuntime();
  const name = "@openai/codex";
  vi.spyOn(network, "fetch")
    .mockResolvedValueOnce(Response.json({ name, version: "0.170.0" }))
    .mockResolvedValueOnce(Response.json({ name, version: "0.171.0" }))
    .mockResolvedValueOnce(Response.json({ name: "different-package", version: "0.171.0" }));
  try {
    await expect(latestNpm(name, signal, network)).resolves.toBe("0.170.0");
    await expect(latestNpm(name, signal, network)).resolves.toBe("0.171.0");
    await expect(latestNpm(name, signal, network)).rejects.toThrow("invalid npm");
    expect(() => parseRuntimeSource({ version: "^0.170" })).toThrow();
    expect(await inspectPiSdk(undefined, ".", {})).toMatchObject({ source: "default", version: "latest" });
  } finally { await network.dispose(); }
});

test("the public SDK resolves an omitted runtime and records the actual version", async () => {
  const root = await fixture();
  const yaml = join(root, "experiment.yaml");
  await writeFile(yaml, stringify({
    services: { default: { model: "fixture", base_url: "https://model.invalid/v1", api: "openai-responses", api_key: "${KEY}" } },
    benchmark: { name: "gsm8k", solver: "codex" },
  }));
  const fetch = vi.spyOn(NetworkRuntime.prototype, "fetch").mockImplementation(async () =>
    Response.json({ name: "@openai/codex", version: "0.167.0" }));
  try {
    const config = await loadExperiment(yaml, {}, { KEY: "fixture-secret" });
    const components = await bootstrap(config, root);
    try {
      expect(components.runtimeReference?.digest).toBeTruthy();
      const solver = components.solver;
      const [info] = await Promise.all([solver.provenance?.(signal), solver.runtimeInstallation?.(signal)]);
      expect(info).toMatchObject({ harnessVersion: "0.167.0", runtimeSelection: "latest" });
      expect(fetch).toHaveBeenCalledOnce();
    } finally { await components.dispose(); }
  } finally { fetch.mockRestore(); }
});

test("ZCode records the CLI version from the release commit instead of the desktop tag", async () => {
  const network = new NetworkRuntime();
  const commit = "1".repeat(40);
  const lookup = vi.spyOn(network, "fetch")
    .mockResolvedValueOnce(Response.json({ tag_name: "v4.0.0" }))
    .mockResolvedValueOnce(Response.json({ sha: commit }))
    .mockResolvedValueOnce(Response.json({ name: "zcode-cli", version: "0.18.0" }))
    .mockResolvedValueOnce(new Response("source bytes"));
  try {
    const input = await nativeRuntimeInput("zcode", undefined, ".", signal, network);
    try {
      const lock = input?.files.find(file => file.target === "runtime/source-lock.json");
      if (!lock) throw Error("Missing ZCode lock");
      expect(lookup.mock.calls[2]?.[0]).toContain(commit + "/apps/zcode-cli/package.json");
      expect(JSON.parse(await readFile(lock.source, "utf8"))).toMatchObject({
        commit, cliVersion: "0.18.0", sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
    } finally { await input?.dispose?.(); }
  } finally { await network.dispose(); }
});

test("TRAE rejects a stable release missing checksummed sidecars", async () => {
  const network = new NetworkRuntime();
  vi.spyOn(network, "fetch").mockResolvedValueOnce(Response.json({
    channel: "public", release_channel: "stable", version: "0.221.0", artifacts: [],
  }));
  try {
    await expect(nativeRuntimeInput("trae", undefined, ".", signal, network)).rejects.toThrow("release artifact");
  } finally { await network.dispose(); }
});

test("the latest DSH release cannot bypass the bundle version constraint", async () => {
  const bundle = join(process.cwd(), "tests/fixtures/agentbundle/dsh-deepswe");
  const network = new NetworkRuntime();
  vi.spyOn(network, "fetch").mockResolvedValueOnce(Response.json({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.5" }));
  try {
    expect(await inspectBundleHarness(bundle, undefined, ".", {}, "docker", signal)).toMatchObject({ version: "latest" });
    await expect(bundleRuntimeInput(bundle, undefined, ".", signal, network, "docker")).rejects.toThrow(/0\.2\.2-rc\.1/u);
  } finally { await network.dispose(); }
});

test("a missing latest archive cannot trigger fresh resolution on resume", async () => {
  const root = await fixture();
  await writeFile(join(root, "manifest.json"), JSON.stringify({ solverRuntime: { entry: "runtime", digest: "a".repeat(64) } }));
  for (const config of [{}, { runtime: { version: "latest" } }]) {
    await expect(prepareRaySolverRuntime({ name: "codex", config }, "docker", root, () => {
      throw Error("Unexpected registry query");
    }, signal, root)).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
  }
});
