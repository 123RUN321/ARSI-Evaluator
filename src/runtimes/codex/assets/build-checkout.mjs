import { join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir, copyFile, rm, readdir } from "node:fs/promises";
import { homedir } from "node:os";

export async function buildCheckout({ root, checkout, win, run }) {
  const filename = "codex" + (win ? ".exe" : "");
  let cargo = "cargo";
  if (process.platform === "linux" && existsSync("/opt/evaluator/install-runtime.mjs")) {
    const bootstrap = join(root, "rustup-init.sh");
    run("curl", ["--proto", "=https", "--tlsv1.2", "-fsSL", "https://sh.rustup.rs", "-o", bootstrap]);
    run("sh", [bootstrap, "-y", "--profile", "minimal", "--default-toolchain", "none"]);
    await rm(bootstrap);
    cargo = join(homedir(), ".cargo/bin/cargo");
  }
  const workspace = join(checkout, "codex-rs");
  run(cargo, ["build", "--locked", "--release", "--bin", "codex"], workspace);
  await mkdir(join(root, "built"), { recursive: true });
  await copyFile(join(workspace, "target", "release", filename), join(root, "built", filename));
  await rm(checkout, { recursive: true, force: true });
  return { entry: `built/${filename}`, native: true };
}
