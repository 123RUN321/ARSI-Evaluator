import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { nativeCodeInstallation, nativeCodeVersions } from "../shared/native-code-runtime.js";

export const adapter: NativeAdapter = {
  builder: new URL("./assets/build-checkout.mjs", import.meta.url),
  project: "packages/opencode",
  install: signal => nativeCodeInstallation("opencode", signal),
  probe: { args: ["acp"], flags: [], acp: ["acp"],
    env: { OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" } },
  buildSystem: "bun", nativeNpm: true, postinstall: "postinstall.mjs",
  version: nativeCodeVersions.opencode, executable: ["opencode"], npm: "opencode-ai", entry: "node_modules/opencode-ai/bin/opencode.exe",
  checkout: ["package.json", "bun.lock", "packages/opencode/script/build.ts", "packages/opencode/src/index.ts"],
  systemPackages: ["git", "unzip", "ca-certificates"],
};
