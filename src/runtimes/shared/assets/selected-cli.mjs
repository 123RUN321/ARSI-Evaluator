import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, isAbsolute } from "node:path";

export function selectedCli(root, defaultEntry, native = false) {
  let entry = defaultEntry;
  let args = [];
  let candidate;
  try { candidate = JSON.parse(readFileSync(join(root, "selected-cli.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (candidate) {
    if (typeof candidate.entry !== "string" || (!candidate.local && candidate.entry.split("/").some(part => !part || part === ".." || /[\\:]/u.test(part))))
      throw Error("Invalid selected CLI entry");
    if (candidate.local && !isAbsolute(candidate.entry)) throw Error("Expected an absolute local executable");
    entry = candidate.local ? candidate.entry : join(root, candidate.entry);
    if (candidate.sha256 && createHash("sha256").update(readFileSync(entry)).digest("hex") !== candidate.sha256)
      throw Error("SOURCE_CHANGED: CLI changed since preparation");
    args = candidate.args ?? [];
    native = candidate.native === true;
  }
  return { executable: native ? entry : process.execPath, prefix: native ? args : [entry, ...args], entry, native };
}

// Publish only the measured entry identity, never host paths or launcher arguments.
export function recordSelectedCli(root, directory) {
  if (!directory) return;
  let receipt;
  try { receipt = JSON.parse(readFileSync(join(root, "selected-cli.json"), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!receipt.sha256) return;
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "solver-runtime.json"), JSON.stringify({
    platform: receipt.platform, entrySha256: receipt.sha256, version: receipt.version,
  }) + "\n", { mode: 0o600, flag: "wx" });
}
