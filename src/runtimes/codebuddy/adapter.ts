import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { CODEBUDDY_VERSION, CODEBUDDY_ENTRY, codeBuddyRuntimeInstallation } from "./runtime.js";

export const adapter: NativeAdapter = {
  javascriptEntry: "bin/codebuddy",
  install: codeBuddyRuntimeInstallation,
  probe: { args: [], flags: ["--print", "--output-format"] },
  requiresPatch: ["skills"],
  version: CODEBUDDY_VERSION, executable: ["codebuddy"], npm: "@tencent-ai/codebuddy-code", entry: CODEBUDDY_ENTRY,
};
