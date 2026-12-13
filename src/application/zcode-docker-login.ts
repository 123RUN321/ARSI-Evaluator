import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ZCODE_ENTRY, zcodeRuntimeInstallation } from "../runtimes/zcode/runtime.js";

const exec = promisify(execFile);

// The locked CLI uses an HTTPS authorization URL and polls for confirmation.
// No browser callback listener, Docker port publication, or experiment image.
export function zcodeAuthorizationArgs(name: string, image: string, home: string): string[] {
  if (/[,\r\n"]/u.test(home)) throw new Error("Invalid Docker authentication directory");
  const uid = process.getuid?.();
  return ["run", "--rm", "--name", name, "--network", "bridge", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--log-driver=none", "--read-only", "--tmpfs", "/tmp:mode=1777",
    ...(uid === undefined ? [] : ["--user", uid + ":" + process.getgid?.()]),
    "--mount", "type=bind,source=" + home + ",target=/login", "--workdir", "/login",
    "-e", "HOME=/login", "-e", "ZCODE_DATA_BASE_DIR=/login",
    "-e", "ZCODE_CREDENTIAL_SECRET_FILE=/login/.zcode/v2/credential-secret",
    image, "node", "/opt/runtime/" + ZCODE_ENTRY, "login", "bigmodel", "--no-browser"];
}

export async function zcodeDockerLogin(home: string, signal: AbortSignal) {
  const context = await mkdtemp(join(tmpdir(), "arsi-login-"));
  const name = "arsi-login-" + randomUUID();
  try {
    const installation = await zcodeRuntimeInstallation(signal);
    for (const { source, target } of installation.files) {
      if (["package.json", "package-lock.json", "source-lock.json", "install.mjs"].includes(target))
        await copyFile(source, join(context, target));
    }
    await writeFile(join(context, "Dockerfile"), [
      "FROM node:24.22.1-bookworm",
      "WORKDIR /opt/runtime",
      "COPY . .",
      "RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && node install.mjs",
      "RUN node " + ZCODE_ENTRY + " --version",
    ].join("\n") + "\n");
    const built = await exec("docker", ["build", "--quiet", context], { windowsHide: true, signal });
    const image = built.stdout.trim();
    if (!/^sha256:[a-f0-9]{64}$/u.test(image)) throw new Error("Cannot identify the isolated ZCode login image");
    const args = zcodeAuthorizationArgs(name, image, home);
    const child = spawn("docker", args, { windowsHide: true, signal, stdio: "inherit" });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => code === 0 ? resolve() : reject(new Error("BigModel container login failed")));
      });
    } catch (error) {
      try { await exec("docker", ["rm", "-f", name], { windowsHide: true, timeout: 15000 }); }
      catch (cleanup) {
        if (!(cleanup instanceof Error && /No such container/iu.test(cleanup.message)))
          throw new Error("Check that the ZCode login container was removed: " + name, { cause: error });
      }
      throw error;
    }
  } finally {
    await rm(context, { recursive: true, force: true });
  }
}
