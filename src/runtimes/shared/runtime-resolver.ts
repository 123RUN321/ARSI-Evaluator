import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fingerprintConfig } from "../../core/results/run-manifest.js";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { runtimeInventory, type RuntimeInventory } from "../../infrastructure/runtime-installation/install.js";
import { fileInfo, installedPackageDigest, readPackage } from "./runtime-source.js";

// Hash only Evaluator-owned files and build instructions, without temporary paths or payload bytes.
export function recipeIdentity(installation: RuntimeInstallation, inventory: RuntimeInventory,
  payload: RuntimeInstallation["files"]): string {
  const targets = new Set(payload.map(file => file.target));
  return fingerprintConfig({
    commands: inventory.commands,
    probes: inventory.probes,
    dockerPlatform: installation.dockerPlatform ?? null,
    dockerPackages: installation.dockerPackages ?? [],
    files: inventory.files.filter(file => !targets.has(file.target))
      .map(({ target, digest, mode }) => ({ target, digest, executable: Boolean(mode & 0o111) })),
  });
}

// Follow Node's package lookup (including hoisted dependencies and pnpm links).
// Only hashes are returned. The host dependency tree is never distributed.
export async function installedDependencyDigest(root: string | undefined, signal: AbortSignal,
  additional: readonly string[] = []): Promise<string> {
  const files = [{ source: process.execPath, target: "node" }];
  const packages: [string, string][] = [];
  const visited = new Set<string>();
  const pending = root ? [root] : [];
  // A CLI may load optional packages directly from its launcher, outside its declared dependencies.
  for (const path of additional) {
    const resolved = await realpath(path);
    if (visited.has(resolved)) continue;
    visited.add(resolved);
    pending.push(resolved);
    packages.push([String((await readPackage(resolved))?.name), await installedPackageDigest(resolved, signal)]);
  }
  for (const directory of pending) {
    signal.throwIfAborted();
    const manifest = await readPackage(directory);
    const dependencies = new Set([manifest?.dependencies, manifest?.optionalDependencies, manifest?.peerDependencies]
      .flatMap(value => value && typeof value === "object" ? Object.keys(value) : []));
    for (const name of [...dependencies].sort()) {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(name)) continue;
      for (let parent = directory;; parent = dirname(parent)) {
        const path = join(parent, "node_modules", name);
        if (await fileInfo(join(path, "package.json"))) {
          const resolved = await realpath(path);
          if (!visited.has(resolved)) {
            visited.add(resolved);
            pending.push(resolved);
            packages.push([name, await installedPackageDigest(resolved, signal)]);
          }
          break;
        }
        if (parent === dirname(parent)) break;
      }
    }
  }
  const inventory = await runtimeInventory({ id: "installed", files, commands: [], probes: [] }, "source", signal);
  return fingerprintConfig({ platform: process.platform, arch: process.arch, node: process.version, digest: inventory.identity, packages });
}
