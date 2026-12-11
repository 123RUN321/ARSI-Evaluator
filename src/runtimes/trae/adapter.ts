import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { TRAE_VERSION, traeRuntimeInstallation } from "./runtime.js";

export const adapter: NativeAdapter = {
  releasePlatform: "linux/amd64",
  resources: ["traecli-resources", "traex-code-mode-host", "traex-code-mode-host.exe"],
  executableResources: ["traex-code-mode-host", "traecli-resources/bwrap"],
  install: traeRuntimeInstallation,
  probe: { args: ["exec"], flags: ["--json", "--ephemeral"], mcp: true },
  version: TRAE_VERSION, executable: ["traecli", "trae"],
};
