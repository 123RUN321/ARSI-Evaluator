import { expect, test } from "vitest";
import { parseUserConfig, resolveConfig, type UserConfig } from "../../src/config/public-experiment.js";
import { dockerHostModelEndpoint, parseModelEndpointPolicy } from "../../src/infrastructure/network/model-gateway.js";

const model = "codex/gpt-6.3-astra";
const base = {
  gateways: { shared: { type: "magpie" } },
  services: { default: { gateway: "shared", model } },
  benchmark: "gsm8k",
} satisfies UserConfig;

test.each([
  ["codex", "openai-responses", "/v1"],
  ["claudecode", "anthropic-messages", ""],
  ["simpleagent", "openai-completions", "/v1"],
  ["opencode", "openai-completions", "/v1"],
])("gateway protocol for %s follows the resolved solver", (solver, api, suffix) => {
  const result = resolveConfig("example.yaml", base, [{ role: "benchmark", id: "gsm8k",
    defaults: { benchmark: { solver } } }]);
  const endpoint = "http://127.0.0.1:3425" + suffix;
  expect(result.services.default).toEqual({ name: model, api, endpoint, provider: null });
  expect(result).not.toHaveProperty("gateways");
  expect(parseModelEndpointPolicy(dockerHostModelEndpoint(endpoint))).toEqual({
    origin: "http://host.docker.internal:3425", pathPrefix: suffix,
  });
});

test("a shared Python verifier cannot silently inherit the solver's incompatible protocol", () => {
  expect(() => resolveConfig("x", { ...base, benchmark: {
    name: "harbor", solver: "codex", verifier: { name: "harbor-python", service: "default" },
  } }, [])).toThrow(/separate services/);
});

test("one shared gateway can bind distinct protocols, models and budgets", () => {
  const config = parseUserConfig({ ...base,
    gateways: { shared: { type: "magpie", url: "https://proxy.example:1234/", api_key: "${PROXY}" } },
    services: { ...base.services, judge: { gateway: "shared", model: "other/id", maxTokens: 512 },
      extra: { gateway: "shared", model: "other/id", api: "anthropic-messages" } },
    benchmark: { name: "simpleqa", solver: "codex", config: { judgeService: "judge" } },
  });
  expect(resolveConfig("example.yaml", config, []).services).toMatchObject({
    default: { api: "openai-responses", endpoint: "https://proxy.example:1234/v1" },
    judge: { api: "openai-completions", endpoint: "https://proxy.example:1234/v1", maxTokens: 512 },
    extra: { api: "anthropic-messages", endpoint: "https://proxy.example:1234" },
  });
});

test.each([
  [{ gateway: "absent" }, /unknown gateway/],
  [{ base_url: "http://example.org" }, /combined with base_url/],
  [{ api_key: "${KEY}" }, /combined with api_key/],
  [{ provider: "openai" }, /combined with provider/],
  [{ api: "anthropic-messages" }, /codex requires openai-responses/],
  [{ api: "unsupported" }, /unsupported/],
] as const)("rejects incompatible service %j", (options, error) => {
  expect(() => resolveConfig("x", parseUserConfig({ ...base, benchmark: { name: "gsm8k", solver: "codex" },
    services: { default: { ...base.services.default, ...options } } }), [])).toThrow(error);
});

test.each([
  [{ type: "unknown" }, /type/],
  [{ url: "https://gateway.example" }, /requires api_key/],
  [{ url: "https://localhost.example" }, /requires api_key/],
  [{ url: "http://user:pass@localhost" }, /origin/],
  [{ url: "http://localhost:3425/v1" }, /origin/],
  [{ url: "http://localhost?token=secret" }, /origin/],
  [{ api_key: "plaintext" }, /environment variable/],
  [{ extra: true }, /unknown field/],
] as const)("rejects invalid gateway %j", (options, error) => {
  expect(() => parseUserConfig({ ...base, gateways: { shared: { ...base.gateways.shared, ...options } } })).toThrow(error);
});

test.each(["operator", "infer-engine"])("rejects gateways outside harness mode (%s)", mode => {
  expect(() => parseUserConfig({ ...base, mode })).toThrow(/gateways requires harness mode/);
});
