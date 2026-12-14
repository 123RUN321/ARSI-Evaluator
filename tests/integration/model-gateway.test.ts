import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { afterAll, expect, test } from "vitest";
import { loadConfig, loadSavedConfig } from "../../src/application/config.js";
import { inspectExperiment } from "../../src/application/inspection.js";
import { exportConfig } from "../../src/config/export.js";
import { solverBinding } from "../../src/core/policies/service-bindings.js";
import { parseRuntimeServices } from "../../src/infrastructure/ray/runtime-services.js";
import { completeJudge } from "../../src/infrastructure/models/judge.js";
import { createHarnessModel } from "../../src/runtimes/pi/model.js";
import { nativeCodeModel } from "../fixtures/native-code-model.js";

const directory = await mkdtemp(join(tmpdir(), "arsi-gateways-"));
afterAll(() => rm(directory, { recursive: true, force: true }));
const id = "codex/gpt-6.3-astra";
const endpoint = "http://127.0.0.1:3425/v1";
const secret = "fictional-gateway-test-secret";
const experiment = {
  gateways: { shared: { type: "magpie" } },
  services: { main: { gateway: "shared", model: id }, judge: { model: "grader", base_url: "https://example.org/v1", api_key: "${JUDGE}" } },
  benchmark: { name: "simpleqa", solver: { name: "codex", service: "main" }, config: { judgeService: "judge" } },
  environment: "local",
};

async function save(name: string, data: unknown) {
  const path = join(directory, name + ".yaml");
  await writeFile(path, JSON.stringify(data));
  return path;
}

test("inspect, export, saved resume and Ray wire preserve the local binding and separate judge", async () => {
  const file = await save("mixed", experiment);
  const { document, runtimeCredentials } = await inspectExperiment({ file, overrides: {}, env: {} });
  expect(runtimeCredentials).toBe(false);
  expect(document.gatewayBindings).toEqual({ main: { gateway: "shared", model: id, protocol: "openai-responses", endpoint } });
  const env = { JUDGE: secret };
  const config = await loadConfig(file, {}, env);
  expect(config.auths.main).toEqual({ value: "magpie-arsi-evaluator", reference: null });
  expect(config.auths.judge?.value).toBe(secret);
  const exported = await save("export", document.experiment);
  const saved = await save("saved", config.persisted);
  for (const path of [exported, saved]) expect(await readFile(path, "utf8")).not.toContain(secret);
  const reloaded = await loadSavedConfig(saved, env);
  for (const restored of [reloaded, await loadConfig(exported, {}, env),
    await loadConfig(await save("reexport", exportConfig(reloaded)), {}, env)]) {
    expect(restored.experiment).toEqual(config.experiment);
    expect(restored.auths).toEqual(config.auths);
  }
  const { model, auth } = solverBinding(config);
  expect(parseRuntimeServices({ services: { main: { model, auth } } }).main).toEqual({ model, auth });
});

test("the published playbook loads without a model API key or a running Magpie", async () => {
  const loaded = await loadConfig("playbook/gsm8k/gsm8k-magpie-codex.yaml", {}, { MAGPIE_MODEL: id });
  expect(loaded.experiment.run.maxTasks).toBe(1);
  expect(loaded.experiment.solver.name).toBe("codex");
  expect(solverBinding(loaded).model).toMatchObject({ name: id, endpoint, api: "openai-responses" });
});

test("remote gateway requires a reference and CLI overrides affect only the selected service", async () => {
  const file = await save("remote", { ...experiment,
    gateways: { shared: { type: "magpie", url: "https://gw.example.org", api_key: "${KEY}" } },
    services: { ...experiment.services, judge: { gateway: "shared", model: "grader" } } });
  await expect(loadConfig(file, {}, {})).rejects.toThrow(/missing environment variable KEY/);
  const env = { KEY: secret, OTHER: "override-key" };
  const loaded = await loadConfig(file, { model: "changed", endpoint, apiKeyEnv: "OTHER" }, env);
  expect(solverBinding(loaded)).toMatchObject({ model: { name: "changed", endpoint }, auth: { value: env.OTHER } });
  expect(loaded.experiment.services.judge?.endpoint).toBe("https://gw.example.org/v1");
  expect(loaded.auths.judge?.value).toBe(secret);
  expect(loaded.resolution?.origins["services.main.endpoint"]).toBe("CLI override");
  const published = exportConfig(loaded);
  expect(JSON.stringify(published)).not.toContain(secret);
  expect(JSON.stringify(published)).not.toContain(env.OTHER);
  expect((await loadConfig(await save("overrides", published), {}, env)).auths).toEqual(loaded.auths);
  const local = await save("override-local", experiment);
  await expect(loadConfig(local, { endpoint: "https://remote.example.org/v1" }, { JUDGE: secret })).rejects.toThrow(/requires api_key/);
});

test.each([
  ["openai-completions", "/v1/chat/completions"],
  ["openai-responses", "/v1/responses"],
  ["anthropic-messages", "/v1/messages"],
])("gateway %s streams tools and usage through the configured endpoint", async (api, path) => {
  const fixture = await nativeCodeModel("read");
  try {
    const file = await save(api, {
      gateways: { shared: { type: "magpie", url: new URL(fixture.endpoint).origin, api_key: "${KEY}" } },
      services: { default: { gateway: "shared", model: id, api } },
      benchmark: "gsm8k", environment: "local",
    });
    const loaded = await loadConfig(file, {}, { KEY: secret });
    const binding = solverBinding(loaded);
    const { runtime, model } = await createHarnessModel(binding.model, binding.auth);
    const result = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "read input", timestamp: 1 }],
      tools: [{ name: "read", description: "Read file", parameters: Type.Object({ path: Type.String() }) }],
    }, { apiKey: binding.auth.value, maxRetries: 0 });
    expect(fixture.routes).toEqual([{ pathname: path, credential: api === "anthropic-messages" ? secret : "Bearer " + secret }]);
    expect(fixture.requests[0]).toMatchObject({ model: id, stream: true });
    expect(result.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "read" }));
    expect(result.usage).toMatchObject({ input: 123, output: 7 });
    expect(JSON.stringify(loaded.persisted)).not.toContain(secret);
  } finally { await fixture.close(); }
}, 15000);

test("gateway authentication failure stays on the requested service and redacts the key", async () => {
  const routes: string[] = [];
  const server = createServer((request, response) => {
    routes.push(request.url ?? "");
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "unauthorized " + secret } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const host = server.address();
    if (!host || typeof host === "string") throw new Error("No gateway port");
    const file = await save("failure", {
      gateways: { shared: { type: "magpie", url: "http://127.0.0.1:" + host.port, api_key: "${KEY}" } },
      services: { default: { gateway: "shared", model: id, retry: { maxAttempts: 1 } },
        backup: { base_url: "http://127.0.0.1:" + host.port + "/backup", model: "other", api_key: "${OTHER}" } },
      benchmark: "gsm8k", environment: "local",
    });
    const binding = solverBinding(await loadConfig(file, {}, { KEY: secret, OTHER: "other-value" }));
    const result = completeJudge("example", binding.model, binding.auth, AbortSignal.timeout(5000));
    await expect(result).rejects.toThrow(/401|unauthorized|MODEL_AUTH_FAILED/i);
    await expect(result).rejects.not.toThrow(secret);
    expect(routes).toEqual(["/v1/chat/completions"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
