# Use models through Magpie

To use a subscription with its own official CLI, choose [Native subscription login](native-auth.md) without Magpie.

> English | [中文](gateways.zh-CN.md)

The third-party tool [Magpie](https://usemagpie.ai/docs/integrate) provides the gateway in this guide and handles subscription sign-in, account selection and request forwarding. Evaluator calls the configured model endpoints. Services in one experiment can share a gateway and use [direct API connections](config.md) alongside it.

> [!WARNING]
> **Subscription terms and reverse proxy risks**
>
> We recommend using the provider's own harness and official sign-in flow, such as [Codex with a ChatGPT subscription](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan) or [Claude Code with a Claude subscription](https://code.claude.com/docs/en/legal-and-compliance).
>
> Routing subscription requests through a third-party gateway for use in another harness may violate the provider's terms and lead to rejected requests or account restrictions. Even with the provider's own harness, requests routed through Magpie still pass through a third-party proxy. Before running an evaluation, check that your plan permits both proxying and automated evaluation. If the scope of permission is unclear, use a direct API connection with a provider-supported API key.

## Set up Magpie locally

Only experiments using Magpie need this setup. Evaluator does not install or start the gateway. If Magpie is already installed, skip to the subscription check.

### 1. Download and install

On Linux and macOS, use the [official Magpie installer](https://usemagpie.ai/install.sh). The `--tui` option selects the terminal build on Linux. On macOS the script installs the app and its command-line entry point.

```bash
curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui
export PATH="$HOME/.local/bin:$PATH"
```

On Windows x64, download the [Magpie CLI](https://github.com/yetone/magpie-releases/releases/latest) in PowerShell. On Windows ARM64, replace `amd64` in the filename with `arm64`.

```powershell
$bin = Join-Path $HOME ".local\bin"
New-Item -ItemType Directory -Force -Path $bin | Out-Null
curl.exe -fSL https://github.com/yetone/magpie-releases/releases/latest/download/magpie-cli-windows-amd64.exe -o "$bin\magpie.exe"
$env:Path = "$bin;$env:Path"
```

These `PATH` changes apply to the current terminal only. If a new terminal cannot find `magpie`, add `.local/bin` under your home directory to its `PATH`.

### 2. Add a ChatGPT subscription

Run `magpie accounts codex` to see which ChatGPT accounts Magpie recognizes. If your account is listed, go to the next step. To add an account, run the following commands and follow [Magpie's sign-in instructions](https://usemagpie.ai/docs/start) to authorize access in your browser.

```bash
magpie accounts add codex
magpie accounts codex
```

Magpie manages subscription sign-in. Keep ChatGPT credentials out of the experiment YAML.

### 3. Start and check the gateway

If the Magpie desktop app is already serving the gateway, skip to the connection check. Otherwise, start the gateway and leave this terminal open. Press `Ctrl+C` to stop the foreground process.

```bash
magpie serve
```

Open another terminal to check the default port and the model catalog. In Windows PowerShell, replace `curl` with `curl.exe` in both commands.

```bash
curl -fsS http://127.0.0.1:3425/api/hello
curl -fsS http://127.0.0.1:3425/v1/models -H "Authorization: Bearer magpie-arsi-evaluator"
```

The first command should return `magpie` and its version. From the second response, copy the full ID of a model authorized for this workload, including the `codex/` prefix and hyphens.

## Run one GSM8K question locally

In the second terminal, set `MAGPIE_MODEL` to the ID you copied. Replace the placeholder in `export MAGPIE_MODEL='codex/model-name'` for Bash or `$env:MAGPIE_MODEL = 'codex/model-name'` for PowerShell. Run the [one-question playbook](../../playbook/gsm8k/gsm8k-magpie-codex.yaml) from the repository root.

```yaml
gateways:
  magpie:
    type: magpie

services:
  default:
    gateway: magpie
    model: ${MAGPIE_MODEL}

benchmark:
  name: gsm8k
  solver:
    name: codex

environment: local
run:
  maxTasks: 1
```

```bash
arsi-evaluator inspect playbook/gsm8k/gsm8k-magpie-codex.yaml
arsi-evaluator run playbook/gsm8k/gsm8k-magpie-codex.yaml --dry-run
arsi-evaluator run playbook/gsm8k/gsm8k-magpie-codex.yaml
```

Check the gateway, requested model, protocol and effective URL in the `gatewayBindings` section of `inspect`. The dry run enumerates tasks. Only a real run calls the model and can confirm upstream availability.

The default origin is `http://127.0.0.1:3425`. On loopback, omitting the key sends the application identifier `magpie-arsi-evaluator`. Look for `arsi-evaluator` in Magpie usage. Other hosts require a gateway key referenced through an environment variable. See [Magpie integration](https://usemagpie.ai/docs/integrate).

## Combine a gateway with a direct judge

```yaml
gateways:
  office:
    type: magpie
    url: https://gateway.example.org
    api_key: ${MAGPIE_KEY}

services:
  candidate:
    gateway: office
    model: ${MAGPIE_MODEL}
  judge:
    model: ${JUDGE_MODEL}
    base_url: ${JUDGE_ENDPOINT}
    api_key: ${JUDGE_API_KEY}

benchmark:
  name: simpleqa
  config:
    judgeService: judge
  solver:
    name: codex
    service: candidate

environment: local
```

Set `gateways.<name>.url` to an HTTP(S) origin with an optional port. Omit `base_url`, `api_key` and `provider` on services that reference a gateway. Other model options remain per service and follow [Solver constraints](solvers.md).

| Service role | Default api | Request path relative to the origin |
| --- | --- | --- |
| Codex | `openai-responses` | `/v1/responses` |
| Claude Code | `anthropic-messages` | `/v1/messages` |
| SimpleAgent, other solvers and separate judges | `openai-completions` | `/v1/chat/completions` |

For multi-protocol solvers, set `services.<name>.api` explicitly to select a protocol. Each service has one protocol. Declare two services referencing the same gateway for incompatible consumers. Model, endpoint and credential CLI overrides apply only to the selected solver service. Pass the full API base to `--endpoint`, including `/v1` for OpenAI protocols.

## Troubleshooting and attribution

- On connection failure, check the running gateway, port, protocol and model ID. Container loopback is local to the container. Host mappings require a reachable listener. Ray workers must be able to reach the configured gateway. Use scoped gateway keys for remote access and keep personal sign-in files off workers.
- Check credentials and model permissions for 401 or 403. Check subscription quota and concurrency limits for 429. Verify that the plan allows the intended workload.
- Evaluator keeps the selected service fixed. For comparisons, choose a specific model and check Magpie routing and fallback records. Reports identify the requested model. Verify the served model against gateway evidence. Subscription usage alone cannot establish actual cost.
