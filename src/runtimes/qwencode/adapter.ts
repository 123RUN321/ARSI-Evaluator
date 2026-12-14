import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { nativeCodeInstallation, nativeCodeVersions } from "../shared/native-code-runtime.js";

export const adapter: NativeAdapter = {
  builder: new URL("./assets/build-checkout.mjs", import.meta.url),
  checkoutLocks: ["pnpm-lock.yaml", "package-lock.json"],
  install: signal => nativeCodeInstallation("qwencode", signal),
  probe: { args: [], flags: ["--acp"], acp: ["--acp"], env: { QWEN_CODE_MODELS_DEV_REFRESH: "off" } },
  buildSystem: "pnpm/npm",
  version: nativeCodeVersions.qwencode, executable: ["qwen"], npm: "@qwen-code/qwen-code", entry: "node_modules/@qwen-code/qwen-code/cli-entry.js",
  checkout: ["package.json", "packages/cli/package.json"], systemPackages: ["git"],
};
