import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { loadConfig, loadSavedConfig } from "../../src/application/config.js";
import { inspectExperiment } from "../../src/application/inspection.js";
import { resolveNativeSolver } from "../../src/application/native-auth.js";
import { exportConfig } from "../../src/config/export.js";

const directory = await mkdtemp(join(tmpdir(), "arsi-native-config-"));
afterAll(() => rm(directory, { recursive: true, force: true }));
const model = "gpt-6.3-astra";
const base = {
  services: { default: { model, auth: "native" } },
  benchmark: { name: "gsm8k", solver: { name: "codex" } },
  environment: "local",
};

async function save(name: string, data: unknown) {
  const file = join(directory, name + ".yaml");
  await writeFile(file, JSON.stringify(data));
  return file;
}

test("native solver and HTTP judge round-trip without secrets or fake endpoints", async () => {
  const file = await save("mixed", {
    services: { main: { model, auth: { mode: "native", source: "managed" } },
      judge: { model: "grader", base_url: "https://example.org/v1", api_key: "${JUDGE}" } },
    benchmark: { name: "simpleqa", solver: { name: "codex", service: "main" }, config: { judgeService: "judge" } },
    environment: "local",
  });
  const env = { JUDGE: "fictional-judge-secret" };
  const { document } = await inspectExperiment({ file, overrides: {}, env: {} });
  expect(document.nativeBindings).toEqual({ main: { harness: "codex", model, source: "managed" } });
  const config = await loadConfig(file, {}, env);
  expect(config.auths.main).toBeUndefined();
  expect(config.auths.judge?.value).toBe(env.JUDGE);
  expect(config.experiment.services.main).toMatchObject({ endpoint: null, api: null, provider: null });
  expect(JSON.stringify([config.persisted, document])).not.toContain(env.JUDGE);
  const reloaded = await loadSavedConfig(await save("saved", config.persisted), env);
  for (const restored of [reloaded, await loadConfig(await save("export", exportConfig(reloaded)), {}, env)]) {
    expect(restored.experiment).toEqual(config.experiment);
    expect(restored.auths).toEqual(config.auths);
  }
});

test.each(["codex", "claudecode", "kimicode", "zcode"])("%s playbooks resolve without a login", async name => {
  const env = { CODEX_MODEL: model, CLAUDE_MODEL: model, KIMI_MODEL: model, GLM_MODEL: model };
  for (const environment of ["local", "docker"]) {
    const file = "playbook/gsm8k/gsm8k-" + name + "-native-" + environment + ".yaml";
    const config = await loadConfig(file, { model: "other/native" }, env);
    expect(config.experiment.services.default).toMatchObject({ name: "other/native", nativeAuth: { mode: "native" } });
    expect(config.experiment.run.maxTasks).toBe(1);
    expect(config.experiment.solver.name).toBe(name);
  }
});

test("native subscriptions accept release selection and reject arbitrary executables", async () => {
  const experiment = (runtime: unknown) => ({
    ...base, benchmark: { ...base.benchmark, solver: { name: "codex", config: { runtime } } },
  });
  for (const version of ["latest", "0.177.3"]) {
    const config = await loadConfig(await save("release", experiment({ version })), {}, {});
    expect(config.experiment.solver.config.runtime).toEqual({ version });
    const restored = await loadSavedConfig(await save("resume", config.persisted), {});
    expect(restored.experiment).toEqual(config.experiment);
  }
  for (const runtime of [{ path: "./custom" }, { source: "local" }])
    await expect(loadConfig(await save("custom", experiment(runtime)), {}, {})).rejects.toThrow(/official CLI release/);
});

test("the host alone authorizes a local Docker daemon", async () => {
  const docker = { ...base, environment: "docker" };
  await expect(loadConfig(await save("escalate", { ...docker, allowNativeAuthInDocker: true }), {}, {})).rejects.toThrow();
  const { experiment } = await loadConfig(await save("docker", docker), {}, {});
  const service = experiment.services.default;
  if (!service) throw Error("missing service");
  const signal = new AbortController().signal;
  await expect(resolveNativeSolver(experiment, service, false, signal)).rejects.toThrow(/allow-native-auth-in-docker/);
  vi.stubEnv("DOCKER_HOST", "tcp://remote.invalid:2376");
  try {
    await expect(resolveNativeSolver(experiment, service, true, signal)).rejects.toThrow(/Remote Docker/);
    vi.stubEnv("DOCKER_HOST", "npipe:////remote-machine/pipe/docker_engine");
    await expect(resolveNativeSolver(experiment, service, true, signal)).rejects.toThrow(/Remote Docker/);
  } finally { vi.unstubAllEnvs(); }
});

test("reject endpoint overrides, conflicting settings, unsupported consumers and limits", async () => {
  const file = await save("base", base);
  for (const overrides of [{ endpoint: "https://invalid" }, { apiKey: "private-key" }, { apiKeyEnv: "KEY" }])
    await expect(loadConfig(file, overrides, {})).rejects.toThrow(/native/i);
  for (const key of ["gateway", "base_url", "provider", "api", "api_key"])
    await expect(loadConfig(await save(key, { ...base, services: { default: { ...base.services.default, [key]: "conflict" } } }), {}, {})).rejects.toThrow(/auth/);
  for (const override of [
    { benchmark: "gsm8k" },
    { benchmark: { ...base.benchmark, name: "simpleqa", config: { judgeService: "default" } } },
    { services: { default: { model, auth: { mode: "native", source: "arbitrary" } } } },
    { services: { default: { model, auth: "native", maxTokens: 1 } } },
  ]) await expect(loadConfig(await save("bad", { ...base, ...override }), {}, {})).rejects.toThrow(/native/i);
});
