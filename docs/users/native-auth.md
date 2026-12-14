# Sign in with the official harness

[中文](native-auth.zh-CN.md) · [Configuration](config.md) · [Third-party gateways](gateways.md)

Pair a subscription with its official CLI. Check the provider's terms for the task, automation and execution environment. Login alone cannot establish model access or remaining quota. Magpie provides third-party forwarding. Check any reverse proxy and cross-harness restrictions separately.

## Choose a source

Run the commands you need. Login checks for compatible system credentials first, then managed credentials. When both are missing it starts the pinned CLI's sign-in flow.

```bash
arsi-evaluator auth status
arsi-evaluator auth status codex --json
arsi-evaluator login codex
arsi-evaluator login claudecode
arsi-evaluator login kimicode
arsi-evaluator login zcode
arsi-evaluator login codex --source managed
arsi-evaluator login zcode --source managed --environment docker
arsi-evaluator logout codex
```

Status distinguishes the installed CLI, pinned login CLI and credential source for each environment. `credentials-present` means the record matches the expected format. Status sends no inference request. Unknown plan, model access and quota are JSON `null`. Logout removes only the local managed directory under `~/.arsi-evaluator/auth/<harness>`. Use the provider's account controls for server-side revocation.

- **ChatGPT** uses the Codex ChatGPT `auth.json`. For an API-only or keychain-only login, use `login codex --source managed` for a separate file-backed sign-in.
- **Claude** Local accepts Claude OAuth from the official `.credentials.json`. For Docker, run [Claude Code setup-token](https://code.claude.com/docs/en/authentication) in a private interactive terminal. Supply the long-lived token as `CLAUDE_CODE_OAUTH_TOKEN` via a host secret manager. On Windows, run `login claudecode --source managed` with that variable set to store the token encrypted with user DPAPI, then unset it. Other platforms can use the host environment with default source selection. Keep tokens out of YAML, command arguments and scripts.
- **Kimi Coding Plan** uses the [Kimi Code device flow](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command). Only the default OAuth slot and device ID are reused. An isolated configuration selects the official provider.
- **GLM Coding Plan** supports only the individual mainland China BigModel account. If credentials are bound to an OS keychain and file path, log in separately. The Docker login command builds an isolated image from locked sources and mounts only the managed directory. Open the link from [ZCode](https://github.com/zai-org/ZCode/blob/b95ebaffeab641907b38652f45c1502bd762972d/apps/zcode-cli/packages/bootstrap/src/auth-login.ts). Its CLI polls for authorization without a published callback port. Login may create a project key. Protect both the encrypted file and its companion secret.

## Run one question

Set the indicated variable to an official model ID available on your plan. Evaluator preserves the ID. Each example selects at most one question.

The table lists the managed login versions (the `runtimeVersion` field in `auth status --json`). New evaluations resolve the latest release by default. To pin a release, set `benchmark.solver.config.runtime.version` to an exact version. Check `solverProvenance.harnessVersion` in `manifest.json` for the version used. Native authentication rejects custom paths and `runtime.source: local` to keep credentials away from arbitrary executables. You can still use `auth.source: system` to reuse an existing login.

| Harness | Login CLI | ID | GSM8K |
| --- | --- | --- | --- |
| `codex` | 0.167.0 | `CODEX_MODEL` | [Local](../../playbook/gsm8k/gsm8k-codex-native-local.yaml) · [Docker](../../playbook/gsm8k/gsm8k-codex-native-docker.yaml) |
| `claudecode` | 2.1.322 | `CLAUDE_MODEL` | [Local](../../playbook/gsm8k/gsm8k-claudecode-native-local.yaml) · [Docker](../../playbook/gsm8k/gsm8k-claudecode-native-docker.yaml) |
| `kimicode` | 2.7.0 | `KIMI_MODEL` | [Local](../../playbook/gsm8k/gsm8k-kimicode-native-local.yaml) · [Docker](../../playbook/gsm8k/gsm8k-kimicode-native-docker.yaml) |
| `zcode` | 0.17.1 | `GLM_MODEL` | [Local](../../playbook/gsm8k/gsm8k-zcode-native-local.yaml) · [Docker](../../playbook/gsm8k/gsm8k-zcode-native-docker.yaml) |

```yaml
services:
  default:
    auth: native
    model: ${CODEX_MODEL}
benchmark:
  name: gsm8k
  solver:
    name: codex
environment: local
run:
  maxTasks: 1
```

Pin the source with `auth: { mode: native, source: system }` or `auth: { mode: native, source: managed }`. Only the selected solver service can use native login. Give HTTP judges and verifiers separate direct or gateway services. Omit `gateway`, `api`, `provider`, `base_url` and `api_key` on the native service. Model name overrides are supported. Endpoint and credential overrides are rejected. Native mode rejects explicit request retries, all-tools-off and output limits for Codex, Kimi and ZCode, and context overrides for Kimi and ZCode.

```bash
arsi-evaluator inspect playbook/gsm8k/gsm8k-codex-native-local.yaml
arsi-evaluator run playbook/gsm8k/gsm8k-codex-native-local.yaml --dry-run
arsi-evaluator run playbook/gsm8k/gsm8k-codex-native-local.yaml
arsi-evaluator run playbook/gsm8k/gsm8k-codex-native-docker.yaml --allow-native-auth-in-docker
```

```ts
import { Evaluator, nativeAuthStatus } from "arsi-evaluator";

const status = await nativeAuthStatus("codex");
await new Evaluator().run({
  configPath: "playbook/gsm8k/gsm8k-codex-native-docker.yaml",
  allowNativeAuthInDocker: true,
});
```

## Docker authorization and troubleshooting

- Grant access only to trusted tasks on a local Docker bridge. The host must authorize each execution, including resume. YAML, exported configurations, Ray and remote Docker cannot grant access. Inspect, dry runs and warmup do not inject credentials. Use a task whose network policy permits the official provider.
- A private directory is staged through launcher stdin for each solve and removed before verification. Tasks, tools and plugins running as the same user could access credentials. Review the code, data, image and MCP servers. Local tasks need the same level of trust.
- Evaluator serializes credential use per harness. Refreshed copies are discarded. Sign in again with the corresponding CLI or `--source managed` after expiry. Check the source selector for a missing login. Wait out rate limits, check quota, and verify plan access and native model ID on rejection. Evaluator does not switch models or fall back to paid API credentials.
- Check the manifest for runtime version and source, and `agent/trajectory.json` for CLI events. Verify served model separately from requested model. Missing usage, first-token latency and cost remain unknown. Authentication failures have no valid score.
