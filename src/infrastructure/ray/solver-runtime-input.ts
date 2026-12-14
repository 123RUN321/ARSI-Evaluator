import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request, type RequestOptions } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage } from "node:http";
import { c, t, x } from "tar";
import type { ConfigTransportLookup, SolverRuntimeBinding } from "../../core/contracts/config-transport.js";
import type { NetworkAccess } from "../../core/contracts/network.js";
import type { Selection } from "../../core/contracts/config.js";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import { acquireRuntimeLock } from "../runtime-installation/lock.js";
import { copyRuntimeInventory, runtimeInventory, runtimeRelativePath } from "../runtime-installation/install.js";

const maxArchive = 2 * 1024 ** 3;
const sha256 = /^[a-f0-9]{64}$/u;
const prefix = ".solver-runtime/";

export type RuntimePayload = { digest: string; file: string; entry: string; dispose(): Promise<void> };

export function parseRuntimeReference(value: unknown): { digest: string; entry: string } | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || !("digest" in value) || !("entry" in value) ||
    typeof value.digest !== "string" || !sha256.test(value.digest) || typeof value.entry !== "string" ||
    (value.entry !== "runtime" && !value.entry.startsWith("runtime/"))) throw new TypeError("Invalid solver runtime reference");
  return { digest: value.digest, entry: runtimeRelativePath(value.entry) };
}

export function solverRuntimeReference(selection: unknown): { digest: string; entry: string } | undefined {
  const config = selection && typeof selection === "object" && "config" in selection ? selection.config : undefined;
  const runtime = config && typeof config === "object" && "runtime" in config ? config.runtime : undefined;
  const path = runtime && typeof runtime === "object" && "path" in runtime ? runtime.path : undefined;
  if (typeof path !== "string" || !path.startsWith(prefix)) return undefined;
  const slash = path.indexOf("/", prefix.length);
  const digest = path.slice(prefix.length, slash);
  if (slash === -1 || !sha256.test(digest)) throw new TypeError("Invalid Ray solver runtime reference");
  const entry = runtimeRelativePath(path.slice(slash + 1));
  if (entry !== "runtime" && !entry.startsWith("runtime/")) throw new TypeError("Invalid Ray solver runtime entry");
  return { digest, entry };
}

export function projectSolverRuntime<T extends Selection>(selection: T, input: Pick<RuntimePayload, "digest" | "entry">): T {
  const runtime = selection.config.runtime;
  if (!runtime || typeof runtime !== "object" || !("path" in runtime)) return selection;
  return { ...selection, config: { ...selection.config, runtime: { ...runtime, path: input.entry } } };
}

function runtimeSelection(input: Pick<RuntimePayload, "digest" | "entry">) {
  return { path: `${prefix}${input.digest}/${input.entry}` };
}

export async function fileDigest(path: string, signal: AbortSignal): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) digest.update(chunk);
  return digest.digest("hex");
}

export async function stageSolverRuntime(selection: Selection, environment: string, directory: string,
  lookup: ConfigTransportLookup | undefined, signal: AbortSignal, network?: NetworkAccess, local = false): Promise<RuntimePayload | undefined> {
  const source = lookup?.("solver", selection.name)?.solverRuntimeInput;
  if (!source) return undefined;
  signal.throwIfAborted();
  const options = selection.config.runtime;
  if (local && environment === "local" && options && typeof options === "object" && "source" in options) return;
  const input = await source(selection.config, directory, signal, network, environment);
  if (!input) return undefined;
  try {
    if (!local && environment !== "docker") throw new TypeError("Ray solver source distribution requires the Docker environment");
    const stage = await mkdtemp(join(tmpdir(), "evaluator-ray-solver-"));
    const dispose = () => rm(stage, { recursive: true, force: true });
    try {
      const inventory = await runtimeInventory({ id: "ray-solver-input", files: input.files, commands: [], probes: [] }, "source", signal);
      const files = join(stage, "files");
      await copyRuntimeInventory(inventory, files, signal);
      const file = join(stage, "solver.tar.gz");
      const executables = new Set(inventory.files.filter(f => f.mode & 0o111).map(f => f.target));
      await pipeline(c({ cwd: files, gzip: true, portable: true, noMtime: true, strict: true,
        onWriteEntry(entry) {
          if (entry.stat && executables.has(entry.path)) entry.stat.mode |= 0o111;
        } },
        inventory.files.map(asset => asset.target)), createWriteStream(file, { mode: 0o600 }), { signal });
      if ((await lstat(file)).size > maxArchive) throw new Error("Solver runtime archive exceeds 2 GiB");
      return { file, entry: runtimeRelativePath(input.entry), digest: await fileDigest(file, signal), dispose };
    } catch (error) { await dispose(); throw error; }
  } finally { await input.dispose?.(); }
}

export function runtimeArchivePath(root: string, digest: string): string {
  if (!sha256.test(digest)) throw new TypeError("Invalid Ray solver archive digest");
  return join(root, `${digest}.tar.gz`);
}

export async function receiveRuntimeArchive(root: string, digest: string, stream: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<string> {
  const archive = runtimeArchivePath(root, digest);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.${digest}.${randomUUID()}.part`);
  const hash = createHash("sha256");
  let size = 0;
  try {
    await pipeline(stream, async function* (source) {
      for await (const chunk of source) {
        size += chunk.byteLength;
        if (size > maxArchive) throw new Error("Ray solver archive exceeds 2 GiB");
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal });
    if (hash.digest("hex") !== digest) throw new EvaluatorError("SOURCE_CHANGED", "Ray solver archive checksum mismatch");
    const release = await acquireRuntimeLock(archive + ".lock", signal);
    try { await rename(temporary, archive); }
    finally { await release(); }
    return archive;
  } finally { await rm(temporary, { force: true }); }
}

async function inspectArchive(file: string, signal: AbortSignal) {
  let total = 0;
  let invalid = false;
  const paths = new Set<string>();
  await t({ file, strict: true, onReadEntry(entry) {
    if (signal.aborted) invalid = true;
    if (entry.type !== "File" && entry.type !== "OldFile") invalid = true;
    try {
      const name = runtimeRelativePath(entry.path);
      const folded = name.toLowerCase();
      if (!name.startsWith("runtime/") || paths.has(folded) || paths.size >= 200_000) invalid = true;
      paths.add(folded);
      total += entry.size;
      if (total > 4 * 1024 ** 3) invalid = true;
    } catch { invalid = true; }
  } });
  signal.throwIfAborted();
  if (invalid || paths.size === 0) throw new Error("Invalid Ray solver archive inventory");
  for (const name of paths) {
    for (let index = name.indexOf("/"); index !== -1; index = name.indexOf("/", index + 1)) {
      if (paths.has(name.slice(0, index))) throw new Error("Overlapping files in Ray solver archive");
    }
  }
}

export async function materializeRuntimeArchive(root: string, digest: string, signal: AbortSignal,
  fetch: () => Promise<string>): Promise<string> {
  if (!sha256.test(digest)) throw new TypeError("Invalid Ray solver archive digest");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const destination = join(root, digest);
  const release = await acquireRuntimeLock(destination + ".lock", signal);
  try {
    if (await lstat(join(destination, ".ready")).then(info => info.isFile(), () => false)) {
      if (await readFile(join(destination, ".ready"), "utf8") !== digest)
        throw new EvaluatorError("SOURCE_CHANGED", "Cached runtime reference is invalid");
      return destination;
    }
    signal.throwIfAborted();
    const file = await fetch();
    if (await fileDigest(file, signal) !== digest) throw new EvaluatorError("SOURCE_CHANGED", "Ray solver archive checksum mismatch");
    await inspectArchive(file, signal);
    const stage = await mkdtemp(join(root, `.${digest}-`));
    try {
      await pipeline(createReadStream(file, { signal }), x({ cwd: stage, strict: true, noChmod: false }), { signal });
      signal.throwIfAborted();
      await writeFile(join(stage, ".ready"), digest, { flag: "wx", mode: 0o600 });
      await rename(stage, destination);
    } finally { await rm(stage, { recursive: true, force: true }); }
    return destination;
  } finally { await release(); }
}

export function solverArchiveRequest(url: URL, options: RequestOptions, signal: AbortSignal): {
  outgoing: ReturnType<typeof request>; response: Promise<IncomingMessage>;
} {
  signal.throwIfAborted();
  const response = Promise.withResolvers<IncomingMessage>();
  const outgoing = request(url, { ...options, signal }, incoming => {
    if (incoming.statusCode === 200) response.resolve(incoming);
    else {
      incoming.resume();
      response.reject(Object.assign(new Error(`Ray solver archive transfer failed (HTTP ${incoming.statusCode})`), { status: incoming.statusCode }));
    }
  });
  outgoing.once("error", response.reject);
  return { outgoing, response: response.promise };
}

export async function copyRuntimeArchive(source: string, root: string, digest: string, signal: AbortSignal): Promise<string> {
  return materializeRuntimeArchive(root, digest, signal, async () => {
    if (source !== runtimeArchivePath(dirname(source), digest)) throw new Error("Invalid solver archive path");
    return source;
  });
}

async function retainedReference(directory: string) {
  const record = await readFile(join(directory, "source.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (record === undefined) return undefined;
  const reference = solverRuntimeReference({ config: { runtime: JSON.parse(record) } });
  if (!reference) throw new TypeError("Invalid saved solver runtime reference");
  return reference;
}

export async function retainRunSolverRuntime(run: string, payload: RuntimePayload, signal: AbortSignal): Promise<string> {
  const directory = join(run, ".solver-runtime");
  const lock = await acquireRuntimeLock(join(directory, "source.lock"), signal);
  const archive = runtimeArchivePath(directory, payload.digest);
  try {
    const previous = await retainedReference(directory);
    if (previous) {
      if (previous.digest !== payload.digest || previous.entry !== payload.entry || await fileDigest(archive, signal) !== payload.digest)
        throw new EvaluatorError("SOURCE_CHANGED", "The selected solver runtime differs from the original run. Restore its inputs or start a new run.");
    } else {
      await receiveRuntimeArchive(directory, payload.digest, createReadStream(payload.file, { signal }), signal);
      const runtime = runtimeSelection(payload);
      const temporary = join(directory, `source.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(runtime), { flag: "wx", mode: 0o600 });
        await rename(temporary, join(directory, "source.json"));
      } finally { await rm(temporary, { force: true }); }
    }
    return archive;
  } finally { await lock(); }
}

export async function readRunSolverRuntime(run: string, signal: AbortSignal): Promise<SolverRuntimeBinding | undefined> {
  const directory = join(run, ".solver-runtime");
  const reference = await retainedReference(directory);
  if (!reference) return undefined;
  const file = runtimeArchivePath(directory, reference.digest);
  if (await fileDigest(file, signal) !== reference.digest) throw new EvaluatorError("SOURCE_CHANGED", "Retained runtime archive changed");
  const extracted = await copyRuntimeArchive(file, join(directory, "inputs"), reference.digest, signal);
  return { ...reference, file, path: join(extracted, reference.entry) };
}

export async function prepareRaySolverRuntime(selection: Selection, environment: string, directory: string,
  lookup: ConfigTransportLookup, signal: AbortSignal, resume?: string, network?: NetworkAccess, local = false) {
  const previous = resume === undefined ? undefined : await readRunSolverRuntime(resume, signal);
  const request = selection.config.runtime;
  const versionRequest = request && typeof request === "object" && "version" in request ? request : undefined;
  if (resume && !previous && (request === undefined || versionRequest?.version === "latest")) {
    // Older runs used bundled resources without an archive. Never replace a lost archive with today's latest.
    const manifest = JSON.parse(await readFile(join(resume, "manifest.json"), { encoding: "utf8", signal }));
    if (manifest.solverRuntime || versionRequest) throw new EvaluatorError("SOURCE_CHANGED", "Missing original solver runtime archive");
    return undefined;
  }
  if (previous && (request === undefined || versionRequest))
    return { binding: previous, dispose: async () => undefined };
  const payload = await stageSolverRuntime(selection, environment, directory, lookup, signal, network, local);
  if (!payload) {
    if (previous) throw new EvaluatorError("SOURCE_CHANGED", "Selected runtime source is unavailable");
    return undefined;
  }
  try {
    if (previous) {
      if (previous.digest !== payload.digest || previous.entry !== payload.entry)
        throw new EvaluatorError("SOURCE_CHANGED", "The selected solver runtime differs from the original run. Restore its inputs or start a new run.");
      return { binding: previous, dispose: payload.dispose };
    }
    const extracted = await materializeRuntimeArchive(join(dirname(payload.file), "inputs"), payload.digest, signal, async () => payload.file);
    return { binding: { digest: payload.digest, entry: payload.entry, file: payload.file, path: join(extracted, payload.entry) },
      dispose: payload.dispose };
  } catch (error) { await payload.dispose(); throw error; }
}
