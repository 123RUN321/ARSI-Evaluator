import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { expectRecord } from "../../core/validation/input.js";
import { releaseMetadata } from "../shared/latest.js";
import { exactNpmVersion, unavailable } from "../shared/runtime-source.js";
import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { TRAE_VERSION, traeRuntimeInstallation } from "./runtime.js";

export const adapter: NativeAdapter = {
  async latest(signal, network) {
    const template = JSON.parse(await readFile(new URL("./assets/release-lock.json", import.meta.url), { encoding: "utf8", signal }));
    const base = String(template.baseUrl);
    const release = await releaseMetadata("trae", base + "public/stable/latest.json", signal, network);
    if (release.channel !== "public" || release.release_channel !== "stable" || !Array.isArray(release.artifacts))
      throw unavailable("trae", "expected public stable CLI release");
    const version = exactNpmVersion(String(release.version), "trae");
    const files = release.artifacts.flatMap(item => {
      const asset = expectRecord(item, "TRAE artifact");
      return [asset, ...(Array.isArray(asset.sidecars) ? asset.sidecars.map(sidecar => expectRecord(sidecar, "TRAE sidecar")) : [])];
    });
    // Only update the CLI and its sidecars. Keep the separately pinned bubblewrap dependency.
    for (const platform of ["linux-x64", "win32-x64"]) {
      for (const asset of template.platforms[platform]) {
        if (!asset.source.startsWith("releases/")) continue;
        const source = "releases/" + version + "/" + basename(asset.source);
        const file = files.find(item => item.url === base + source);
        if (!file || typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(file.sha256) ||
            typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size <= 0)
          throw unavailable("trae", "missing or invalid release artifact " + source);
        Object.assign(asset, { source, sha256: file.sha256, size: file.size });
      }
    }
    return { version, assets: { "release-lock.json": { ...template, version } } };
  },
  releasePlatform: "linux/amd64",
  resources: ["traecli-resources", "traex-code-mode-host", "traex-code-mode-host.exe"],
  executableResources: ["traex-code-mode-host", "traecli-resources/bwrap"],
  install: traeRuntimeInstallation,
  probe: { args: ["exec"], flags: ["--json", "--ephemeral"], mcp: true },
  version: TRAE_VERSION, executable: ["traecli", "trae"],
};
