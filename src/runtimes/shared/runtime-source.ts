import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runtimeProcessEnvironment } from "../../infrastructure/process/local.js";
import { runtimeInventory, runtimeRelativePath } from "../../infrastructure/runtime-installation/install.js";
import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve, relative, isAbsolute, sep } from "node:path";
import { valid } from "semver";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../core/validation/input.js";
import type { ContainerPlatform, RuntimeInstallation, RuntimeInstallCommand } from "../../core/contracts/environment.js";

type Entry = { executable: string; args: string[] };
export type RuntimeSource = { version: string; requested?: "latest" } | { path: string; build?: RuntimeInstallCommand[]; entry?: Entry } | { source: "local" };

function command(value: unknown, label: string, entry = false): RuntimeInstallCommand {
  const record = expectRecord(value, label);
  rejectUnknown(record, entry ? ["executable", "args"] : ["executable", "args", "cwd"], label);
  const executable = runtimeRelativePath(expectNonEmptyString(record.executable, label + ".executable").replace(/^\.\//u, ""));
  const args = Array.isArray(record.args) ? [...record.args] : record.args === undefined ? [] : record.args;
  if (!Array.isArray(args) || !args.every(v => typeof v === "string" && !/[\r\n\0]|\{root\}/u.test(v)))
    throw new TypeError(label + ".args must contain literal strings");
  if (entry && executable === "node") {
    if (!args[0] || args[0].startsWith("-")) throw new TypeError(label + " requires a script inside the snapshot");
    args[0] = runtimeRelativePath(args[0].replace(/^\.\//u, ""));
  }
  return { executable, args: [...args], ...(record.cwd === undefined ? {} :
    { cwd: runtimeRelativePath(expectNonEmptyString(record.cwd, label + ".cwd"), true) }) };
}

export function parseRuntimeSource(value: unknown, native = false): RuntimeSource | undefined {
  if (value === undefined) return undefined;
  const label = "benchmark.solver.config.runtime";
  const config = expectRecord(value, label);
  rejectUnknown(config, native ? ["version", "path", "source", "build", "entry"] : ["version", "path", "source"], label);
  if (native && (config.build !== undefined || config.entry !== undefined)) {
    if (config.path === undefined || config.version !== undefined || config.source !== undefined || config.entry === undefined)
      throw new TypeError(label + " custom build requires path and entry only");
    const entry = command(config.entry, label + ".entry", true);
    const path = expectNonEmptyString(config.path, label + ".path");
    if (config.build === undefined) return { path, entry };
    if (!Array.isArray(config.build) || !config.build.length) throw new TypeError(label + ".build requires a non-empty command list");
    return { path, entry, build: config.build.map(item => command(item, label + ".build")) };
  }
  if (Object.keys(config).length !== 1)
    throw new TypeError(label + " must select exactly one of version, path or source: local");
  if (config.version !== undefined) {
    const version = expectNonEmptyString(config.version, label + ".version");
    if (version !== "latest" && !/^\d[A-Za-z0-9.+!-]*$/u.test(version)) throw new TypeError(label + ".version must be an exact release version or latest");
    return { version };
  }
  if (config.path !== undefined) return { path: expectNonEmptyString(config.path, label + ".path") };
  if (config.source === "local") return { source: "local" };
  throw new TypeError(label + ".source must be local");
}

export function exactNpmVersion(version: string, name: string): string {
  if (valid(version) !== version) throw new TypeError(name + " runtime.version must be an exact npm version");
  return version;
}

export function unavailable(name: string, message: string): EvaluatorError {
  return new EvaluatorError("ENV_RUNTIME_INSTALL_FAILED", name + ": " + message);
}

export async function fileInfo(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code))) return undefined;
    throw error;
  }
}

export async function readPackage(directory: string) {
  const path = join(directory, "package.json");
  if (!(await fileInfo(path))?.isFile()) return undefined;
  return expectRecord(JSON.parse(await readFile(path, "utf8")), "runtime package.json");
}

export async function pathEntries(names: readonly string[], env: NodeJS.ProcessEnv): Promise<string[]> {
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
  const extensions = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat", ".ps1"] : [""];
  const candidates = [];
  for (const directory of path.split(delimiter).filter(Boolean)) {
    for (const name of names) {
      for (const extension of extensions) {
        const candidate = resolve(directory.replace(/^"|"$/gu, ""), name + extension);
        const info = await fileInfo(candidate);
        if (info?.isFile() || info?.isSymbolicLink()) candidates.push(candidate);
      }
    }
  }
  return candidates;
}

export async function packageRoot(entry: string, name: string): Promise<string | undefined> {
  const resolved = await realpath(entry);
  let directory = dirname(resolved);
  while (directory !== dirname(directory)) {
    if ((await readPackage(directory))?.name === name) return directory;
    const adjacent = join(directory, "node_modules", name);
    if ((await readPackage(adjacent))?.name === name) return adjacent;
    if (basename(directory) === "bin") {
      const global = join(dirname(directory), "lib", "node_modules", name);
      if ((await readPackage(global))?.name === name) return global;
    }
    directory = dirname(directory);
  }
}

export async function binaryPlatform(path: string): Promise<string | undefined> {
  const handle = await open(path, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64), 0, 64, 0);
    if (bytesRead >= 20 && buffer.readUInt32BE(0) === 0x7f454c46) {
      const machine = buffer[5] === 2 ? buffer.readUInt16BE(18) : buffer.readUInt16LE(18);
      return buffer[4] === 2 && machine === 0x3e ? "linux/amd64" : buffer[4] === 2 && machine === 0xb7 ? "linux/arm64" : "linux/unsupported";
    }
    if (bytesRead >= 64 && buffer.readUInt16BE(0) === 0x4d5a) {
      const offset = buffer.readUInt32LE(60);
      const header = await handle.read(Buffer.alloc(6), 0, 6, offset);
      if (header.bytesRead !== 6 || header.buffer.readUInt32LE(0) !== 0x4550) return undefined;
      const machine = header.buffer.readUInt16LE(4);
      return machine === 0x8664 ? "win32/amd64" : machine === 0xaa64 ? "win32/arm64" : "win32/unsupported";
    }
    if (bytesRead >= 8 && [0xfeedfacf, 0xcffaedfe].includes(buffer.readUInt32BE(0))) {
      const cpu = buffer.readUInt32BE(0) === 0xfeedfacf ? buffer.readUInt32BE(4) : buffer.readUInt32LE(4);
      return cpu === 0x01000007 ? "darwin/amd64" : cpu === 0x0100000c ? "darwin/arm64" : "darwin/unsupported";
    }
  } finally { await handle.close(); }
}

export function assertBinaryPlatform(name: string, observed: string, environment: string, target?: ContainerPlatform): void {
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const expected = environment === "local" ? `${process.platform}/${arch}` : target;
  if ((expected && observed !== expected) || (environment === "docker" && !/^linux\/(?:amd64|arm64)$/u.test(observed)))
    throw unavailable(name, `artifact platform ${observed} is incompatible with ${expected ?? "Linux Docker"}; supply a compatible artifact or source checkout`);
}

const ignored = /^(?:\.git|\.hg|\.svn|node_modules|__pycache__|\.venv|\.cache|\.codex|\.claude|\.dsh|\.hermes|\.jiuwenswarm|\.local|\.pytest_cache|\.scratch|\.pnpm-store|\.evaluator-jiuwen-wheels)$/iu;
const sensitive = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|auth\.json|credentials(?:\.(?:json|ini|ya?ml|toml))?|id_(?:rsa|ed25519)(?:\..*)?)$|\.(?:pem|key|p12|pfx)$/iu;
const exec = promisify(execFile);

async function gitFiles(directory: string, signal: AbortSignal) {
  let dir = directory;
  while (!(await fileInfo(join(dir, ".git")))) {
    if (dirname(dir) === dir) return;
    dir = dirname(dir);
  }
  const list = async (args: string[]) => {
    const result = await exec("git", ["-C", directory, "ls-files", "-z", ...args, "--", "."], {
      env: runtimeProcessEnvironment({ GIT_OPTIONAL_LOCKS: "0" }), signal, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    });
    return result.stdout.split("\0").filter(Boolean);
  };
  const tracked = new Map<string, string>();
  for (const item of await list(["--stage"])) {
    const [meta] = item.split("\t", 1);
    if (!meta?.endsWith(" 0")) throw unavailable("Solver runtime", "resolve Git conflicts before staging");
    tracked.set(item.slice(meta.length + 1), meta.slice(0, 6));
  }
  const extra = await list(["--others", "--exclude-standard"]);
  if (dir !== directory && !tracked.size && !extra.length) return;
  return { tracked, names: [...tracked.keys(), ...extra].sort() };
}

export async function runtimeSourceFiles(
  root: string, target: string, signal: AbortSignal, kind: "checkout" | "package" | "snapshot" = "checkout",
  excludedPaths: readonly string[] = [],
): Promise<RuntimeInstallation["files"]> {
  return collectFiles(root, target, signal, kind, excludedPaths);
}

// Installed dependencies never enter an archive. Only expose a digest, so even
// package metadata containing a repository username stays on the local host.
export async function installedPackageDigest(root: string, signal: AbortSignal): Promise<string> {
  const files = await collectFiles(root, "installed", signal, "host", []);
  const inventory = await runtimeInventory({ id: "installed-package", files, commands: [], probes: [] }, "source", signal);
  return inventory.identity;
}

async function collectFiles(
  root: string, target: string, signal: AbortSignal, kind: "checkout" | "package" | "snapshot" | "host",
  excludedPaths: readonly string[],
): Promise<RuntimeInstallation["files"]> {
  const files: RuntimeInstallation["files"] = [];
  const base = await realpath(root);
  const inside = (actual: string) => {
    const path = relative(base, actual);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  };
  async function add(directory: string, prefix: string, name: string, mode?: string): Promise<void> {
    signal.throwIfAborted();
    runtimeRelativePath(name);
    const path = prefix + name;
    if (excludedPaths.some(p => path === p || path.startsWith(p + "/"))) return;
    const segments = name.split("/");
    if (segments.some(part => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|[. ]$|[<>?"*|\x00-\x1f]/iu.test(part)))
      throw unavailable("Solver runtime", "non-portable file name " + path);
    const src = join(directory, name);
    const info = await fileInfo(src);
    if (mode === "160000") {
      if (!info?.isDirectory() || !(await fileInfo(join(src, ".git"))) || !inside(await realpath(src)))
        throw unavailable("Solver runtime", "uninitialized or invalid submodule " + path);
      await visit(src, path + "/", true);
      return;
    }
    if (!info) return; // A tracked deletion is absent in the working tree.
    if (mode && sensitive.test(basename(name)) && segments.some(part => ignored.test(part)))
      throw unavailable("Solver runtime", "sensitive tracked file " + path);
    if (segments.some(part => ignored.test(part))) return;
    if (kind !== "snapshot" && !mode && !prefix && /^(?:sessions?|logs)$/iu.test(segments[0] ?? "") && !name.includes("/")) return;
    const resolved = await realpath(src);
    if (!inside(resolved)) throw unavailable("Solver runtime", "snapshot link escapes project: " + path);
    const actual = info.isSymbolicLink() ? await lstat(resolved) : info;
    if (actual.isDirectory() && !info.isSymbolicLink() && !mode) {
      await visit(src, path + "/", false);
      return;
    }
    if (!actual.isFile()) throw unavailable("Solver runtime", "unsupported snapshot entry " + path);
    const file = basename(resolved);
    if (kind !== "host" && /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|uv\.lock|bun\.lock)$/iu.test(file) &&
      /https?:\/\/[^/\s"]+@|[?&](?:token|password|access_token)=/iu.test(await readFile(resolved, { encoding: "utf8", signal })))
      throw unavailable("Solver runtime", "credential-bearing dependency input " + path);
    if (sensitive.test(file) || sensitive.test(basename(name))) {
      if (!mode && kind !== "snapshot" && file !== ".npmrc") return;
      // Repositories commonly track npm build settings and empty example templates.
      const config = /^(?:\.npmrc|\.env\.(?:example|sample|template))$/iu.test(file);
      if (!config || /_auth|password|token|api[_-]?key|:\/\/[^/\s]+@/iu.test(await readFile(resolved, "utf8")))
        throw unavailable("Solver runtime", "sensitive tracked file " + path);
    }
    files.push({ source: resolved, target: target + "/" + path,
      ...(mode === "100755" && process.platform === "win32" ? { executable: true } : {}) });
  }
  async function visit(directory: string, prefix: string, useGit: boolean): Promise<void> {
    signal.throwIfAborted();
    const git = useGit ? await gitFiles(directory, signal) : undefined;
    if (git) {
      for (const name of git.names) await add(directory, prefix, name, git.tracked.get(name));
    } else {
      for (const name of (await readdir(directory)).sort()) await add(directory, prefix, name);
    }
  }
  await visit(base, "", kind === "checkout");
  if (!files.length) throw unavailable("Solver runtime", "snapshot contains no files");
  return files;
}
