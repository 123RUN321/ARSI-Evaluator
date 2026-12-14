import { expect, test, vi } from "vitest";
import { zcodeAuthorizationArgs } from "../../src/application/zcode-docker-login.js";
import { parseCommand } from "../../src/cli/commands.js";
import type { NativeSolverBinding } from "../../src/core/contracts/plugin.js";
import { subscription } from "../../src/runtimes/shared/subscription.js";

const signal = new AbortController().signal;
const release = vi.fn(async () => {});
const binding: NativeSolverBinding = {
  model: { name: "candidate", nativeAuth: { mode: "native" }, api: null, provider: null, endpoint: null },
  native: { source: "managed", acquire: vi.fn(async () => ({
    files: { "auth.json": "synthetic-token" }, secrets: ["synthetic-token"], release,
  })) },
};

test("CLI grants Docker access for a live run only", () => {
  expect(parseCommand(["login", "zcode", "--environment", "docker", "--source", "managed"])).toMatchObject({
    kind: "native-auth", harness: "zcode", environment: "docker", source: "managed",
  });
  expect(parseCommand(["auth", "status", "kimicode", "--json"])).toMatchObject({ action: "status", harness: "kimicode", json: true });
  expect(parseCommand(["logout", "claudecode"])).toMatchObject({ action: "logout", harness: "claudecode" });
  const command = ["run", "experiment.yaml", "--allow-native-auth-in-docker"];
  expect(parseCommand(command)).toHaveProperty("allowNativeAuthInDocker", true);
  expect(parseCommand([...command, "--dry-run"])).not.toHaveProperty("allowNativeAuthInDocker");
  const args = zcodeAuthorizationArgs("login", "pinned", "/managed/zcode");
  expect(args.slice(-3)).toEqual(["login", "bigmodel", "--no-browser"]);
  expect(args.filter(arg => arg.startsWith("type=bind"))).toEqual(["type=bind,source=/managed/zcode,target=/login"]);
  expect(args).not.toContain("-p");
  expect(args).toContain("--log-driver=none");
});

test("restricted task networks fail before acquiring credentials", async () => {
  vi.clearAllMocks();
  for (const solveNetwork of ["none", "model-api", "host"] as const) {
    await expect(subscription(binding, { workdir: "/task", solveNetwork,
      async start() { throw Error("unexpected process"); }, async dispose() {} }, "/state/test", signal))
      .rejects.toMatchObject({ code: "ENV_CAPABILITY_UNSUPPORTED" });
  }
  expect(binding.native.acquire).not.toHaveBeenCalled();
});

test.each([true, false])("cleanup after cancellation releases only after verification, confirmed=%s", async confirmed => {
  vi.clearAllMocks();
  const controller = new AbortController();
  const dispose = vi.fn(async () => {});
  const commands: unknown[] = [];
  const lease = await subscription(binding, {
    solveNetwork: "bridge", workdir: "/task", dispose,
    async start(command, active) {
      commands.push(command);
      active.throwIfAborted();
      expect(release).not.toHaveBeenCalled();
      if (!confirmed) throw Error("session lost");
      return { stdout: (async function* () {})(), stderr: (async function* () {})(),
        done: Promise.resolve({ code: 0, signal: null }), async stop() {} };
    },
  }, "/state/test", controller.signal);
  if (!lease) throw Error("missing subscription");
  controller.abort();
  if (confirmed) await lease.dispose();
  else await expect(lease.dispose()).rejects.toMatchObject({ code: "CLEANUP_FAILED" });
  expect(dispose).toHaveBeenCalledTimes(confirmed ? 0 : 1);
  expect(release).toHaveBeenCalledOnce();
  expect(JSON.stringify(commands)).not.toContain("synthetic-token");
});
