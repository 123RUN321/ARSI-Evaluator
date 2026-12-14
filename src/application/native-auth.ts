import { storeClaudeToken } from "../runtimes/shared/claude-token.js";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { EffectiveConfig, ModelConfig } from "../core/contracts/config.js";
import type { NativeSolverBinding } from "../core/contracts/plugin.js";
import { EvaluatorError } from "../core/errors/evaluator-error.js";
import { prepareLocalRuntime, runtimeCacheRoot } from "../infrastructure/runtime-installation/install.js";
import { CLAUDE_CODE_ENTRY, CLAUDE_CODE_VERSION, claudeCodeRuntimeInstallation } from "../runtimes/claudecode/runtime.js";
import { CODEX_ENTRY, CODEX_VERSION, codexRuntimeInstallation } from "../runtimes/codex/runtime.js";
import { nativeCodeInstallation, nativeCodeVersions } from "../runtimes/shared/native-code-runtime.js";
import { ZCODE_ENTRY, readZCodeSourceLock, zcodeRuntimeInstallation } from "../runtimes/zcode/runtime.js";
import {
  acquireCredentials, harnesses, homeFor, locate, lockCredentials, privateDirectory, regularFile,
  type Harness, type Source,
} from "../runtimes/shared/native-credentials.js";

const exec = promisify(execFile);
const commands = { codex: "codex", claudecode: "claude", kimicode: "kimi", zcode: "zcode" };

function harness(value: string): Harness {
  const name = harnesses.find(entry => entry === value);
  if (!name) throw new TypeError("Expected one of " + harnesses.join(", "));
  return name;
}

function localEndpoint(endpoint: string) {
  return /^unix:\/\/\/[^/]/iu.test(endpoint) || /^npipe:\/{4}\.\/pipe\/(?:docker_engine|dockerDesktopLinuxEngine)$/iu.test(endpoint);
}

async function localDocker(signal: AbortSignal) {
  const endpoint = process.env.DOCKER_HOST;
  if (endpoint && !localEndpoint(endpoint)) throw new Error("Remote Docker cannot receive native credentials");
  const { stdout } = await exec("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { signal, windowsHide: true });
  if (!localEndpoint(stdout.trim())) throw new Error("Native credentials require a local Docker context");
}

async function findLogin(name: Harness, source: Source | undefined, docker: boolean) {
  if (source) return locate(name, source, docker);
  return await locate(name, "system", docker) ?? await locate(name, "managed", docker);
}

export async function resolveNativeSolver(experiment: EffectiveConfig, model: ModelConfig,
  allowDocker: boolean, signal: AbortSignal): Promise<NativeSolverBinding> {
  const name = harness(experiment.solver.name);
  const docker = experiment.environment.name === "docker";
  if (!model.nativeAuth || experiment.scheduler.name !== "local" || (!docker && experiment.environment.name !== "local"))
    throw new Error("Native authentication requires local execution");
  if (docker) {
    if (!allowDocker) throw new TypeError("Only trusted tasks may receive subscription credentials. Pass --allow-native-auth-in-docker on the host.");
    const executable = experiment.environment.config.dockerExecutable;
    if (executable && executable !== "docker") throw new Error("Custom Docker commands are not permitted for native authentication");
    await localDocker(signal);
  }
  const location = await findLogin(name, model.nativeAuth.source, docker);
  if (!location) throw new EvaluatorError("MODEL_AUTH_FAILED", "No compatible " + name +
    " login. Run arsi-evaluator login " + name + " --source managed" + (docker ? " --environment docker" : ""));
  return { model, native: { source: location.source, async acquire(active) {
    if (docker) await localDocker(active);
    return acquireCredentials(name, location, active);
  } } };
}

async function recipe(name: Harness, signal: AbortSignal) {
  switch (name) {
    case "codex": return { installation: await codexRuntimeInstallation(signal), entry: CODEX_ENTRY, version: CODEX_VERSION };
    case "claudecode": return { installation: await claudeCodeRuntimeInstallation(signal), entry: CLAUDE_CODE_ENTRY, version: CLAUDE_CODE_VERSION };
    case "kimicode": return { installation: await nativeCodeInstallation("kimicode", signal),
      entry: "node_modules/@moonshot-ai/kimi-code/dist/main.mjs", version: nativeCodeVersions.kimicode };
    case "zcode": return { installation: await zcodeRuntimeInstallation(signal), entry: ZCODE_ENTRY, version: (await readZCodeSourceLock(signal)).cliVersion };
  }
}

export async function nativeAuthStatus(selected?: string, signal: AbortSignal = new AbortController().signal) {
  return Promise.all((selected ? [harness(selected)] : harnesses).map(async name => {
    const [local, docker, pinned] = await Promise.all([findLogin(name, undefined, false), findLogin(name, undefined, true), recipe(name, signal)]);
    const installed = await exec(commands[name], ["--version"], { signal, windowsHide: true, timeout: 5000 })
      .then(result => result.stdout.match(/\d+\.\d+\.\d+/u)?.[0] ?? "unknown", () => null);
    const source = local?.source ?? docker?.source ?? null;
    let status = source ? "credentials-present" : "login-required";
    if (installed && name === "codex" && (!source || source === "system")) {
      const chat = await exec("codex", ["login", "status"], { signal, windowsHide: true, timeout: 5000 })
        .then(result => /logged in using chatgpt/iu.test(result.stdout + result.stderr), () => false);
      status = chat ? "authenticated" : "login-required";
    }
    return { harness: name, installed, runtimeVersion: pinned.version, source, status,
      local: local?.source ?? null, docker: docker?.source ?? null, plan: null, quota: null, modelAccess: null };
  }));
}

export function loginParameters(name: Harness, home: string) {
  switch (name) {
    case "codex": return { env: { CODEX_HOME: home }, args: ["login", "-c", 'cli_auth_credentials_store="file"'] };
    case "claudecode": return { env: { CLAUDE_CONFIG_DIR: home }, args: ["setup-token"] };
    case "kimicode": return { env: { KIMI_CODE_HOME: home }, args: ["login"] };
    case "zcode": return { env: { ZCODE_DATA_BASE_DIR: home, ZCODE_CREDENTIAL_SECRET_FILE: join(home, ".zcode/v2/credential-secret") },
      args: ["login", "bigmodel"] };
  }
}

async function login(name: Harness, docker: boolean, signal: AbortSignal) {
  const home = homeFor(name, "managed");
  await privateDirectory(home);
  if (name === "claudecode" && process.platform === "win32" && process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    await storeClaudeToken(home, process.env.CLAUDE_CODE_OAUTH_TOKEN, signal);
    return;
  }
  const { env, args } = loginParameters(name, home);
  if (name === "zcode") {
    process.stderr.write("BigModel login may create a Coding Plan project key in your account.\n");
    const dir = join(home, ".zcode/v2");
    await privateDirectory(dir);
    const secret = join(dir, "credential-secret");
    if (!await regularFile(secret)) {
      if (await regularFile(join(dir, "credentials.json"))) throw new Error("Restore the original ZCode managed secret before logging in");
      await writeFile(secret, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    }
    if (docker) {
      await localDocker(signal);
      return (await import("./zcode-docker-login.js")).zcodeDockerLogin(home, signal);
    }
  }
  const { installation, entry } = await recipe(name, signal);
  const runtime = await prepareLocalRuntime(installation, runtimeCacheRoot(), signal);
  const cli = join(runtime.root, entry);
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:OPENAI_|CODEX_|ANTHROPIC_|CLAUDE_|KIMI_|ZCODE_|AZURE_OPENAI_)/iu.test(key)));
  const executable = name === "claudecode" ? cli : process.execPath;
  const argv = name === "claudecode" ? args : [cli, ...args];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, argv, { env: { ...inherited, ...env }, cwd: home, windowsHide: true, signal, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(name + " official login did not complete")));
  });
}

export async function nativeAuthCommand(command: {
  action: "status" | "login" | "logout"; harness?: string; environment?: string; source?: string; json?: boolean;
}, signal: AbortSignal): Promise<string> {
  if (command.action === "status") {
    const rows = await nativeAuthStatus(command.harness, signal);
    if (command.json) return JSON.stringify(rows, null, 2);
    return ["Harness\tSystem CLI\tLogin CLI\tStatus\tLocal source\tDocker source\tPlan / Access / Quota", ...rows.map(row => [
      row.harness, row.installed ?? "not found", row.runtimeVersion, row.status, row.local ?? "-", row.docker ?? "-", "unknown / unknown / unknown",
    ].join("\t"))].join("\n");
  }
  const name = harness(command.harness ?? "");
  const release = await lockCredentials(name, signal);
  try {
    if (command.action === "logout") {
      if (homeFor(name, "managed") === homeFor(name, "system")) throw new Error("The managed directory is configured as the system CLI home. Refusing to delete it.");
      await rm(homeFor(name, "managed"), { recursive: true, force: true });
      return name + " managed credentials removed. System credentials were left unchanged.";
    }
    const docker = command.environment === "docker";
    if (command.source !== "managed") {
      if (await locate(name, "system", docker)) return name + " system credentials found";
      if (command.source === "system") throw new Error("No portable system login available. Use --source managed");
      if (await locate(name, "managed", docker)) return name + " managed credentials found";
    }
    await login(name, docker, signal);
    if (name === "claudecode" && !await locate(name, "managed", docker))
      return "Set CLAUDE_CODE_OAUTH_TOKEN in the host environment from setup-token. On Windows, repeat login claudecode --source managed to save it with user DPAPI.";
    if (!await locate(name, "managed", docker)) throw new Error("Official CLI did not create portable credentials");
    return name + " managed login complete";
  } finally { await release(); }
}
