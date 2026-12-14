import { claudeTokenFile, loadClaudeToken } from "./claude-token.js";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { NativeAuthLease } from "../../core/contracts/plugin.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { acquireRuntimeLock } from "../../infrastructure/runtime-installation/lock.js";

export const harnesses = ["codex", "claudecode", "kimicode", "zcode"] as const;
export type Harness = typeof harnesses[number];
export type Source = "system" | "managed";
const exec = promisify(execFile);

export function managedRoot() {
  return join(homedir(), ".arsi-evaluator", "auth");
}

export function homeFor(name: Harness, source: Source): string {
  if (source === "managed") return join(managedRoot(), name);
  switch (name) {
    case "codex": return process.env.CODEX_HOME || join(homedir(), ".codex");
    case "claudecode": return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    case "kimicode": return process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code");
    case "zcode": return process.env.ZCODE_DATA_BASE_DIR || homedir();
  }
}

export async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new Error("Invalid native authentication directory");
  if (process.platform === "win32") {
    await exec("icacls.exe", [path, "/inheritance:r", "/grant:r", userInfo().username + ":(OI)(CI)F"], { windowsHide: true });
  } else await chmod(path, 0o700);
}

export async function lockCredentials(name: Harness, signal: AbortSignal) {
  await privateDirectory(managedRoot());
  return acquireRuntimeLock(join(managedRoot(), name + ".lock"), signal);
}

export async function regularFile(file: string): Promise<boolean> {
  try {
    const stat = await lstat(file);
    return stat.isFile() && stat.size > 0 && stat.size < 1024 * 1024;
  } catch { return false; }
}

export type Location = { source: Source; home: string; token?: "environment" | "dpapi"; files: Record<string, string> };

export async function locate(name: Harness, source: Source, docker: boolean): Promise<Location | undefined> {
  const home = homeFor(name, source);
  const files: Record<string, string> = {};
  switch (name) {
    case "codex":
      files["auth.json"] = join(home, "auth.json");
      break;
    case "claudecode": {
      const token = source === "system" ? process.env.CLAUDE_CODE_OAUTH_TOKEN : undefined;
      if (token && !/[\s\0]/u.test(token)) return { source, home, files, token: "environment" };
      if (source === "managed" && process.platform === "win32" && await regularFile(claudeTokenFile(home)))
        return { source, home, files, token: "dpapi" };
      if (docker) return undefined;
      files[".claude/.credentials.json"] = join(home, ".credentials.json");
      break;
    }
    case "kimicode":
      files["kimi/credentials/kimi-code.json"] = join(home, "credentials", "kimi-code.json");
      if (await regularFile(join(home, "device_id"))) files["kimi/device_id"] = join(home, "device_id");
      break;
    case "zcode": {
      const dir = join(home, ".zcode", "v2");
      files[".zcode/v2/credentials.json"] = join(dir, "credentials.json");
      files[".zcode/v2/credential-secret"] = (source === "system" && process.env.ZCODE_CREDENTIAL_SECRET_FILE) || join(dir, "credential-secret");
      break;
    }
  }
  for (const path of Object.values(files)) if (!await regularFile(path)) return undefined;
  // Presence alone would incorrectly accept an API-key login or a different ZCode region.
  const recordFile = Object.entries(files).find(([target]) => target.endsWith(".json"))?.[1];
  if (!recordFile) return undefined;
  try { subscriptionFile(name, await readFile(recordFile, "utf8"), []); }
  catch { return undefined; }
  return { home: resolve(home), files, source };
}

function protectFields(value: unknown, secrets: string[]) {
  if (typeof value === "string" && value.length >= 8) secrets.push(value);
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) protectFields(item, secrets);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid login record");
  return Object.fromEntries(Object.entries(value));
}

// Only accept subscription records. A CLI cache can also represent a paid API login.
function subscriptionFile(name: Harness, text: string, secrets: string[]): string {
  const data = record(JSON.parse(text));
  let result: Record<string, unknown>;
  switch (name) {
    case "codex": {
      const tokens = record(data.tokens);
      if (data.OPENAI_API_KEY || (data.auth_mode && data.auth_mode !== "chatgpt") || !tokens.access_token)
        throw new Error("ChatGPT login required");
      result = { auth_mode: "chatgpt", tokens: {
        access_token: tokens.access_token, id_token: tokens.id_token, refresh_token: tokens.refresh_token, account_id: tokens.account_id,
      }, ...(data.last_refresh ? { last_refresh: data.last_refresh } : {}) };
      break;
    }
    case "claudecode":
      if (!record(data.claudeAiOauth).accessToken) throw new Error("Claude login required");
      result = { claudeAiOauth: data.claudeAiOauth };
      break;
    case "kimicode":
      if (!data.access_token) throw new Error("Kimi login required");
      result = Object.fromEntries(Object.entries(data).filter(([key]) =>
        ["access_token", "refresh_token", "expires_at", "expires_in", "token_type", "scope", "refresh_token_expires_at"].includes(key)));
      break;
    case "zcode":
      result = Object.fromEntries(Object.entries(data).filter(([key]) =>
        /^(?:oauth:bigmodel:|oauth:active_provider$|oauth:session_revision$|account-provider:account:bigmodel-individual-coding-plan:(?:identity|auth-source)$|project-key-location:v1:.*bigmodel)/u.test(key)));
      if (!String(result["oauth:bigmodel:access_token"] ?? "").startsWith("enc:v2:env:"))
        throw new Error("Portable BigModel login required");
      break;
  }
  protectFields(result, secrets);
  return JSON.stringify(result);
}

export async function acquireCredentials(name: Harness, location: Location, signal: AbortSignal): Promise<NativeAuthLease> {
  const release = await lockCredentials(name, signal);
  try {
    const files: Record<string, string> = {};
    const secrets: string[] = [];
    const token = location.token === "dpapi" ? await loadClaudeToken(location.home, signal)
      : location.token === "environment" ? process.env.CLAUDE_CODE_OAUTH_TOKEN : undefined;
    if (location.token && (!token || /[\s\0]/u.test(token))) throw new Error("Missing OAuth token");
    if (token) secrets.push(token);
    for (const [target, source] of Object.entries(location.files)) {
      if (!await regularFile(source)) throw new Error("Unavailable login file");
      const data = await readFile(source, { encoding: "utf8", signal });
      if (target.endsWith(".json")) files[target] = subscriptionFile(name, data, secrets);
      else {
        files[target] = data;
        secrets.push(data.trim());
      }
    }
    return { files, secrets, ...(token ? { oauthToken: token } : {}), release };
  } catch {
    await release();
    signal.throwIfAborted();
    throw new EvaluatorError("MODEL_AUTH_FAILED", name + " requires a valid subscription login. Run arsi-evaluator login " + name + " --source managed");
  }
}
