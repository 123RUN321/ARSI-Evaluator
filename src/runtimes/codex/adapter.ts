import { readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ContainerPlatform } from "../../core/contracts/environment.js";
import { assertBinaryPlatform, binaryPlatform, fileInfo, unavailable } from "../shared/runtime-source.js";
import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { CODEX_VERSION, CODEX_ENTRY, codexRuntimeInstallation } from "./runtime.js";

export const adapter: NativeAdapter = {
  platformPackage: codexPlatformPackage,
  builder: new URL("./assets/build-checkout.mjs", import.meta.url),
  install: codexRuntimeInstallation,
  probe: { args: ["exec"], flags: ["--json", "--ephemeral"], mcp: true },
  buildSystem: "cargo",
  version: CODEX_VERSION, executable: ["codex"], npm: "@openai/codex", entry: CODEX_ENTRY,
  checkout: ["codex-rs/Cargo.toml", "codex-rs/Cargo.lock", "codex-rs/cli/Cargo.toml"],
  systemPackages: ["build-essential", "clang", "cmake", "curl", "git", "libssl-dev", "pkg-config", "python3"],
};

async function codexPlatformPackage(root: string, manifest: Record<string, unknown>, environment: string, target?: ContainerPlatform) {
  const optional = manifest.optionalDependencies;
  if (!optional || typeof optional !== "object") return undefined;
  const names = Object.keys(optional).filter(name => /^@openai\/codex-(?:linux|win32|darwin)-(?:arm64|x64)$/u.test(name));
  if (!names.length) return undefined;
  let incompatibility: unknown;
  for (const name of names) {
    for (const path of [join(root, "node_modules", name), join(dirname(root), basename(name))]) {
      if (!(await fileInfo(path))) continue;
      const actual = await realpath(path);
      const vendor = join(actual, "vendor");
      if (!(await fileInfo(vendor))?.isDirectory()) continue;
      for (const triple of await readdir(vendor)) {
        const executable = join(vendor, triple, "bin", name.includes("-win32-") ? "codex.exe" : "codex");
        if (!(await fileInfo(executable))?.isFile()) continue;
        const platform = await binaryPlatform(executable);
        if (platform) {
          try { assertBinaryPlatform("codex", platform, environment, target); }
          catch (error) { incompatibility ??= error; continue; }
          return { platform, vendor: { name, root: actual } };
        }
      }
    }
  }
  throw incompatibility ?? unavailable("codex", "the npm wrapper has no installed platform package; supply the actual CLI installation or a compatible binary");
}
