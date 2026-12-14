import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SolverRuntimeInput } from "../../core/contracts/config-transport.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import { expectRecord } from "../../core/validation/input.js";
import { exactNpmVersion, unavailable, type RuntimeSource } from "./runtime-source.js";

export function wantsLatest(source: RuntimeSource | undefined): source is undefined | { version: "latest" } {
  return !source || ("version" in source && source.version === "latest");
}

export async function releaseMetadata(name: string, url: string, signal: AbortSignal, network?: NetworkAccess) {
  signal.throwIfAborted();
  const response = await (network?.fetch ?? fetch)(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    headers: { "cache-control": "no-cache" },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw unavailable(name, "cannot resolve latest release (HTTP " + response.status + "). Specify runtime.version to pin a release.");
  }
  return expectRecord(await response.json(), name + " latest release");
}

export async function latestNpm(name: string, signal: AbortSignal, network?: NetworkAccess) {
  const registry = network?.settings.sources.npm.registry ?? "https://registry.npmjs.org";
  const metadata = await releaseMetadata(name, registry.replace(/\/+$/u, "") + "/" + name.replace("/", "%2f") + "/latest", signal, network);
  if (metadata.name !== name || typeof metadata.version !== "string") throw unavailable(name, "invalid npm latest release");
  return exactNpmVersion(metadata.version, name);
}

export async function githubRelease(repository: string, signal: AbortSignal, network?: NetworkAccess) {
  const url = "https://api.github.com/repos/" + repository + "/releases/latest";
  const metadata = await releaseMetadata(repository, network?.sourceUrl(url) ?? url, signal, network);
  if (typeof metadata.tag_name !== "string" || !/^v?\d+\.\d+\.\d+$/u.test(metadata.tag_name))
    throw unavailable(repository, "unexpected latest release tag");
  return metadata.tag_name;
}

// The submitted config stays unchanged. The archive pins its moving selector for all consumers.
const marker = "evaluator-release.json";

export async function releaseInput(harness: string, version: string, signal: AbortSignal,
  input?: SolverRuntimeInput, assets: Record<string, unknown> = {}): Promise<SolverRuntimeInput> {
  let stage: string | undefined;
  const dispose = async () => {
    try { await input?.dispose?.(); }
    finally { if (stage) await rm(stage, { recursive: true, force: true }); }
  };
  try {
    stage = await mkdtemp(join(tmpdir(), "evaluator-release-"));
    const files = [...(input?.files ?? [])];
    for (const [file, content] of Object.entries({ ...assets, [marker]: { harness, version } })) {
      const source = join(stage, file);
      await writeFile(source, JSON.stringify(content), { signal });
      files.push({ source, target: "runtime/" + file });
    }
    return { entry: "runtime", files, dispose };
  } catch (error) { await dispose(); throw error; }
}

export async function frozenSource(source: RuntimeSource | undefined, root?: string, harness?: string) {
  if (!wantsLatest(source)) return source;
  if (!root) {
    if (source) throw unavailable(harness ?? "Harness", "missing resolved latest release");
    return undefined;
  }
  const value = expectRecord(JSON.parse(await readFile(join(root, marker), "utf8")), "resolved release");
  if (typeof value.version !== "string" || typeof value.harness !== "string" || (harness && value.harness !== harness))
    throw unavailable(harness ?? "Harness", "invalid frozen release");
  return { version: exactNpmVersion(value.version, value.harness), requested: "latest" as const };
}
