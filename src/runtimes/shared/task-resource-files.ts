import { fileURLToPath } from "node:url";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";

function files(targets: string[]): RuntimeInstallation["files"] {
  return targets.map(target => ({
    source: fileURLToPath(new URL(`../../${target}`, import.meta.url)), target,
  }));
}

export function taskResourceFiles(subscription = false) {
  return files([...(subscription ? ["runtimes/shared/assets/native-auth.mjs"] : []),
    "runtimes/shared/assets/task-resources.mjs", "runtimes/shared/assets/selected-cli.mjs",
    "infrastructure/network/web-search.mjs", "infrastructure/network/web-fetch.mjs"]);
}

export function bundleSearchFiles() {
  return files(["runtimes/shared/assets/search-stdio.mjs", "infrastructure/network/web-search.mjs", "infrastructure/network/web-fetch.mjs"]);
}
