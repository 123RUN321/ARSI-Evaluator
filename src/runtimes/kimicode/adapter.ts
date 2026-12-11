import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { nativeCodeInstallation, nativeCodeVersions } from "../shared/native-code-runtime.js";

export const adapter: NativeAdapter = {
  install: signal => nativeCodeInstallation("kimicode", signal),
  probe: { args: ["acp"], flags: [] },
  requiresPatch: ["skills", "mcp"],
  version: nativeCodeVersions.kimicode, executable: ["kimi", "kimi-code"], npm: "@moonshot-ai/kimi-code", entry: "node_modules/@moonshot-ai/kimi-code/dist/main.mjs",
};
