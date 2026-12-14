import { join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, copyFile, rm, readdir } from "node:fs/promises";

export async function buildCheckout({ root, checkout, win, run, metadata }) {
  const filename = "opencode" + (win ? ".exe" : "");
  const manifest = await metadata(checkout);
  const tool = /^bun@(\d+\.\d+\.\d+)/u.exec(manifest.packageManager ?? "")?.[1];
  if (!tool) throw Error("OpenCode checkout must declare a pinned Bun version in packageManager");
  const bun = args => run("npm", ["exec", "--yes", "--package=bun@" + tool, "--", "bun", ...args], checkout);
  bun(["install", "--frozen-lockfile"]);
  bun(["run", "./packages/opencode/script/build.ts", "--single"]);
  const dir = join(checkout, "packages/opencode/dist");
  const paths = (await readdir(dir)).map(name => join(dir, name, "bin", filename)).filter(existsSync);
  if (paths.length !== 1) throw Error("OpenCode build did not produce one native executable");
  await mkdir(join(root, "built"), { recursive: true });
  await copyFile(paths[0], join(root, "built", filename));
  await rm(checkout, { recursive: true, force: true });
  return { entry: `built/${filename}`, native: true };
}
