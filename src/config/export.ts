import type { JsonValue } from "../core/contracts/task.js";
import { LOCAL_MAGPIE_AUTH, type GatewayInput } from "./model-gateway.js";
import { assertJsonValue, expectRecord } from "../core/validation/input.js";
import { type LoadedConfig } from "./loaded.js";

/** Export only current public YAML. Saved execution metadata has a separate reader. */
export function exportConfig(config: LoadedConfig): JsonValue {
  if (config.publicExperiment) return structuredClone(config.publicExperiment);
  const effective = config.experiment;
  const saved = expectRecord(structuredClone(config.persisted), "saved configuration");
  const savedServices = expectRecord(saved.services, "saved services");
  const gateways: Record<string, GatewayInput> = Object.create(null);
  const reserved = new Set(Object.values(config.serviceGateways ?? {}));
  const services = Object.fromEntries(Object.entries(effective.services).map(([name, model]) => {
    const reference = expectRecord(savedServices[name], `services.${name}`).apiKey;
    const local = reference === LOCAL_MAGPIE_AUTH;
    const overridden = config.resolution?.origins[`services.${name}.endpoint`] === "CLI override" ||
      config.resolution?.origins[`services.${name}.apiKey`] === "CLI override";
    let gateway = overridden ? undefined : config.serviceGateways?.[name];
    if (local && !gateway) {
      gateway = name;
      while (reserved.has(gateway) || Object.hasOwn(gateways, gateway)) gateway += "_local";
    }
    if (gateway) {
      gateways[gateway] = { type: "magpie", url: new URL(model.endpoint ?? "").origin,
        ...(!local && typeof reference === "string" ? { api_key: reference } : {}) };
    }
    return [name, {
      model: model.name, ...(model.nativeAuth ? { auth: model.nativeAuth } : gateway ? { gateway } : { base_url: model.endpoint ?? "" }),
      ...(model.provider === null ? {} : { provider: model.provider }),
      ...(model.api === null ? {} : { api: model.api }),
      ...(gateway || reference === undefined ? {} : { api_key: reference === "[runtime-provided]" ? "${EVALUATOR_API_KEY}" : reference }),
      ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
      ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
      ...(model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] }),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(model.retry === undefined ? {} : { retry: model.retry }),
    }];
  }));
  const { solver: _solver, verifier: _verifier, network: _network, ...savedPublic } = saved;
  const output = {
    ...savedPublic, services, ...(Object.keys(gateways).length ? { gateways } : {}),
    ...(config.deployment === undefined ? {} : { deployment: config.deployment }),
    benchmark: { name: effective.benchmark.name,
      config: expectRecord(saved.benchmark, "saved benchmark").config,
      solver: saved.solver,
      ...(effective.verifier === undefined ? {} : { verifier: saved.verifier }),
    },
    metrics: saved.metrics,
  };
  assertJsonValue(output);
  return output;
}
