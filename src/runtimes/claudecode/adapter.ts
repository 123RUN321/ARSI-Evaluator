import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { CLAUDE_CODE_VERSION, CLAUDE_CODE_ENTRY, claudeCodeRuntimeInstallation } from "./runtime.js";

export const adapter: NativeAdapter = {
  install: claudeCodeRuntimeInstallation,
  probe: { args: [], flags: ["--print", "--output-format"] },
  nativeNpm: true, postinstall: "install.cjs",
  version: CLAUDE_CODE_VERSION, executable: ["claude"], npm: "@anthropic-ai/claude-code", entry: CLAUDE_CODE_ENTRY,
};
