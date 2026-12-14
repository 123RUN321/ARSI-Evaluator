import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { acquireCredentials, homeFor, locate } from "../../src/runtimes/shared/native-credentials.js";
import { nativeAuthCommand } from "../../src/application/native-auth.js";
import { classifyError } from "../../src/core/errors/classify.js";

const directory = await mkdtemp(join(tmpdir(), "arsi-auth-unit-"));
vi.mock("node:os", async original => ({
  ...await original<typeof import("node:os")>(), homedir: () => directory,
}));
const signal = new AbortController().signal;
const token = "synthetic-token-123456";
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

test("system login is isolated, rejects API records and serializes concurrent leases", async () => {
  vi.stubEnv("CODEX_HOME", join(directory, "system"));
  const home = homeFor("codex", "system");
  await mkdir(home);
  const file = join(home, "auth.json");
  const data = { auth_mode: "chatgpt", tokens: { access_token: token }, unrelated: "ignore" };
  await writeFile(file, JSON.stringify({ ...data, OPENAI_API_KEY: "paid" }));
  expect(await locate("codex", "system", false)).toBeUndefined();
  await writeFile(file, JSON.stringify(data));
  await writeFile(join(home, "config.toml"), "personal");
  const location = await locate("codex", "system", true);
  if (!location) throw Error("missing login");
  const lease = await acquireCredentials("codex", location, signal);
  try {
    expect(lease.secrets).toContain(token);
    expect(Object.keys(lease.files)).toEqual(["auth.json"]);
    expect(JSON.stringify(lease.files)).not.toContain("ignore");
    await expect(acquireCredentials("codex", location, AbortSignal.timeout(150))).rejects.toThrow();
  } finally { await lease.release(); }
  await writeFile(file, '{"bad":' + token);
  await expect(acquireCredentials("codex", location, signal)).rejects.toMatchObject({ code: "MODEL_AUTH_FAILED" });
  await writeFile(file, JSON.stringify(data));
  await (await acquireCredentials("codex", location, signal)).release();
  const managed = homeFor("codex", "managed");
  expect(managed.startsWith(directory)).toBe(true);
  await mkdir(managed);
  await writeFile(join(managed, "auth.json"), JSON.stringify(data));
  await expect(nativeAuthCommand({ action: "login", harness: "codex" }, signal)).resolves.toContain("system");
  await nativeAuthCommand({ action: "logout", harness: "codex" }, signal);
  await expect(stat(managed)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(file, "utf8")).toEqual(JSON.stringify(data));
}, 15000);

test("Claude local OAuth and portable token have distinct availability", async () => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(directory, "claude"));
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
  const home = homeFor("claudecode", "system");
  await mkdir(home);
  await writeFile(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
  expect(await locate("claudecode", "system", false)).toBeDefined();
  expect(await locate("claudecode", "system", true)).toBeUndefined();
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", token);
  const location = await locate("claudecode", "system", true);
  if (!location) throw Error("missing token");
  expect(JSON.stringify(location)).not.toContain(token);
  const lease = await acquireCredentials("claudecode", location, signal);
  try { expect(lease.oauthToken).toBe(token); } finally { await lease.release(); }
  if (process.platform === "win32") {
    await nativeAuthCommand({ action: "login", harness: "claudecode", source: "managed" }, signal);
    const managed = await locate("claudecode", "managed", true);
    if (!managed) throw Error("missing encrypted login");
    expect(await readFile(join(managed.home, "oauth.dpapi"), "utf8")).not.toContain(token);
    const loaded = await acquireCredentials("claudecode", managed, signal);
    try { expect(loaded.oauthToken).toBe(token); } finally { await loaded.release(); }
  }
}, 30000);

test("ZCode only includes portable BigModel records and Kimi ignores personal MCP files", async () => {
  const z = join(homeFor("zcode", "managed"), ".zcode", "v2");
  await mkdir(z, { recursive: true });
  await writeFile(join(z, "credentials.json"), JSON.stringify({
    "oauth:bigmodel:access_token": "enc:v2:env:" + token, "oauth:zai:access_token": "unrelated", "mcp:token": "unrelated",
  }));
  expect(await locate("zcode", "managed", true)).toBeUndefined();
  await writeFile(join(z, "credential-secret"), "x".repeat(64));
  const k = join(homeFor("kimicode", "managed"), "credentials");
  await mkdir(k, { recursive: true });
  await writeFile(join(k, "kimi-code.json"), JSON.stringify({ access_token: token }));
  await writeFile(join(k, "mcp.json"), "unrelated");
  for (const name of ["zcode", "kimicode"] as const) {
    const location = await locate(name, "managed", true);
    if (!location) throw Error("missing login");
    const lease = await acquireCredentials(name, location, signal);
    try {
      expect(JSON.stringify(lease.files)).toContain(token);
      expect(JSON.stringify(lease.files)).not.toContain("unrelated");
    } finally { await lease.release(); }
  }
});

test("HTTP 429 retains rate-limit evidence for the existing retry policy", () => {
  expect(classifyError(new Error("HTTP 429"), { phase: "solve", component: "codex" })).toMatchObject({
    code: "NETWORK_FAILURE", details: { networkReason: "rate-limit", httpStatus: 429 },
  });
});

test.each([
  ["The 'example' model is not supported when using Codex with a ChatGPT account.", "MODEL_ACCESS_DENIED"],
  ["Access token has expired", "MODEL_AUTH_FAILED"],
  ["Usage quota exceeded", "MODEL_QUOTA_EXHAUSTED"],
  ["Too many requests", "MODEL_RATE_LIMIT"],
])("classifies native refusal %s", (message, expected) => {
  expect(classifyError(new Error(message), { phase: "solve", component: "codex" }).code).toBe(expected);
});
