import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";

// Only the coordinator can supply these fixed relative names. Never extract an archive.
const allowed = new Set(["auth.json", ".claude/.credentials.json", "kimi/credentials/kimi-code.json",
  "kimi/device_id", ".zcode/v2/credentials.json", ".zcode/v2/credential-secret"]);

export async function stageAuthentication(home, native) {
  if (!native) return;
  if (process.platform === "win32") {
    execFileSync("icacls.exe", [home, "/inheritance:r", "/grant:r", userInfo().username + ":(OI)(CI)F"],
      { windowsHide: true, stdio: "ignore" });
  }
  for (const [name, data] of Object.entries(native.files)) {
    if (!allowed.has(name)) throw Error("Unexpected native authentication file");
    const file = join(home, name);
    await mkdir(dirname(file), { mode: 0o700, recursive: true });
    await writeFile(file, data, { mode: 0o600, flag: "wx" });
  }
}

export function officialEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^(?:OPENAI_|CODEX_|ANTHROPIC_|CLAUDE_|KIMI_|ZCODE_|EVALUATOR_MODEL_|EVALUATOR_CODEX_|AZURE_OPENAI_|OTEL_)/iu.test(name)));
}
