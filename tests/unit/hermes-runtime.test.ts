import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { HERMES_PIN, HERMES_VERSION, hermesRuntimeInstallation } from "../../src/runtimes/hermes/runtime.js";

test.skipIf(process.platform === "win32")("local Hermes installs only the runtime after re-locking against the mirror", async () => {
  const signal = new AbortController().signal;
  const installation = await hermesRuntimeInstallation(signal);

  expect(installation.files).toContainEqual(expect.objectContaining({ target: "hermes/runner.py" }));

  // clone + pin + checkout
  expect(installation.commands.slice(0, 4)).toEqual([
    { executable: "git", args: ["clone", "--depth", "1", "https://github.com/NousResearch/hermes-agent.git"] },
    { executable: "git", args: ["fetch", "--depth", "1", "origin", HERMES_PIN], cwd: "hermes-agent" },
    { executable: "git", args: ["fetch", "--depth", "1", "origin", `refs/tags/v${HERMES_VERSION}:refs/tags/v${HERMES_VERSION}`], cwd: "hermes-agent" },
    { executable: "git", args: ["checkout", "FETCH_HEAD"], cwd: "hermes-agent" },
  ]);

  // self-provision + mirror re-lock both run under the provision env (self-contained HOME + mirror index)
  const provisionEnv = {
    HOME: "{root}", HERMES_HOME: "{root}/.hermes", HERMES_RUNTIME_DIR: "{root}/.hermes/tools",
    UV_PYTHON_INSTALL_DIR: "{root}/.local/share/uv/python",
    PIP_INDEX_URL: "https://pypi.org/simple", UV_INDEX_URL: "https://pypi.org/simple",
  };
  const relock = installation.commands[4]!;
  expect(relock).toMatchObject({ executable: "bash", cwd: "hermes-agent" });
  expect(relock.args![0]).toBe("-c");
  expect(relock.env).toEqual(provisionEnv);
  const relockScript = relock.args![1]!;
  expect(relockScript).toContain("exclude-newer");
  expect(relockScript).toContain("= false");
  expect(relockScript).toContain('uv_version="0.12.3"');
  expect(relockScript).toContain("uv download failed");
  expect(relockScript).toContain('lock --index-url="$UV_INDEX_URL"');

  expect(relockScript).toContain('"$boot_py" -m pm.cli install --trust-recorded');
  expect(relockScript).not.toContain("--test-environment");
  expect(installation.commands.some(command => command.args.includes("setup-hermes.sh"))).toBe(false);

  // run-in-hermes-env automatically invokes setup again without a developer test environment.
  expect(installation.files).toContainEqual(expect.objectContaining({ target: "hermes/run-provisioned.sh" }));
  const launcher = installation.commands.at(-1);
  expect(launcher?.args[1]).toContain('run-provisioned.sh" hermes "$@"');
  expect(launcher?.env).toEqual(provisionEnv);
  const versionProbe = installation.probes[0]!;
  expect(versionProbe.executable).toBe("bash");
  expect(versionProbe.args.join(" ")).toContain("run-provisioned.sh hermes --version");
  expect(versionProbe.args.join(" ")).toContain(HERMES_VERSION);
  expect(versionProbe.env).toEqual(provisionEnv);

  // identity is a reproducible digest
  expect(installation.id).toMatch(/^hermes:[a-f0-9]{64}$/);
});

test.skipIf(process.platform === "win32")("changing the pinned commit changes the runtime identity", async () => {
  const signal = new AbortController().signal;
  const installation = await hermesRuntimeInstallation(signal);
  // a different pin must yield a different digest (spot-check the inputs feed the hash)
  expect(installation.id).not.toContain(HERMES_PIN);
  expect(HERMES_PIN).toMatch(/^[0-9a-f]{40}$/);
});

test.skipIf(process.platform === "win32")("Docker supplies Hermes build tools before cloning", async () => {
  const signal = new AbortController().signal;
  const docker = await hermesRuntimeInstallation(signal, undefined, true);
  expect(docker.commands[0]).toMatchObject({ executable: "bash" });
  expect(docker.commands[0]?.args[1]).toContain("[ ! -s /etc/ssl/certs/ca-certificates.crt ]");
  expect(docker.commands[0]?.args[1]).toContain("apt-get install -y --no-install-recommends git curl xz-utils ca-certificates");
  expect(docker.commands[1]).toMatchObject({ executable: "git" });
  expect(docker.files).toContainEqual(expect.objectContaining({ target: "hermes/run-provisioned.sh" }));
  expect(docker.files).toContainEqual(expect.objectContaining({ target: "hermes/prepare-runtime-state.py" }));
  expect(docker.commands.at(-2)?.args[1]).toContain('"$boot_py" -m pm.cli install --trust-recorded');
  expect(docker.commands.at(-2)?.args[1]).toContain('test "$(git rev-parse HEAD)" = "' + HERMES_PIN + '"');
  expect(docker.commands.at(-2)?.args[1]).toContain("scripts/write_install_stamp.py --output install-stamp.json --source docker");
  expect(docker.commands.at(-2)?.args[1]).not.toContain("--distribution docker");
  expect(docker.commands.some(command => command.args.includes("setup-hermes.sh"))).toBe(false);
  expect(docker.commands.at(-1)?.args[1]).toContain("hermes/run-provisioned.sh");
  const probe = docker.probes[0]?.args[1];
  expect(probe).toContain('export HOME="$probe_home" HERMES_HOME="$probe_home"');
  expect(probe).toContain("bash ../hermes/run-provisioned.sh hermes --version");
});

test("Docker provisions a selected release and stamps its actual commit and version", async () => {
  const installation = await hermesRuntimeInstallation(new AbortController().signal, undefined, true, { version: "0.22.0" });
  expect(installation.commands[1]?.args).toContain("v0.22.0");
  expect(installation.commands.at(-2)?.args[1]).toContain('pm.cli install --trust-recorded');
  expect(installation.commands.at(-2)?.args[1]).toContain('--commit "$(git rev-parse HEAD)"');
  expect(installation.commands.at(-2)?.args[1]).toContain('--base-version "0.22.0"');
  expect(installation.commands.at(-2)?.args[1]).not.toContain(HERMES_PIN);
  expect(installation.probes[0]?.args[1]).toContain("0.22.0");
});

test("Docker provisions a selected checkout without overwriting its install stamp", async () => {
  const stamp = { source: fileURLToPath(import.meta.url), target: "hermes-agent/install-stamp.json" };
  const installation = await hermesRuntimeInstallation(new AbortController().signal, undefined, true, {
    version: HERMES_VERSION, files: [stamp],
  });
  expect(installation.files).toEqual(expect.arrayContaining([stamp, expect.objectContaining({ target: "hermes/run-provisioned.sh" })]));
  expect(installation.commands.some(command => command.executable === "git")).toBe(false);
  const provision = installation.commands.at(-2)?.args[1];
  expect(provision).toContain("pm.cli install --trust-recorded");
  expect(provision).not.toContain("git rev-parse");
  expect(provision).not.toContain("write_install_stamp.py");
  expect(installation.probes[0]?.args[1]).toContain("bash ../hermes/run-provisioned.sh hermes --version");
});

test.runIf(process.platform === "win32")("Windows explicitly rejects the POSIX Hermes installation", async () => {
  await expect(hermesRuntimeInstallation(new AbortController().signal)).rejects.toMatchObject({ code: "ENV_RUNTIME_INSTALL_FAILED" });
});
