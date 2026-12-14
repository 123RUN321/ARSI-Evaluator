import { join } from "node:path";
import { existsSync } from "node:fs";

export async function buildCheckout({ checkout, run, pnpm, childEnv }) {
  childEnv.QWEN_SKIP_PREPARE = "1";
  if (existsSync(join(checkout, "pnpm-lock.yaml"))) await pnpm(["install", "--frozen-lockfile"]);
  else run("npm", ["ci", "--no-audit", "--no-fund"], checkout);
  delete childEnv.QWEN_SKIP_PREPARE;
  run("npm", ["run", "build"], checkout);
  run("npm", ["run", "bundle"], checkout);
  return { entry: "source/dist/cli.js", native: false };
}
