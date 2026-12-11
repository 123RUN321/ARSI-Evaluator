import type { NetworkAccess } from "../../core/contracts/network.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";
import { bundleSearchFiles } from "../shared/task-resource-files.js";
import type { ErrorCode } from "../../core/errors/registry.js";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeInstallation } from "../../core/contracts/environment.js";
import { canonicalJson } from "../../core/results/run-manifest.js";
import { agentBundleRuntimeFiles, agentBundleVersionProbe, hashRuntimeSource } from "../agentbundle/runtime-files.js";

/** Pinned Hermes Agent version reported by the provisioned runtime. */
export const HERMES_VERSION = "0.21.6";
/** Upstream commit that builds HERMES_VERSION (the host v0.21.6 git install). */
export const HERMES_PIN = "818c13be1dc4fd28987e1e881a9408224afd4535";

/** A task's HOME is isolated. Reuse the tools and interpreter staged with the installation. */
export async function resolveHermesRelease(version: string, signal: AbortSignal, network?: NetworkAccess) {
  if (version === HERMES_VERSION) return HERMES_PIN;
  const repo = "https://github.com/NousResearch/hermes-agent.git";
  const tag = "refs/tags/v" + version;
  const env = runtimeProcessEnvironment({ GIT_TERMINAL_PROMPT: "0" });
  const { stdout } = await promisify(execFile)("git", ["ls-remote", "--exit-code", network?.sourceUrl(repo) ?? repo, tag, tag + "^{}"],
    { signal, env: network?.environment("runtime", env) ?? env, windowsHide: true });
  const refs = new Map(stdout.trim().split("\n").map(line => {
    const [commit, name] = line.trim().split("\t");
    return [name, commit] as const;
  }));
  const commit = refs.get(tag + "^{}") ?? refs.get(tag);
  if (!commit || !/^[a-f0-9]{40}$/u.test(commit)) throw new Error("No immutable Hermes release for " + version);
  return commit;
}

export function hermesToolEnvironment(root: string): Record<string, string> {
  return {
    HERMES_RUNTIME_DIR: posix.join(root, ".hermes", "tools"),
    UV_PYTHON_INSTALL_DIR: posix.join(root, ".local", "share", "uv", "python"),
  };
}

export class HermesRuntimeError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "HermesRuntimeError";
  }
}

/**
 * Materialize Hermes as a provisioned runtime (aligning the DSH/Pi npm-ci model):
 * clone the pinned commit into <root>/hermes-agent and install the core
 * package into a venv there, so environment: docker no longer depends on a
 * host binary. The vendored agent-bundle SDK (run.mjs + agent-bundle-core) is
 * copied alongside so prepare() can drive the CLI inside the runtime root.
 */
export async function hermesRuntimeInstallation(
  signal: AbortSignal,
  network?: NetworkAccess,
  docker = false,
  selection?: { version: string; commit?: string; files?: RuntimeInstallation["files"] },
): Promise<RuntimeInstallation> {
  signal.throwIfAborted();
  if (process.platform === "win32" && (!docker || selection === undefined)) {
    throw new HermesRuntimeError(
      "ENV_RUNTIME_INSTALL_FAILED",
      "hermes bundles require a POSIX venv layout; Windows hosts are not supported in this release",
    );
  }
  const version = selection?.version ?? HERMES_VERSION;
  const sourceFiles = selection?.files;
  const commit = selection?.commit;
  if (commit && !/^[a-f0-9]{40}$/u.test(commit)) throw new Error("Invalid Hermes commit");
  const pinnedRelease = sourceFiles === undefined && version === HERMES_VERSION;
  const repository = network?.sourceUrl("https://github.com/NousResearch/hermes-agent.git") ?? "https://github.com/NousResearch/hermes-agent.git";
  const files = [...await agentBundleRuntimeFiles(), ...bundleSearchFiles(), ...(sourceFiles ?? []),
    { source: fileURLToPath(new URL("./assets/runner.py", import.meta.url)), target: "hermes/runner.py" },
    ...["run-provisioned.sh", "prepare-runtime-state.py"].map(name =>
      ({ source: fileURLToPath(new URL(`./assets/${name}`, import.meta.url)), target: `hermes/${name}` }))];
  const hash = createHash("sha256").update("hermes-runtime-sdk-1");
  for (const file of files) {
    hash.update(file.target);
    await hashRuntimeSource(hash, file.source, signal);
  }
  // v0.21.6 (R8/R9): keep the PM store under the runtime root (HOME={root}) so the provision is
  // self-contained and the .hermes/bin launcher (which bakes the store Python path) stays valid.
  // Pin the index so the pm-runtime sync + plugin workspace re-lock resolve from the mirror (R8),
  // and neutralize the exclude-newer quarantine + re-lock before the first `hermes` probe (R9).
  const pythonIndex = network?.settings.sources.python.index ?? "https://pypi.org/simple";
  const provisionEnv = {
    HOME: "{root}",
    HERMES_HOME: "{root}/.hermes",
    ...hermesToolEnvironment("{root}"),
    PIP_INDEX_URL: pythonIndex,
    UV_INDEX_URL: pythonIndex,
  };
  const relockMirror = [
    `set -e`,
    ...(commit ? ['test "$(git rev-parse HEAD)" = "' + commit + '"'] : []),
    ...(docker && pinnedRelease && !commit ? [`test "$(git rev-parse HEAD)" = "${HERMES_PIN}"`] : []),
    `case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "unsupported OS" >&2; exit 1 ;; esac`,
    `case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac`,
    `store="$HERMES_RUNTIME_DIR"`,
    `uv_version="0.12.3"`,
    `target="$os-$arch"`,
    `entry="$store/uv-$uv_version-$target"`,
    `uv="$entry/uv"`,
    `case "$target" in`,
    `  linux-x64) tar=uv-x86_64-unknown-linux-gnu.tar.gz; sha=600cf9a742aca00d292673b16b5acffaa7b8c269a364ad0c2e79498dcb1fe101 ;;`,
    `  linux-arm64) tar=uv-aarch64-unknown-linux-gnu.tar.gz; sha=bb66cb52e7b1823aed1183630d8d8e5c958840d584a4c55ec10a4cfc168dcca2 ;;`,
    `  darwin-x64) tar=uv-x86_64-apple-darwin.tar.gz; sha=4c9f52262a14da336e4a42ed24992d12d0c956acde87619e4611d321dffa602b ;;`,
    `  darwin-arm64) tar=uv-aarch64-apple-darwin.tar.gz; sha=546f7f8a6c70ff13a3a9d2bc958db3427298cebf3e0cb756f9177133b7068843 ;;`,
    `  *) echo "unsupported uv target $target" >&2; exit 1 ;;`,
    `esac`,
    `if [ ! -x "$uv" ]; then`,
    `  mkdir -p "$store"`,
    `  tmp="$(mktemp -d "$store/.bootstrap-uv-XXXXXX")"`,
    `  trap 'rm -rf "$tmp"' EXIT`,
    `  archive="$tmp/uv.tar.gz"`,
    `  url="${network?.settings.sources.github.repository ?? "https://github.com"}/astral-sh/uv/releases/download/$uv_version/$tar"`,
    `  curl --retry 3 -fsSL -o "$archive" "$url" || { echo "uv download failed" >&2; exit 1; }`,
    `  got="$( (sha256sum "$archive" 2>/dev/null || shasum -a 256 "$archive") | cut -d' ' -f1 )"`,
    `  [ "$got" = "$sha" ] || { echo "uv sha256 mismatch: got $got" >&2; exit 1; }`,
    `  mkdir -p "$tmp/tree"`,
    `  tar -xzf "$archive" -C "$tmp/tree"`,
    `  inner_count=0`,
    `  for child in "$tmp/tree"/* "$tmp/tree"/.[!.]* "$tmp/tree"/..?*; do`,
    `    [ -e "$child" ] || [ -L "$child" ] || continue`,
    `    inner="$child"`,
    `    inner_count=$((inner_count + 1))`,
    `  done`,
    `  if [ "$inner_count" = 1 ] && [ -d "$inner" ]; then mv "$inner" "$tmp/entry"; else mv "$tmp/tree" "$tmp/entry"; fi`,
    `  rm -rf "$entry"`,
    `  mv "$tmp/entry" "$entry"`,
    `fi`,
    `# R9: neutralize the 14-day exclude-newer (aliyun simple index exposes no upload time)`,
    `sed -i 's/^exclude-newer = "14 days"/# exclude-newer = "14 days"/' pyproject.toml`,
    `sed -i -E 's/= "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z"/= false/g' pyproject.toml`,
    `# R8: re-lock uv.lock against the mirror before PM's frozen sync`,
    `"$uv" lock --index-url="$UV_INDEX_URL"`,
    // setup-hermes.sh --runtime-only also builds the developer test environment.
    // Install just the runtime so its lock is the one resolved above.
    `py_request="$(cat .python-version)"`,
    `"$uv" python install --no-bin --no-registry "$py_request"`,
    `boot_py="$("$uv" python find --managed-python "$py_request")"`,
    `"$boot_py" -m pm.cli install --trust-recorded`,
    // Preserve checkout stamps. Git releases need a stamp before Git is unavailable in the task image.
    ...(docker && sourceFiles === undefined ? [
      `"$boot_py" scripts/write_install_stamp.py --output install-stamp.json --source docker --commit "${pinnedRelease ? HERMES_PIN : "$(git rev-parse HEAD)"}" --update-mechanism external --base-version "${version}"`,
    ] : []),
  ].join(`
`);
  const rewriteLauncher = [
    `set -e`,
    // Never re-enter the developer setup when probing or starting a prepared CLI.
    `mkdir -p .hermes/bin`,
    `cat > .hermes/bin/hermes <<'EOF'`,
    `#!/bin/sh`,
    `exec bash "$(cd "$(dirname "$0")/../../.." && pwd)/hermes/run-provisioned.sh" hermes "$@"`,
    `EOF`,
    `chmod +x .hermes/bin/hermes`,
  ].join(`
`);
  const launcher = "../hermes/run-provisioned.sh";
  const probeSetup = [
    'probe_home="$(mktemp -d "${TMPDIR:-/tmp}/hermes-probe.XXXXXX")"',
    "trap 'rm -rf -- \"$probe_home\"' EXIT",
    'export HOME="$probe_home" HERMES_HOME="$probe_home"',
  ].join("\n");

  const releaseCommands = pinnedRelease ? [
    { executable: "git", args: ["clone", "--depth", "1", repository] },
    { executable: "git", args: ["fetch", "--depth", "1", "origin", HERMES_PIN], cwd: "hermes-agent" },
    { executable: "git", args: ["fetch", "--depth", "1", "origin", `refs/tags/v${version}:refs/tags/v${version}`], cwd: "hermes-agent" },
    { executable: "git", args: ["checkout", "FETCH_HEAD"], cwd: "hermes-agent" },
  ] : [{ executable: "git", args: ["clone", "--depth", "1", "--single-branch", "--branch", `v${version}`, repository, "hermes-agent"] }];
  const recipe = {
    files,
    commands: [
      ...(docker ? [{ executable: "bash", args: ["-c", [
        "set -e",
        "if ! command -v git >/dev/null || ! command -v curl >/dev/null || ! command -v xz >/dev/null \\",
        "  || [ ! -s /etc/ssl/certs/ca-certificates.crt ]; then",
        "  apt-get update",
        "  apt-get install -y --no-install-recommends git curl xz-utils ca-certificates",
        "fi",
      ].join("\n")] }] : []),
      ...(sourceFiles === undefined ? releaseCommands : []),
      { executable: "bash", args: ["-c", relockMirror], cwd: "hermes-agent", env: provisionEnv },
      { executable: "bash", args: ["-c", rewriteLauncher], cwd: "hermes-agent", env: provisionEnv },
    ],
    probes: [
      {
        executable: "bash",
        args: [
          "-c",
          `set -e\n${probeSetup}\nout="$(bash ${launcher} hermes --version)"\ncase "$out" in *"${version}"*) ;; *) echo "$out" >&2; exit 1;; esac`,
        ],
        cwd: "hermes-agent",
        env: provisionEnv,
      },
      agentBundleVersionProbe(),
    ],
  };
  hash.update(version);
  hash.update(HERMES_PIN);
  hash.update(canonicalJson({ commands: recipe.commands, probes: recipe.probes }));
  return { ...recipe, id: `hermes:${hash.digest("hex")}`, cacheName: selection === undefined ? `hermes-${version}` : "hermes",
    ...(docker && selection !== undefined ? { dockerPackages: ["git", "curl", "ca-certificates", "build-essential"] } : {}) };
}
