import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Keep the token out of command lines, transcripts, and persistent plaintext files.
async function dpapi(input: string, protect: boolean, signal: AbortSignal): Promise<string> {
  const program = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$text=[Console]::In.ReadToEnd()",
    protect ? "$bytes=[Text.Encoding]::UTF8.GetBytes($text)" : "$bytes=[Convert]::FromBase64String($text)",
    "$out=[Security.Cryptography.ProtectedData]::" + (protect ? "Protect" : "Unprotect") +
      "($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)",
    protect ? "[Console]::Write([Convert]::ToBase64String($out))" : "[Console]::Write([Text.Encoding]::UTF8.GetString($out))",
  ].join(";");
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", program], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"], signal, timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, USERPROFILE: process.env.USERPROFILE },
    });
    let result = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { result += chunk; });
    child.once("error", reject);
    child.stdin.once("error", reject);
    child.once("close", code => {
      if (code !== 0 || !result || /[\s\0]/u.test(result)) reject(new Error("Unable to access the Windows user credential store"));
      else resolve(result);
    });
    child.stdin.end(input);
  });
}

export function claudeTokenFile(home: string) {
  return join(home, "oauth.dpapi");
}

export async function storeClaudeToken(home: string, token: string, signal: AbortSignal) {
  if (process.platform !== "win32" || !token || /[\s\0]/u.test(token)) throw new Error("Invalid token or unavailable secure storage");
  const encrypted = await dpapi(token, true, signal);
  await writeFile(claudeTokenFile(home), encrypted, { mode: 0o600, signal });
}

export async function loadClaudeToken(home: string, signal: AbortSignal) {
  return dpapi(await readFile(claudeTokenFile(home), { encoding: "utf8", signal }), false, signal);
}
