# 通过 Magpie 使用模型服务

如果只想让官方 Harness 使用自己的订阅，可选择[原生订阅登录](native-auth.zh-CN.md)，无需接入 Magpie。

> [English](gateways.md) | 中文

本指南中的网关由第三方工具 [Magpie](https://usemagpie.ai/docs/integrate) 提供，负责订阅登录、账户选择和请求转发。Evaluator 只调用配置的模型端点。同一实验可让多个服务共用网关，也可同时[直连模型 API](config.zh-CN.md)。

> [!WARNING]
> **订阅使用与反向代理风险**
>
> 建议优先在订阅厂商自己的 Harness 中通过官方方式登录，例如 [ChatGPT 订阅搭配 Codex](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)、[Claude 订阅搭配 Claude Code](https://code.claude.com/docs/en/legal-and-compliance)。
>
> 通过第三方网关将订阅请求转发给其他 Harness，可能违反厂商的使用条款，导致请求被拒或账户受限。即使选用原厂 Harness，经 Magpie 转发仍涉及第三方代理。评测前请确认订阅条款允许这种转发方式和自动化评测。授权范围不明确时，建议使用厂商支持的 API Key 直连。

## 在本机准备 Magpie

只有使用 Magpie 的实验需要这一步。Evaluator 不会自动安装或启动网关。已安装 Magpie 的用户可以直接检查订阅。

### 1. 下载并安装

Linux 和 macOS 使用 [Magpie 官方安装脚本](https://usemagpie.ai/install.sh)。`--tui` 在 Linux 上选择终端版，macOS 会安装应用及命令行入口。

```bash
curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui
export PATH="$HOME/.local/bin:$PATH"
```

Windows x64 在 PowerShell 中下载 [Magpie CLI](https://github.com/yetone/magpie-releases/releases/latest)。Windows ARM64 请将文件名中的 `amd64` 换成 `arm64`。

```powershell
$bin = Join-Path $HOME ".local\bin"
New-Item -ItemType Directory -Force -Path $bin | Out-Null
curl.exe -fSL https://github.com/yetone/magpie-releases/releases/latest/download/magpie-cli-windows-amd64.exe -o "$bin\magpie.exe"
$env:Path = "$bin;$env:Path"
```

以上 `PATH` 设置只对当前终端生效。新终端找不到 `magpie` 时，在该终端将用户目录下的 `.local/bin` 加入 `PATH`。

### 2. 添加 ChatGPT 订阅

先运行 `magpie accounts codex` 查看已识别的 ChatGPT 账户。若已有目标账户，直接进入下一步。要添加账户，执行以下命令，按 [Magpie 登录提示](https://usemagpie.ai/docs/start)完成浏览器授权。

```bash
magpie accounts add codex
magpie accounts codex
```

订阅登录由 Magpie 管理，无需将 ChatGPT 登录凭据写入实验 YAML。

### 3. 启动并检查网关

如果 Magpie 桌面应用已在运行并提供网关，直接检查连接。否则，在当前终端启动网关并保持终端开启。按 `Ctrl+C` 可停止前台进程。

```bash
magpie serve
```

另开一个终端，检查默认端口和模型列表。Windows PowerShell 请将以下两条命令中的 `curl` 换成 `curl.exe`。

```bash
curl -fsS http://127.0.0.1:3425/api/hello
curl -fsS http://127.0.0.1:3425/v1/models -H "Authorization: Bearer magpie-arsi-evaluator"
```

第一条应返回 `magpie` 和版本号。第二条返回网关模型列表，从中复制已获授权用于评测的完整模型 ID，保留 `codex/` 前缀和连字符。

## 本机运行一道 GSM8K

在第二个终端中设置 `MAGPIE_MODEL`，将示例值替换为刚复制的完整 ID。Bash 使用 `export MAGPIE_MODEL='codex/模型名'`，PowerShell 使用 `$env:MAGPIE_MODEL = 'codex/模型名'`。在仓库根目录运行[单题 Playbook](../../playbook/gsm8k/gsm8k-magpie-codex.yaml)。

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

`inspect` 的 `gatewayBindings` 列出服务对应的网关、请求模型、协议和最终地址。`--dry-run` 枚举数据集。只有正式运行会调用模型。检查和试运行成功仍需实际请求确认网关上游可用。

本机地址默认是 `http://127.0.0.1:3425`。回环地址可以省略密钥，Evaluator 会发送应用标识 `magpie-arsi-evaluator`，在 Magpie 的用量记录中可按 `arsi-evaluator` 查找。其他地址必须通过环境变量引用提供网关密钥。详见 [Magpie 集成文档](https://usemagpie.ai/docs/integrate)。

## 共用网关和独立裁判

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

`gateways.<名称>.url` 只填写 HTTP(S) 根地址和可选端口。引用网关的服务不能同时填写 `base_url`、`api_key` 或 `provider`。模型参数仍由各个服务单独设置，遵循 [Solver 限制](solvers.zh-CN.md)。

| 服务用途 | 缺省 api | 在根地址上请求的路径 |
| --- | --- | --- |
| Codex | `openai-responses` | `/v1/responses` |
| Claude Code | `anthropic-messages` | `/v1/messages` |
| SimpleAgent、其他 Solver 和单独的裁判服务 | `openai-completions` | `/v1/chat/completions` |

多协议 Solver 可显式指定 `services.<名称>.api`。每个服务只绑定一种协议。需要不同协议时，为同一个网关声明两个服务。CLI 的模型、端点和密钥覆盖仍只作用于选中的 Solver 服务。`--endpoint` 填写完整 API 基址，OpenAI 协议需要带 `/v1`。

## 连通性和结果核对

- 连接失败时检查 Magpie 是否运行，确认端口、协议和模型 ID。Docker 容器内的回环地址指向容器，宿主机地址映射也需要网关监听可达的接口。Ray 节点需要能访问所配置的网关。跨机器访问请配置受限的网关密钥，勿将个人登录文件复制到节点。
- 遇到 401 或 403 时检查网关密钥和模型权限。遇到 429 时检查订阅额度及并发限制。评测前确认套餐允许相应的使用方式。
- Evaluator 不主动切换服务。正式测评建议选固定模型并检查 Magpie 的路由与回退记录。报告中的模型名是请求值，实际服务型号以可核验的网关记录为准。订阅用量缺少账单时无法确定实际费用。
