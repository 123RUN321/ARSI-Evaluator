import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { codexRuntimeInstallation } from "../../src/runtimes/codex/runtime.js";
import { claudeCodeRuntimeInstallation } from "../../src/runtimes/claudecode/runtime.js";
import { nativeCodeInstallation } from "../../src/runtimes/shared/native-code-runtime.js";
import { zcodeRuntimeInstallation } from "../../src/runtimes/zcode/runtime.js";
import { loginParameters } from "../../src/application/native-auth.js";

const directory = await mkdtemp(join(tmpdir(), "arsi-subscription-"));
afterAll(() => rm(directory, { recursive: true, force: true }));
const signal = new AbortController().signal;
const secret = "synthetic-subscription-token";
const common = `
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
const env = process.env;
const home = env.HOME;
function check(file) {
  const path = join(home, file);
  if (process.platform !== "win32") {
    assert.equal(statSync(home).mode & 511, 448);
    assert.equal(statSync(path).mode & 511, 384);
  }
  assert.ok(readFileSync(path, "utf8").includes("synthetic-subscription-token"));
}
for (const key of ["OPENAI_API_KEY", "EVALUATOR_CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "EVALUATOR_MODEL_TOKEN"])
  assert.ok(!env[key]);
assert.ok(!process.argv.join(" ").includes("synthetic-subscription-token"));
`;

const cases = [
  { name: "codex", install: codexRuntimeInstallation, login: "login", files: { "auth.json": secret },
    script: `check("auth.json"); assert.equal(env.CODEX_HOME, home); console.log('{"type":"turn.completed"}');` },
  { name: "claudecode", install: claudeCodeRuntimeInstallation, login: "setup-token", files: {},
    script: `assert.ok(env.CLAUDE_CODE_OAUTH_TOKEN === "synthetic-subscription-token");
      assert.ok(process.argv.includes("requested-model")); console.log('{"type":"result"}');` },
  { name: "kimicode", install: () => nativeCodeInstallation("kimicode", signal), login: "login",
    files: { "kimi/credentials/kimi-code.json": secret }, script: `
      check("kimi/credentials/kimi-code.json");
      const config = readFileSync(join(env.KIMI_CODE_HOME, "config.toml"), "utf8");
      assert.match(config, /oauth\\/kimi-code/);
      assert.match(config, /managed:kimi-code/);
      assert.match(config, /model = "requested-model"/);
      assert.ok(!config.includes("api_key"));
      for await (const line of (await import("node:readline")).createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (method === "session/prompt") console.log(JSON.stringify({ method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "18" } } } }));
        console.log(JSON.stringify({ id, result: { sessionId: "session", stopReason: "end_turn", usage: { inputTokens: 11 } } }));
      }` },
  { name: "zcode", install: zcodeRuntimeInstallation, login: "login bigmodel",
    files: { ".zcode/v2/credentials.json": secret, ".zcode/v2/credential-secret": secret },
    script: `check(".zcode/v2/credentials.json"); check(".zcode/v2/credential-secret");
      const config = JSON.parse(readFileSync(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE,"utf8")).config;
      assert.equal(config.defaultModelSelection.providerId, "account:bigmodel-individual-coding-plan");
      assert.equal(config.defaultModelSelection.modelId, "requested-model");
      assert.ok(process.argv.includes("stream-json")); console.log('{"type":"result"}');` },
] as const;

test.each(cases.flatMap(item => [false, true].map(selected => ({ ...item, selected }))))(
  "$name launcher stages only private auth and cleans up (selected CLI: $selected)", async item => {
  const root = join(directory, item.name + (item.selected ? "-selected" : ""));
  const home = join(root, "attempt");
  const login = loginParameters(item.name, home);
  expect(login.args.join(" ").startsWith(item.login)).toBe(true);
  const installation = await item.install(signal);
  for (const { source, target } of (item.selected ? installation.launcherFiles ?? [] : installation.files)) {
    await mkdir(dirname(join(root, target)), { recursive: true });
    await copyFile(source, join(root, target));
  }
  const fallback = join(root, item.name === "kimicode" ? "node_modules/@moonshot-ai/kimi-code/dist/main.mjs" : "probe.mjs");
  const cli = item.selected ? join(root, "selected.mjs") : fallback;
  if (item.selected) await writeFile(join(root, "selected-cli.json"), JSON.stringify({ entry: "selected.mjs" }));
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(cli, common + item.script);
  const args = item.name === "claudecode" ? [process.execPath, "--", fallback] : [fallback];
  const native = { files: item.files, ...(item.name === "claudecode" ? { oauthToken: secret } : {}) };
  const result = spawnSync(process.execPath, [join(root, "launch.mjs"), home, ...args], {
    cwd: root, encoding: "utf8", timeout: 12000, windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_API_KEY: "conflict", ANTHROPIC_BASE_URL: "conflict",
      EVALUATOR_MODEL_TOKEN: "conflict" },
    input: JSON.stringify({ native, toolPolicy: { mcp: "disabled" }, model: "requested-model", prompt: "test", media: [] }),
  });
  expect(result.stdout + result.stderr).not.toContain(secret);
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain(item.name === "kimicode" ? '"finalText":"18"' : '"type"');
  await expect(stat(home)).rejects.toMatchObject({ code: "ENOENT" });
}, 20000);
