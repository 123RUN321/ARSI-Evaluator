import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { nativeCodeInstallation, nativeCodeVersions } from "../shared/native-code-runtime.js";

export const adapter: NativeAdapter = {
  install: signal => nativeCodeInstallation("minimaxcode", signal),
  probe: { args: ["exec"], flags: ["--file"] },
  requiresPatch: ["mcp", "maxTurns"], rebuild: "better-sqlite3",
  version: nativeCodeVersions.minimaxcode, executable: ["mcode", "mmc", "minimax-code"], npm: "@minimax-ai/code", entry: "node_modules/@minimax-ai/code/cli.js",
};
