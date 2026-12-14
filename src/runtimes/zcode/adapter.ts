import { createHash } from "node:crypto";
import { githubRelease, releaseMetadata } from "../shared/latest.js";
import { exactNpmVersion, unavailable } from "../shared/runtime-source.js";
import type { NativeAdapter } from "../shared/runtime-adapter.js";
import { readZCodeSourceLock, ZCODE_ENTRY, zcodeRuntimeInstallation } from "./runtime.js";

export const adapter: NativeAdapter = {
  async latest(signal, network) {
    const repo = "zai-org/ZCode";
    const tag = await githubRelease(repo, signal, network);
    const metadata = (url: string) => releaseMetadata("zcode", network?.sourceUrl(url) ?? url, signal, network);
    const { sha: commit } = await metadata("https://api.github.com/repos/" + repo + "/commits/" + tag);
    if (typeof commit !== "string" || !/^[a-f0-9]{40}$/u.test(commit)) throw unavailable("zcode", "invalid GitHub release commit");
    // The repository tag is the desktop release, not the CLI's version.
    const cli = await metadata("https://raw.githubusercontent.com/" + repo + "/" + commit + "/apps/zcode-cli/package.json");
    const version = exactNpmVersion(String(cli.version), "zcode");
    const github = network?.settings.sources.github.repository ?? "https://github.com";
    const archive = github === "https://github.com" ? "https://codeload.github.com/" + repo + "/tar.gz/" + commit
      : github + "/" + repo + "/archive/" + commit + ".tar.gz";
    const response = await (network?.fetch ?? fetch)(archive, { signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]) });
    if (!response.ok || !response.body) throw unavailable("zcode", "source archive failed with HTTP " + response.status);
    const hash = createHash("sha256");
    for await (const chunk of response.body) hash.update(chunk);
    return { version, assets: { "source-lock.json": { cliVersion: version, commit, sha256: hash.digest("hex") } } };
  },
  builder: new URL("./assets/build-checkout.mjs", import.meta.url),
  pinnedVersion: async signal => (await readZCodeSourceLock(signal)).cliVersion,
  project: "apps/zcode-cli/packages/cli",
  artifact: { entry: "zcode.cjs", required: "provider/zcode-builtin.json" },
  install: zcodeRuntimeInstallation,
  probe: { args: [], flags: ["--prompt", "--json", "--mode"] },
  buildSystem: "pnpm",
  executable: ["zcode"], entry: ZCODE_ENTRY, checkout: ["pnpm-workspace.yaml", "pnpm-lock.yaml", "apps/zcode-cli/packages/cli/package.json"],
};
