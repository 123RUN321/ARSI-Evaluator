import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { readZCodeSourceLock, ZCODE_ENTRY, zcodeRuntimeInstallation } from "./runtime.js";

export const adapter: NativeAdapter = {
  builder: new URL("./assets/build-checkout.mjs", import.meta.url),
  pinnedVersion: async signal => (await readZCodeSourceLock(signal)).cliVersion,
  project: "apps/zcode-cli/packages/cli",
  artifact: { entry: "zcode.cjs", required: "provider/zcode-builtin.json" },
  install: zcodeRuntimeInstallation,
  probe: { args: [], flags: ["--prompt", "--json", "--mode"] },
  buildSystem: "pnpm",
  executable: ["zcode"], entry: ZCODE_ENTRY, checkout: ["pnpm-workspace.yaml", "pnpm-lock.yaml", "apps/zcode-cli/packages/cli/package.json"],
};
