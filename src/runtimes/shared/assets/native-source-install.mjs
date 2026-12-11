import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve, relative, isAbsolute, sep } from "node:path";
import { tmpdir } from "node:os";
import { selectedCli } from "./selected-cli.mjs";

const root = resolve(import.meta.dirname, "../../..");
const plan = JSON.parse(await readFile(join(root, "selection.json"), "utf8"));
const checkout = join(root, "source");
const win = process.platform === "win32";
const childEnv = { ...process.env, CI: "true", HUSKY: "0", NODE_USE_ENV_PROXY: "1" };

function run(command, args, cwd = root, options = {}) {
  const npmOnWindows = command === "npm" && win;
  const executable = npmOnWindows ? process.execPath : command;
  if (npmOnWindows) args = [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), ...args];
  const output = spawnSync(executable, args, { cwd, env: childEnv, stdio: "inherit", windowsHide: true, ...options });
  if (output.error) throw output.error;
  if (output.status !== 0) throw Error(`${plan.name}: ${command} failed (${output.status ?? output.signal})`);
  return output.stdout ?? "";
}

async function metadata(directory) {
  return JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
}

async function buildSelectedCheckout() {
  const { buildCheckout } = await import("./build-checkout.mjs");
  function pnpm(args) {
    return metadata(checkout).then(manifest => {
      const version = /^pnpm@(\d+\.\d+\.\d+)/u.exec(manifest.packageManager ?? "")?.[1];
      if (!version) throw Error("checkout must declare a pinned pnpm version");
      run("npm", ["exec", "--yes", "--package=pnpm@" + version, "--", "pnpm", ...args], checkout);
    });
  }
  return buildCheckout({ root, checkout, win, run, metadata, pnpm, childEnv });
}

async function checkedPath(base, path) {
  const actual = await realpath(path);
  const rel = relative(await realpath(base), actual);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw Error("selected CLI path escapes its snapshot");
  return actual;
}

async function buildCustom() {
  for (const command of plan.build) {
    const cwd = await checkedPath(checkout, join(checkout, command.cwd ?? "."));
    const executable = command.executable.includes("/")
      ? await checkedPath(checkout, join(cwd, command.executable)) : command.executable;
    if (executable === "pnpm" || executable === "bun") {
      const manager = (await metadata(checkout)).packageManager;
      const version = /^(pnpm|bun)@(\d+\.\d+\.\d+)/u.exec(manager ?? "");
      if (version?.[1] === executable) {
        run("npm", ["exec", "--yes", "--package=" + executable + "@" + version[2], "--", executable, ...command.args], cwd);
        continue;
      }
    }
    run(executable, command.args, cwd);
  }
}

async function verifyAcp(executable, args, env, cwd) {
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => reject(Error(plan.name + ": ACP initialization failed")));
      child.stdin.once("error", reject);
      let pending = "";
      child.stdout.setEncoding("utf8").on("data", chunk => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop();
        if (pending.length > 1_048_576) return reject(Error("ACP handshake response is too large"));
        for (const line of lines) {
          if (!line.trim()) continue;
          let message;
          try { message = JSON.parse(line); } catch (error) { reject(error); return; }
          if (message.id !== 1) continue;
          if (message.result?.protocolVersion !== 1 || !message.result?.agentCapabilities)
            reject(Error(plan.name + ": incompatible ACP initialize response"));
          else resolve();
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n");
    });
  } finally {
    clearTimeout(timeout);
    child.stdin.destroy();
    child.kill("SIGKILL");
  }
}

async function prepareOfficial() {
  const path = "node_modules/" + plan.npm;
  const manifest = await metadata(join(root, path));
  if (plan.postinstall && existsSync(join(root, path, plan.postinstall)))
    run(process.execPath, [join(root, path, plan.postinstall)]);
  if (plan.rebuild && existsSync(join(root, "node_modules", plan.rebuild)))
    run("npm", ["rebuild", plan.rebuild, "--no-audit", "--no-fund"]);
  if (existsSync(join(root, plan.entry)))
    return { entry: plan.entry, native: plan.nativeNpm === true };
  const entries = typeof manifest.bin === "string" ? [manifest.bin] : Object.values(manifest.bin ?? {});
  if (entries.length === 1 && typeof entries[0] === "string") {
    const entry = entries[0].replace(/^\.\//u, "");
    if (!entry.split("/").some(part => !part || part === ".." || /[\\:]/u.test(part)))
      return { entry: `${path}/${entry}`, native: !/\.[cm]?js$/u.test(entry) };
  }
  throw Error(`${plan.name}: published version has no supported CLI entry; provide a compatible artifact`);
}

if (process.argv[2] === "prepare") {
  let launch;
  if (plan.kind === "checkout") launch = await buildSelectedCheckout();
  else if (plan.kind === "official") launch = await prepareOfficial();
  else {
    if (plan.kind === "custom") {
      const home = await mkdtemp(join(tmpdir(), "evaluator-build-"));
      const original = { ...childEnv };
      try {
        Object.assign(childEnv, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home });
        await buildCustom();
      } finally {
        for (const key of Object.keys(childEnv)) if (!(key in original)) delete childEnv[key];
        Object.assign(childEnv, original);
        await rm(home, { recursive: true, force: true });
      }
    }
    if (plan.rebuild && existsSync(join(root, "candidate/node_modules", plan.rebuild)))
      run("npm", ["rebuild", plan.rebuild, "--no-audit", "--no-fund"], join(root, "candidate"));
    launch = { entry: plan.entry, native: plan.native === true, args: plan.args, local: plan.kind === "local" };
    if (plan.bundledPlatform && !win) {
      for (const dependency of await readdir(join(root, "candidate/node_modules/@openai"))) {
        const vendor = join(root, "candidate/node_modules/@openai", dependency, "vendor");
        for (const triple of await readdir(vendor)) {
          const bin = join(vendor, triple, "bin");
          for (const executable of await readdir(bin)) await chmod(join(bin, executable), 0o755);
        }
      }
    }
  }
  const entry = launch.local ? launch.entry : join(root, launch.entry);
  if (!launch.local) await checkedPath(plan.kind === "custom" ? checkout : root, entry);
  if (!existsSync(entry)) throw Error(`${plan.name}: prepared runtime entry is missing`);
  if (launch.native && !launch.local) await chmod(entry, 0o755);
  if (!launch.local && plan.executableResources && !win) {
    for (const resource of plan.executableResources) {
      const path = join(dirname(entry), resource);
      if (existsSync(path)) await chmod(path, 0o755);
    }
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(entry)) hash.update(chunk);
  launch.sha256 = hash.digest("hex");
  if (plan.entryDigest && plan.entryDigest !== launch.sha256)
    throw Error("SOURCE_CHANGED: installed CLI changed before preparation");
  launch.version = plan.version;
  launch.platform = process.platform + "/" + process.arch;
  await writeFile(join(root, "selected-cli.json"), JSON.stringify(launch));
} else {
  const { executable, prefix } = selectedCli(root, "");
  const home = await mkdtemp(join(tmpdir(), "evaluator-cli-probe-"));
  const probe = plan.probe;
  try {
    const env = { ...childEnv, ...probe.env, HOME: home, USERPROFILE: home, CODEX_HOME: home, TRAE_HOME: home,
      XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, QWEN_HOME: home };
    const options = { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", timeout: 60_000, env };
    const version = run(executable, [...prefix, "--version"], home, options);
    if (!version.trim() || (plan.version && !version.trim().split(/\s+/u).includes(plan.version)))
      throw Error(plan.name + ": CLI version does not match the selected runtime");
    const help = run(executable, [...prefix, ...probe.args, "--help"], home, options);
    if (probe.flags.some(flag => !help.includes(flag))) throw Error(plan.name + ": CLI is missing required headless options");
    if (probe.acp) await verifyAcp(executable, [...prefix, ...probe.acp], env, home);
    if (probe.mcp) {
      try {
        const servers = JSON.parse(run(executable, [...prefix, "mcp", "list", "--json"], home, options));
        if (!Array.isArray(servers) || servers.some(server => typeof server?.name !== "string"))
          throw Error("mcp list did not return an array of named servers");
      } catch (error) {
        throw Error(plan.name + ": CLI does not support MCP discovery through mcp list --json", { cause: error });
      }
    }
  } finally { await rm(home, { recursive: true, force: true }); }
}
