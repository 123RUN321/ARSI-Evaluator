# 用官方 CLI 登录订阅

[English](native-auth.md) · [配置指南](config.zh-CN.md) · [第三方网关](gateways.zh-CN.md)

模型订阅与对应的官方 Harness 配对。请先确认订阅条款允许所选任务、自动化方式和运行环境。订阅登录成功不保证有权使用某个模型，也不代表额度充足。通过 Magpie 转发由第三方提供，请单独核实反向代理及跨 Harness 的授权范围。

## 选择登录来源

仅执行需要的命令。默认查找匹配的系统登录，再查找 Evaluator 管理的登录，两者均缺失时启动固定版 CLI 的授权流程。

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

`auth status` 区分系统 CLI 版本、独立登录使用的固定版本和两个环境可用的认证来源。`credentials-present` 表示发现格式匹配的材料。检查不发送推理请求，无法确认的套餐、权限和额度用 JSON 的 `null` 表示。`logout` 只删除本机 `~/.arsi-evaluator/auth/<harness>` 下的独立状态。需要撤销服务端授权时请使用厂商的账户管理入口。

- **ChatGPT** 使用 Codex 官方登录的 `auth.json`。检测到 API Key 登录或仅有系统密钥库时，请使用 `login codex --source managed` 建立文件型登录。
- **Claude** 在 Local 支持官方 `.credentials.json` 中的 Claude OAuth。Docker 使用 [Claude Code setup-token](https://code.claude.com/docs/en/authentication) 产生的长期令牌。将其通过安全的宿主机工具注入 `CLAUDE_CODE_OAUTH_TOKEN`。Windows 可在变量生效时执行 `login claudecode --source managed`，使用当前用户 DPAPI 加密保存，再清除变量。其他平台可使用环境变量配合默认来源。不要将令牌写入 YAML、命令参数或脚本。请在私有交互终端进行授权。
- **Kimi Coding Plan** 使用 [Kimi Code](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command) 的设备码登录。复用标准 OAuth 文件和设备标识，重新生成独立的官方 Provider 配置。仅支持默认官方登录槽。
- **智谱 GLM Coding Plan** 仅支持国内个人 BigModel。系统密钥库与文件路径绑定时，请单独登录。Docker 授权命令使用固定源码构建独立镜像，仅挂载受管目录。按 [ZCode 官方流程](https://github.com/zai-org/ZCode/blob/b95ebaffeab641907b38652f45c1502bd762972d/apps/zcode-cli/packages/bootstrap/src/auth-login.ts) 打开授权链接，CLI 轮询结果，无需映射回调端口。可能在账号中创建项目密钥。加密文件及配套密钥均需保密。

## 运行一题

将对应环境变量设为订阅允许的官方模型 ID，保留原始拼写。下表每份示例最多运行一题。

下表列出独立登录使用的版本，对应 `auth status --json` 的 `runtimeVersion`。新实验默认解析最新发行版，可通过 `benchmark.solver.config.runtime.version` 指定确切版本。实际执行版本见 `manifest.json` 的 `solverProvenance.harnessVersion`。为避免将凭据交给任意程序，原生认证禁止自定义运行时路径和 `runtime.source: local`。仍可用 `auth.source: system` 复用已有登录。

| Harness | 登录 CLI | ID | GSM8K |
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

可将 `auth: native` 改成 `auth: { mode: native, source: system }` 或 `auth: { mode: native, source: managed }` 来固定来源。仅限所选 Solver 服务。普通 Judge 和 Verifier 请另配直连或网关服务。同一服务禁止声明 `gateway`、`api`、`provider`、`base_url`、`api_key`。允许覆盖模型名，禁止覆盖端点或认证。原生模式不支持显式请求重试策略、Codex、Kimi 和 ZCode 的全工具禁用和输出上限，以及 Kimi 与 ZCode 的上下文覆盖。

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

## Docker 授权与排障

- 仅向可信本机 Docker 的 bridge 任务显式授权。授权由宿主机每次传入，续跑也需要。YAML、导出文件、Ray 和远端 Docker 均不能获得该权限。预热、检查和试运行不会注入登录信息。需要可访问官方服务的网络，不要为此放宽受限任务的网络策略。
- 每次求解单独创建认证目录，在验证前删除。凭据通过启动器标准输入传送。同一用户执行的任务、工具、插件或镜像仍可能接触认证材料。请先审查代码、数据、MCP 与镜像。Local 同样需要信任，尤其不能靠目录权限防御同一用户的任意代码。
- 同一 Harness 的 Evaluator 进程串行使用凭据。CLI 在临时副本上的刷新不会写回宿主。失效时用对应官方 CLI 或 `--source managed` 重新登录。固定来源不可用时请确认 YAML 与实际登录来源一致。限流时等待服务端窗口恢复，额度不足时核对账户。模型被拒绝时检查原生 ID 和套餐授权，Evaluator 不会改用 API Key 或其他模型。
- 在 manifest 中查看版本和实际认证来源，在任务的 `agent/trajectory.json` 中查看事件。请求模型和实际服务模型需要分别核验。没有返回的 usage、首 Token 耗时及计费无法推断。认证阶段失败的任务没有有效分数。
