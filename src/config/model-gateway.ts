import { expectNonEmptyString, expectRecord, rejectUnknown } from "../core/validation/input.js";

export type GatewayInput = {
  type: "magpie";
  url?: string;
  api_key?: string;
};

// Public marker for replaying a local gateway binding without serializing credentials.
export const LOCAL_MAGPIE_AUTH = "[magpie-local]";
export const MAGPIE_APP_ID = "magpie-arsi-evaluator";
const DEFAULT_URL = "http://127.0.0.1:3425";

export function gatewayUrl(value: string, path: string, localOnly: boolean): string {
  const url = URL.parse(value);
  if (!url || !/^https?:\/\/[^/?#\\\s]+\/?$/iu.test(value) || url.username || url.password || url.pathname !== "/") {
    throw new TypeError(`${path} must be an HTTP(S) gateway origin without credentials, path, query or fragment`);
  }
  if (localOnly && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new TypeError(`${path} requires api_key for a remote gateway`);
  }
  return url.origin;
}

export function parseGateways(value: unknown): Record<string, GatewayInput> {
  return Object.fromEntries(Object.entries(expectRecord(value, "gateways")).map(([name, raw]) => {
    const path = `gateways.${name}`;
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(name)) throw new TypeError(`${path} is not a valid gateway name`);
    const entry = expectRecord(raw, path);
    rejectUnknown(entry, ["type", "url", "api_key"], path);
    if (entry.type !== "magpie") throw new TypeError(`${path}.type must be magpie`);
    const key = entry.api_key;
    if (key !== undefined && (typeof key !== "string" || !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u.test(key))) {
      throw new TypeError(`${path}.api_key must reference an environment variable as \${NAME}`);
    }
    const url = entry.url === undefined ? DEFAULT_URL
      : gatewayUrl(expectNonEmptyString(entry.url, `${path}.url`), `${path}.url`, key === undefined);
    return [name, { type: entry.type, url, ...(key === undefined ? {} : { api_key: key }) } satisfies GatewayInput];
  }));
}

export function gatewayService(gateway: GatewayInput, path: string, solver: string | undefined, requested?: string) {
  const required = solver === "codex" ? "openai-responses"
    : solver === "claudecode" ? "anthropic-messages"
    : solver === "choice-logprobs" ? "openai-completions" : undefined;
  const api = requested ?? required ?? "openai-completions";
  if (!["openai-completions", "openai-responses", "anthropic-messages"].includes(api)) {
    throw new TypeError(`${path}.api is unsupported by ${gateway.type}`);
  }
  if (required && api !== required) {
    throw new TypeError(`${path}.api: ${solver} requires ${required}. Use separate services on the same gateway for incompatible protocols`);
  }
  const origin = gateway.url ?? DEFAULT_URL;
  return {
    endpoint: api === "anthropic-messages" ? origin : origin + "/v1",
    api,
    apiKey: gateway.api_key ?? LOCAL_MAGPIE_AUTH,
  };
}
