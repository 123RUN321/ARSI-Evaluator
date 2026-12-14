# 选择 Solver 和模型服务

选择 `services.<name>.auth: native` 时，Solver 使用官方登录，省略 `base_url`、`api_key`、`api`、`provider` 和 `gateway`。详见[原生订阅登录](native-auth.zh-CN.md)。

> [English](./solvers.md) | 中文

Benchmark 决定任务和评分，Solver 决定模型请求或 Agent 怎样执行。普通 Agent 任务可先用默认 SimpleAgent 跑通；MMLU 和 AgentX 使用各自的默认 Solver。修改后先做配置检查，并开始新的 run。

## 选择运行时来源

省略 `benchmark.solver.config.runtime` 或写 `runtime: { version: latest }`，新实验会在准备时查询最新发布版本。npm 包使用配置源的 `latest` 标签，可能指向 RC。TRAE 使用公开稳定版，ZCode 使用最新 GitHub Release 对应源码中的 CLI 版本，Hermes 使用最新 GitHub Release，DeepAgents 选择配置的 Python 索引中未撤回的最新稳定版 wheel。JiuwenSwarm 沿用配套的 Headless 工作区，Dify 使用远端服务。

`inspect` 离线显示 `latest`。`warmup` 和每次新 `run` 分别解析一次，可能选到不同版本。实验在 `manifest.json` 的 `solverProvenance` 中记录实际的 `harnessVersion` 或 `piSdkVersion`。Worker、续跑和补测复用原实验的归档，仍受下文的可复现性限制。发布源不可达、Bundle 版本范围不匹配或所需补丁不可用时，准备会失败。可通过 `--network` 配置网络，或像下面这样显式固定版本。

```yaml
benchmark:
  name: terminalbench
  solver:
    name: codex
    config:
      runtime:
        version: "0.166.0"
```

也可以将 `runtime` 替换为 `{ path: ./my-codex }` 或 `{ source: local }`。路径相对实验 YAML。已知布局的源码会重新构建。显式目录可以指向已构建的包，原生 CLI 也可提供兼容的二进制文件。`source: local` 在 Evaluator 进程所在机器上查找已安装的 Harness，再将实际文件用于求解。Docker 的二进制必须与任务平台兼容。从 Windows 或 macOS 提交 Linux Docker 评测时，可提供能够在 Docker 中构建的源码或 Linux 产物。

| Solver / Harness | 来源说明 |
| --- | --- |
| Codex、OpenCode、Qwen Code、ZCode | 支持各自识别的源码布局。Codex 用 Cargo，OpenCode 用 Bun，Qwen Code 用仓库的构建和 bundle 脚本，ZCode 用 pnpm 构建 CLI。 |
| Claude Code、CodeBuddy、Kimi Code、MiniMax Code | 可以指定 npm 精确版本、可识别的安装目录或 npm 包。依赖特定版本补丁的工具开关受校验约束。 |
| TRAE、ZCode | 正式版本必须有 Evaluator 能验证的发布记录。也可以提供带配套资源的产物。 |
| SimpleAgent、AgentBundle Pi | `runtime` 选择 Pi SDK。AgentBundle 继续按 Bundle 声明校验适配器版本。 |
| AgentBundle DSH、Hermes、DeepAgents、JiuwenSwarm | `config.path` 指向 Bundle，`config.runtime.path` 指向 Harness。DSH 支持 npm 包和工作区，Hermes 支持 release tag 和兼容 checkout，DeepAgents 支持 Python 项目和纯 Python wheel，JiuwenSwarm checkout 须提供 `jiuwenswarm-process` 及 Docker 安装所需配套 wheel。 |
| Dify、其他内置和远程 Solver | 使用对应服务或插件配置。自定义 Solver 通过 [Cordis patch](../development/external-plugins.md) 注册。 |

JiuwenSwarm 请用 `runtime.path` 或 `runtime.source: local` 选择带 headless 入口的 checkout。Local 环境使用该 checkout 通过 `uv sync` 准备的 Python 环境。当前没有可验证的 headless 发布物，因此 `runtime.version` 不适用于 JiuwenSwarm。`inspect` 显示 Python 发行版版本，例如 `0.2.5b1`，Bundle 按对应的兼容版本 `0.2.5` 校验。

运行 `arsi-evaluator inspect experiment.yaml`，查看 `solverRuntime` 的来源、布局、可读版本和目标平台。识别成功后运行 `arsi-evaluator warmup experiment.yaml`，在任务环境中准备并验证实际 CLI。在使用 Docker 的 Ray 或 Ray Jobs 实验中，Evaluator 会分发已解析的版本、依赖锁或宿主来源快照。

### 构建兼容的自定义 CLI

`version`、`path`、`source` 三选一。原生 CLI 的项目结构与官方仓库不同时，可以在 `runtime` 下与 `path` 同级声明 `entry`，已经构建好的项目可以省略 `build`。下面的项目在 `packageManager` 中固定了 pnpm 版本，入口兼容 Codex 协议。

```yaml
benchmark:
  name: terminalbench
  solver:
    name: codex
    config:
      runtime:
        path: ../my-code-agent
        build:
          - executable: pnpm
            args: ["install", "--frozen-lockfile"]
          - executable: pnpm
            args: ["build"]
        entry:
          executable: node
          args: ["dist/cli.js"]
```

每条构建命令指定程序、参数列表和可选的相对工作目录 `cwd`。JavaScript 入口使用 `node`，第一个参数是脚本相对路径。原生程序直接填写可执行文件的相对路径。目录和入口应位于快照内。构建使用目标环境中的执行权限，Local 在本机执行，Docker 需要可用的构建工具链。只对可信项目使用此功能。入口仍须通过所选 Solver 的协议检查。

Git 工作区按磁盘内容收集已跟踪文件和未被忽略的新增文件，包括 `src/session` 下的修改。请包含依赖锁、初始化子模块、移除认证文件，并把实验输出放在源码树外。原生 CLI 在 Local 下使用 `source: local` 直接调用本机安装。无法迁移依赖时，Docker 需要显式指定源码或目标平台的产物。

在 `manifest.json` 的 `solverProvenance` 中分别比较源码摘要 `runtimeSourceContent` 和依赖摘要 `runtimeDependencyContent`。`runtimeRecipeContent` 标识安装步骤、启动脚本和探针，`runtimeContent` 标识完整安装输入。使用自选入口安装的原生 CLI 还会在 `agent/solver-runtime.json` 记录目标平台和入口文件摘要。默认安装路径不保证有该文件。

`runtimeReproducibility: limited` 只支持本次单机实验，不能用于 Ray、续跑或补测。自定义 `build`、以解释器启动的自定义 `entry` 和直接使用本机安装都属于这一类。需要跨节点或补测时，请提供可迁移的原生二进制或适配器能识别的带锁发布包。补测应保留原运行的私有目录 `.solver-runtime`，其中可能包含源码。请勿将该目录作为公开报告分享。

Pi、DSH 和 JiuwenSwarm 只在 Local 支持 `source: local`。DeepAgents 和 Hermes 请使用 `path` 或支持的精确版本。Hermes、JiuwenSwarm 和 Local DeepAgents 暂按 `limited` 处理。Docker DeepAgents 在提交端使用 `uv pip compile` 为 Linux/amd64 和 Python 3.12 生成带哈希的依赖锁，提交端需安装 uv 并能访问相关 wheel。

## 控制工具和网页访问

在 `benchmark.solver.config` 中设置以下字段。省略字段或使用 `default` 保留原生行为。显式禁用优先于自动审批。

| 字段 | 可用值 | 实际行为 |
| --- | --- | --- |
| `tools` | `default`、`none` | `none` 关闭 Solver 内置工具，包括 WebSearch、WebFetch 和评测器自动补充的搜索。任务、项目或 Bundle 自行声明的 MCP 保留。再设 `mcp: disabled` 可同时关闭 MCP。只关闭 Codex Shell 可用 `shellTool: disabled`。 |
| `webSearch`、`webFetch` | `default`、`enabled`、`disabled` | 分别控制搜索和网页抓取。设置 `tools: none` 时两者均关闭。 |
| `subagent`、`mcp`、`skills` | `default`、`disabled` | 分别关闭委派、MCP 连接或技能加载。Codex 和 TRAE 向原生应用服务查询技能路径并逐项禁用。 |

### 各 Solver 支持的开关

所有行都接受六个字段，取值见上表。`支持` 表示该 Harness 可以控制此能力。网页列同时说明工具来自哪里；`原生无` 表示缺省没有对应工具，项目或 Bundle 扩展可以另外提供。

| Solver | `tools` | `webSearch` | `webFetch` | `subagent` | `mcp` | `skills` |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | 支持 | 原生或补充 MCP | 独立抓取用 MCP | 支持 | 支持 | 支持 |
| TRAE | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| Claude Code | 支持 | 原生 / 补充工具 | 支持 | 支持 | 支持 | 支持 |
| CodeBuddy | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| Qwen Code | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| Kimi Code | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| MiniMax Code | 支持 | 原生或补充 MCP | 支持 | 支持 | 支持 | 支持 |
| ZCode | 支持 | 补充 MCP | 支持 | 支持 | 支持 | 支持 |
| OpenCode | 支持 | 原生 Exa | 支持 | 支持 | 支持 | 支持 |
| SimpleAgent（无 Bundle） | 支持 | Pi / 补充工具 | 显式开启时提供直连抓取 | 原生无 | 支持 | 支持 |
| DSH (Bundle) | 支持 | 原生 / 补充工具 | 支持 | 支持 | 支持 | 支持 |
| Pi (Bundle) | 支持 | Pi / 补充工具 | 显式开启使用直连抓取 | Bundle 提供 | 支持 | 支持 |
| JiuwenSwarm (Bundle) | 支持 | 原生或补充 MCP | 按 Bundle 缺省 | 支持 | 支持 | 支持 |
| DeepAgents (Bundle) | 支持 | 评测器补充工具 | Bundle 或显式开启的补充抓取 | 支持 | 支持 | 支持 |

`tools: none` 可以和 `mcp: disabled` 或任一网页字段的 `disabled` 同用。它与 `webSearch: enabled`、`webFetch: enabled` 分别冲突，因为关闭内置工具也会关闭搜索和抓取。若要使用网页工具，省略 `tools`；若要只保留自行声明的 MCP，省略两个网页字段。

任务网络为 `none` 或 `model-api` 时，默认关闭 WebSearch 和 WebFetch，显式开启任一项会报配置错误。域名白名单允许抓取名单内的地址。当前公共搜索后端无法遵守相同名单，因此白名单任务默认关闭搜索，显式开启会报错。

local 中的文件和 Shell 操作使用当前操作系统用户的权限，可以写任务目录之外该用户有权写入的路径。Docker 保留指定的用户、挂载和网络策略。CodeBuddy 为主 Agent 和子 Agent 分别设置免审批。

网页工具优先使用 Harness 原生入口。若原生工具需要未配置的厂商凭据，Evaluator 支持补充工具的入口可继续求解，用户继续使用原有模型凭据和网页开关。可识别的原生工具调用失败时，Evaluator 在钩子或下一轮工具结果中补充证据。对于由上游执行、且没有可配对客户端结果的托管工具，Harness 或模型可以选择补充工具。

任务允许公开联网时，使用 Exa 的搜索和抓取分别调用公共 MCP 的 `web_search_exa` 和 `web_fetch_exa`，不使用模型 API Key。补充搜索必须返回结构化来源。抓取失败、回退和后端保存在轨迹或网页工具日志中。Pi 和 SimpleAgent 的补充抓取直连目标网站。域名白名单任务的补充抓取也使用直接 HTTP，并逐次校验重定向。详见[网页工具网络规则](network.zh-CN.md#网页工具网络规则)。

准备 Hermes 或 DeepAgents 时，可用 `--network network.yaml` 指定包源和代理。WSL local 使用宿主可达的代理，Docker 的 `build` 与 `runtime` 分别填写容器可达的地址。将本地模型网关的主机名列入 `noProxy`。详见[网络配置](network.zh-CN.md)。

网页开关控制模型可调用的网页工具。保留 Bash 时，命令能否联网由求解环境决定。MMLU-Pro 可在 Docker 中设置 `benchmark.config.solveNetwork: model-api`，让每个求解容器只访问模型 API。可直接使用 [MMLU-Pro Playbook](../../playbook/mmlu-pro/mmlu-pro-simpleagent.yaml)。


## 生成限额与附件

在 `benchmark.solver.config` 中填写正整数。`maxTokens` 限制一次模型回复的输出 token 数。`maxTurns` 限制主 Agent 在一次求解中的执行轮数，各 Harness 按自己的循环计数。`contextWindow` 设置 Harness 用于自动压缩的上下文容量。Harness 可以提前压缩，为下一次回复和摘要预留空间。

Solver 的 `maxTokens` 和 `contextWindow` 优先于当前服务的同名字段，省略则沿用服务配置。两处都省略时使用当前 Harness 和模型的默认配置。填写不支持的字段会报告 Harness 和字段名。AgentBundle 先读取 Bundle 确定实际 Harness，再检查限额。

```yaml
benchmark:
  solver:
    name: claudecode
    config:
      maxTokens: 8192
      maxTurns: 12
      contextWindow: 200000
```

下表记录锁定版本的 Docker 行为验收。通过表示模型端点收到指定输出上限或附件字节、主 Agent 在指定轮数停下，或小窗口实际压缩了历史。原生不支持表示当前 Harness 或 Bundle 入口拒绝该配置。本轮覆盖全部表格项。

| Solver / Harness | `maxTokens` | `maxTurns` | `contextWindow` 自动压缩 | 图片 | PDF 页图 | 原始 PDF |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | 原生不支持 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| TRAE CLI | 原生不支持 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| Claude Code | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| CodeBuddy | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| Qwen Code | 通过 | 通过 | 通过 | 通过 | 通过 | 通过（Chat Completions、Messages）；Responses 原生不支持 |
| Kimi Code | 通过 | 通过 | 通过 | 通过 | 通过 | 原生不支持 |
| MiniMax Code | 通过 | 通过 | 通过 | 通过 | 通过 | 原生不支持 |
| ZCode | 通过 | 原生不支持 | 通过 | 通过 | 通过 | 通过 |
| OpenCode | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 |
| SimpleAgent | 通过 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| DSH (AgentBundle) | 通过 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| Pi (AgentBundle) | 通过 | 原生不支持 | 通过 | 通过 | 通过 | 原生不支持 |
| JiuwenSwarm (AgentBundle) | 通过 | 通过 | 通过 | 通过 | 通过 | 原生不支持 |
| DeepAgents (AgentBundle) | 原生不支持 | 原生不支持 | 原生不支持 | 通过 | 通过 | 通过 |

MiniMax Code 0.7.8 的安装补丁在主 Agent 发起模型请求前检查 `maxTurns`。Docker 中分别设置 1 和 2 轮，200,000 和 36,000 token 窗口都严格执行该上限。小窗口下的自动摘要单独执行，最后一个允许轮次仍可正常给出答案。

Claude Code 的窗口范围是 100,000–1,000,000 token。Codex 和 TRAE 的 `exec` 支持设置上下文窗口和自动压缩阈值。ZCode 使用模型配置中的 `properties.contextWindow` 和 `optionSpecs.maxOutputTokens.max`。JiuwenSwarm 使用 `react.max_iterations`、模型请求的 `max_tokens` 和原生上下文引擎。DeepAgents 的模型、循环和摘要策略由 Bundle 的 Python 工厂决定，当前接口无法为任意图覆盖三项限额。

图片和 PDF 页图要求模型支持 `image`。页图模式会先把 PDF 渲染为图片；原始 PDF 要求模型支持 `pdf`，并接受该 Harness 使用的文件格式。上表的图片能力不包含音频和视频。[附件模式与示例](multimodal.zh-CN.md)

## 选哪一种 Solver

| Solver | 用途 | 额外准备 |
| --- | --- | --- |
| `simpleagent` | 内置 Pi Agent，普通质量题与需要工具/文件操作的任务 | 支持工具调用的模型 API；可选 Pi Bundle |
| `agentbundle` | 运行已打包的 DSH、deepagents、Hermes、Jiuwenswarm、pi 或 Dify Agent | 可读取且格式正确的 Bundle，满足对应 Harness 运行条件 |
| `codex` | 用 Codex CLI 处理文本、图片和 PDF 页图，执行命令和生成任务文件 | 支持流式 Responses API 和工具调用的模型服务 |
| `claudecode` | 用 Claude Code 处理文本、图片和 PDF，在本机和 Docker 中执行 Bash | 支持流式 Anthropic Messages API 和工具调用的模型服务 |
| `zcode` | 用 ZCode CLI 处理文本、图片和 PDF，在本机和 Docker 中执行 Bash | 支持流式 Chat Completions、Responses 或 Messages 和工具调用的模型服务 |
| `trae` | 用 TRAE CLI 2.0 处理文本、图片和 PDF 页图，执行 shell 命令 | 支持流式 Chat Completions、Responses 或 Messages 和工具调用的模型服务 |
| `codebuddy` | 用 CodeBuddy Code 处理文本、图片和 PDF，执行 shell 命令 | 支持流式 Chat Completions 或 Responses 和工具调用的模型服务 |
| `qwencode`、`kimicode`、`minimaxcode`、`opencode` | 使用对应的正式 Code CLI，处理文本、图片、PDF 页图与工具任务 | 支持流式 Chat Completions、Responses 或 Messages 的模型服务 |
| `agentx-replay` | 按 Trace 请求模型，测量服务性能 | AgentX 所需的流式 API、长上下文、tokenizer 和 Python 或 Docker |
| `choice-logprobs` | 直接请求单个输出位置的候选概率，供 MMLU 评分 | local 环境；模型服务必须实际返回 logprobs/top_logprobs；按需关闭思考 |

`simpleagent` 是框架通用默认值。AgentX Profile 自动选择 `agentx-replay`；MMLU Profile 自动选择 `choice-logprobs`。MMLU 不能仅靠 Agent 最后输出的字母评分，服务要求、候选缺失处理及 Chat 适配差异见[评分规则](reference/scoring.zh-CN.md#mmlu-概率评分与服务要求)。

每次选择一条求解路径。EnvironmentSession 表示运行接口和进程执行边界，不表示 Solver 插件代码被整体移动进容器；Harness 适配器负责读取输出并构造 `SolveResult`。评分仍由 Benchmark 执行，AgentX 的性能回放见[专项指南](benchmarks/agentx.zh-CN.md)。

## 模型服务与独立裁判

这是同时声明被测模型和 Judge 的完整两题示例：

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
  judge:
    model: ${JUDGE_NAME}
    base_url: ${JUDGE_ENDPOINT}
    api_key: ${JUDGE_API_KEY}
benchmark:
  name: simpleqa
  config:
    judgeService: judge
environment: local
run:
  maxTasks: 2
output:
  directory: ./results/simpleqa
```

按[快速上手](quick-start.zh-CN.md#3-设置模型变量)的方式设置六个环境变量，然后运行 `doctor` 和 `run`。把 `simpleqa` 换成 `healthbench` 即使用 HealthBench 的 Profile。

- `benchmark.solver.service` 选择求解服务；省略时优先用 `services.default`，否则使用唯一服务。多个非 default 服务必须明确选择。
- **SimpleQA/HealthBench** 用 `benchmark.config.judgeService` 选择裁判，不会自动把被测模型当作裁判。`init` 会为它们生成 judge 服务变量；想显式复用同一个服务，可填 `judgeService: default`。
- **Harbor/WorkBuddy** 的模型验证器使用 `benchmark.verifier.service`。Web 要求裁判，Office 的模型评分可选，详见[Harbor 指南](benchmarks/harbor.zh-CN.md)。这与记录型 Benchmark 的 `judgeService` 不是同一个配置入口。

`api` 缺省为 `openai-completions`。显式 `base_url` 使用 Chat Completions 时，Pi/SimpleAgent 和内置 Judge 在未给当前调用设置 `maxTokens` 时不发送客户端输出上限；填写正整数时才发送。其他 Provider 和外部 Harness 保留各自协议的配置规则。

如需限制当前服务回复，可以在该服务条目增加 `maxTokens: 8192`。模型请求重试使用 `services.<名称>.retry.maxAttempts`，耗尽后结束当前 Attempt，不自动从头求解。

## SimpleAgent（基于 Pi）

无 Bundle 的 SimpleAgent 提供补充搜索。显式设置 `webFetch: enabled` 后，Evaluator 提供按 URL 直接读取网页的工具，无需 Exa 或 MCP，并遵守任务网络策略。设置 `webSearch: disabled` 可以只开启抓取。单独关闭子 Agent 时，求解进度会说明默认没有委派工具。

`simpleagent` 是 Evaluator 内置的 Solver，使用 Pi SDK 执行 Agent 循环、模型请求与工具调用。不配置 Bundle 时，使用 Evaluator 默认的指令和工具即可运行；例如 `benchmark: gsm8k` 会选择默认 SimpleAgent，无需额外准备 Pi Bundle。

### 可选：加载 Pi Bundle

需要定制指令、技能、扩展或设置时，可以提供 Pi Bundle。修改为以下片段，保留原 services、environment 等字段：

```yaml
benchmark:
  name: gsm8k
  solver:
    name: simpleagent
    config:
      bundle:
        path: ${PI_BUNDLE_PATH}
```

路径指向已准备好的 Pi Bundle，不是任意源码目录。可用 `bundle.settings` 提供可序列化的 Pi 设置，框架在暂存副本中使用，不直接改原 Bundle。

Pi Bundle 的 `bundle.yaml` 必须声明 `extensionPolicy: run-v1`。每次求解在独立 Pi 进程内运行。加载扩展前，Evaluator 会把本次六项开关写入 `PI_BUNDLE_RUN_POLICY`。在激活函数内读取策略，再注册工具、连接 MCP、加载技能或创建子 Agent。子 Agent 应继承同一策略。

### 工具命令超时

工具命令另有超时，增加任务总预算不会自动让单条 shell 命令无限执行。需要调整时：

```yaml
benchmark:
  name: gsm8k
  solver:
    config:
      toolPolicy:
        shellTimeoutSeconds: 180
        shellMaxTimeoutSeconds: 600
```

两项都要填写，最大值不能小于默认值；该片段保留默认的 `simpleagent`。工具调用时实际超时不超过最大值。

## 使用 Codex

服务的 `reasoningEffort` 映射到 Codex 原生的 `model_reasoning_effort`。

Codex 保留 `exec` 入口。评测器通过进程内的本地 MCP 提供独立的 `web_fetch`，可在关闭搜索时读取网页正文。关闭抓取会同时撤下 Codex 自带的搜索和打开网页组合工具，此时由补充工具提供搜索并返回来源 URL。同时设置 `webSearch: enabled`、`webFetch: enabled` 和 `mcp: disabled` 时，只开放原生组合工具。模型服务决定该工具是否能打开网页正文。关闭 MCP 后，显式开启抓取也必须显式开启搜索。显式开启搜索且关闭抓取同样会在启动前报错。`tools: none` 同时移除补充搜索和抓取，自行声明的 MCP 仍按 `mcp` 开关执行。

`codex` 在本机或 Docker 的任务目录运行 Codex CLI。Evaluator 在首次准备时安装所选版本，认证来自所选模型服务。将以下配置保存为实验 YAML，设置 `CODEX_MODEL`、`CODEX_ENDPOINT` 和 `CODEX_API_KEY` 后运行。

```yaml
services:
  codex:
    model: ${CODEX_MODEL}
    base_url: ${CODEX_ENDPOINT}
    api: openai-responses
    api_key: ${CODEX_API_KEY}
benchmark:
  name: gsm8k
  solver:
    name: codex
    service: codex
environment: local
run:
  maxTasks: 1
output:
  directory: ./results/codex
```

- `base_url` 填 API 基址，例如 `https://api.openai.com/v1`，Codex 在该地址下请求 `/responses`。可用 `contextWindow` 指定自动压缩阈值。此 Solver 不支持服务字段 `maxTokens` 和 `retry`。
- Codex 在本机和 Docker 都使用 `danger-full-access` 和 `approval_policy="never"`。
- 使用图片或 `pages` 模式的 PDF 时，在模型服务中设置 `inputModalities: [text, image]`。Codex 会把两种附件都作为图片发送。每次 attempt 的 `agent/` 保存 Codex 事件、Evaluator 轨迹和 stderr。见[图片与 PDF 评测](multimodal.zh-CN.md)。

## 使用 Claude Code

服务中显式设置的 `reasoningEffort` 通过原生 `--effort` 设置主 Agent 的档位。CLI 根据模型支持的档位解析该选项，并按原生规则为子 Agent 和工具辅助请求选择档位。

当任务网络允许抓取时，Claude Code 默认向主 Agent 和子 Agent 开放原生 WebFetch，并设置 `skipWebFetchPreflight` 跳过 Anthropic 的域名安全名单查询。任务使用 `none`、`model-api` 网络，或配置 `webFetch: disabled`、`tools: none` 时，会移除 WebFetch。

Evaluator 在本机和 Docker 中安装所选版本的 Claude Code。保存以下实验配置，设置 `CLAUDE_MODEL`、`CLAUDE_ENDPOINT` 和 `CLAUDE_API_KEY` 后运行。

```yaml
services:
  claude:
    model: ${CLAUDE_MODEL}
    base_url: ${CLAUDE_ENDPOINT}
    api: anthropic-messages
    api_key: ${CLAUDE_API_KEY}
benchmark:
  name: gsm8k
  solver:
    name: claudecode
    service: claude
environment: local
run:
  maxTasks: 1
output:
  directory: ./results/claudecode
```

- `base_url` 填 API 基址。Claude Code 会在该地址下请求 `/v1/messages`，通过 `x-api-key` 传递认证。Anthropic 原生服务可填 `https://api.anthropic.com`，DeepSeek 兼容服务可填 `https://api.deepseek.com/anthropic`。
- Claude 启动时关闭自带沙箱。Docker 任务使用 `bypassPermissions`，并沿用容器配置的用户、挂载和网络。在本机以 Linux root 运行时使用 `dontAsk`。本机运行时，Read、Write、Edit 等原生文件工具只能访问任务工作区内的文件，符号链接也按解析后的路径检查。两种模式都遵守显式禁用的工具配置。Bash 按宿主机或容器进程的权限执行。Windows 需要安装 Git for Windows。如果 Claude Code 找不到 Git Bash，将 `CLAUDE_CODE_GIT_BASH_PATH` 设置为对应的 `bash.exe` 路径。
- Linux 运行时通过仅供当前 attempt 使用的本地转发器访问模型，Bash 启动时会清除转发凭据。
- 图片和 PDF 页图需要在模型服务的 `inputModalities` 声明 `image`。原生 PDF 需要声明 `pdf`，并使用接收 `document` 内容块的 Messages 服务。见[图片与 PDF 评测](multimodal.zh-CN.md)。
- `maxTokens` 同时设置 Claude Code 的输出预算和 Messages API 的 `max_tokens`。`contextWindow` 按服务支持的容量填写 100,000 到 1,000,000 token。设为 1,000,000 时，Evaluator 选择 Claude Code 的 `[1m]` 模式，CLI 在发出请求前会从模型名中去掉该后缀。此 Solver 不接受 `retry`。事件、轨迹和 stderr 保存在每次 attempt 的 `agent/` 目录。

## 使用 ZCode

ZCode 的自定义模型路由通过补充 MCP 提供搜索。`webSearch: enabled` 与 `mcp: disabled` 不能同时设置。关闭 MCP 时仍可独立使用原生 `WebFetch`。

Evaluator 在准备运行时时从解析到的 Git 提交构建 ZCode CLI。首次运行或预热需要访问 GitHub 和 npm registry，后续运行复用构建缓存。预热无需模型密钥。镜像源配置见[网络配置指南](network.zh-CN.md)。

```yaml
services:
  zcode:
    model: ${ZCODE_MODEL}
    base_url: ${ZCODE_ENDPOINT}
    api: openai-completions
    api_key: ${ZCODE_API_KEY}
benchmark:
  name: gsm8k
  solver:
    name: zcode
    service: zcode
environment: local
run:
  maxTasks: 1
  preparation:
    environmentTimeoutSeconds: 1800
    roundTimeoutSeconds: 1800
output:
  directory: ./results/zcode
```

示例给首次构建预留 30 分钟，可按网络情况调整。

`base_url` 使用接口基地址。Chat Completions 或 Responses 通常填写以 `/v1` 结尾的地址。还可设置 `api: openai-responses` 或 `api: anthropic-messages`。此 Solver 不接受服务字段 `retry`。

服务的 `reasoningEffort` 写入 ZCode 原生模型选择中的 `reasoningLevel`。ZCode 根据模型能力解析该档位，并按原生规则为 WebFetch、WebSearch 和后台辅助请求选择档位。

本机和 Docker 都开放 Bash。本机 Bash 具有宿主进程权限，只用于可信任务。Windows 下使用 Bash 工具需要安装 Git Bash。任务需要容器隔离时使用 Docker。

图片和 PDF 页图需要在模型服务的 `inputModalities` 声明 `image`。原生 PDF 需要声明 `pdf`，并使用接收 PDF 的模型服务。每次 attempt 在 `agent/` 下保存脱敏的会话事件、轨迹和 stderr。见[图片与 PDF 评测](multimodal.zh-CN.md)。

## 使用 TRAE CLI

当前 TRAE 版本通过原生 `model_reasoning_effort` 为 Chat Completions 设置档位。如需显式设置服务的 `reasoningEffort`，请使用 `api: openai-completions`。Responses 和 Messages 可省略该字段。

TRAE 的原生 WebFetch 可独立于 MCP 使用。原生搜索需要可用的认证；`mcp: disabled` 会移除评测器补充的搜索服务。

Evaluator 在 x64 Windows、WSL 和 Linux Docker 中下载并缓存所选版本的官方 `traecli`。首次运行或预热需要访问 TRAE 发布 CDN，预热无需模型密钥。下载代理使用现有的[网络配置](network.zh-CN.md)。

设置 `TRAE_MODEL`、`TRAE_ENDPOINT` 和 `TRAE_API_KEY` 后运行以下实验。

```yaml
services:
  trae:
    model: ${TRAE_MODEL}
    base_url: ${TRAE_ENDPOINT}
    api: openai-responses
    api_key: ${TRAE_API_KEY}
benchmark:
  name: gsm8k
  solver:
    name: trae
    service: trae
environment: local
run:
  maxTasks: 1
  preparation:
    environmentTimeoutSeconds: 900
    roundTimeoutSeconds: 900
output:
  directory: ./results/trae
```

- TRAE 按所选模型服务的 `api` 请求接口。在 `base_url` 后，`openai-completions` 拼接 `/chat/completions`，`openai-responses` 拼接 `/responses`，`anthropic-messages` 拼接 `/messages`。`base_url` 需要包含服务要求的 API 前缀，例如连接 LiteLLM 时包含 `/v1`。服务字段 `maxTokens` 和 `retry` 须省略。
- WSL 使用 Bash，Windows 原生使用 PowerShell。两者都使用 `danger-full-access`，审批设置为 `never`。
- 使用图片或 PDF `pages` 附件时，在服务中设置 `inputModalities: [text, image]`。PDF 使用页图模式。每次 attempt 在 `agent/` 下保存脱敏的会话事件、Evaluator 轨迹和 stderr。见[图片与 PDF 评测](multimodal.zh-CN.md)。

## 使用 CodeBuddy Code

服务中显式设置的 `reasoningEffort` 通过原生 `--effort` 设置主 Agent 的档位。CLI 根据模型支持的档位解析该选项，并按原生规则为子 Agent 和工具辅助请求选择档位。

2.183.0 使用锁定版本补丁，使 `skills: disabled` 同时关闭项目和插件技能。同一插件的 MCP 仍可在 `mcp` 缺省时运行。

Evaluator 在 x64 Windows、WSL 和 Linux Docker 中安装并缓存所选版本的 `@tencent-ai/codebuddy-code`。首次预热或运行使用配置的 npm registry，预热无需模型密钥。设置 `CODEBUDDY_MODEL`、`CODEBUDDY_ENDPOINT` 和 `CODEBUDDY_API_KEY` 后运行以下实验。

```yaml
services:
  codebuddy:
    model: ${CODEBUDDY_MODEL}
    base_url: ${CODEBUDDY_ENDPOINT}
    api: openai-completions
    api_key: ${CODEBUDDY_API_KEY}
    contextWindow: 200000  # 按所选模型服务的上下文容量填写。
benchmark:
  name: gsm8k
  solver:
    name: codebuddy
    service: codebuddy
    config:
      maxTurns: 2000
environment: local
run:
  maxTasks: 1
  preparation:
    environmentTimeoutSeconds: 900
    roundTimeoutSeconds: 900
output:
  directory: ./results/codebuddy
```

- `base_url` 填 API 基址，例如 `https://api.openai.com/v1`。也可选 `api: openai-responses`。`services.<名称>.contextWindow` 写入原生 `maxInputTokens`，CodeBuddy 用它计算自动压缩阈值。`maxTokens` 指定模型输出上限。省略 `retry`。
- `solver.config.maxTurns` 接受正整数，映射到 CodeBuddy 原生 `--max-turns`，限制每次求解的 Agent 执行轮数。省略时不传该参数，保留 CLI 默认值。轮数限制与 `run.solveTimeoutSeconds` 分别生效，先达到的限制会结束求解。
- Windows 原生开放 PowerShell，WSL 和 Docker 开放 Bash。本机命令按宿主进程权限运行，只用于可信任务。Docker 命令在任务容器内执行。
- 工作区的 `.codebuddy/models.json` 会覆盖实验指定的模型端点，发现该文件时 Solver 会在启动 CLI 前报错。使用图片或 PDF `pages` 附件时，设置 `inputModalities: [text, image]`。原始 PDF 需声明 `pdf`，CodeBuddy 将其作为文件发送。每次 attempt 在 `agent/` 下保存脱敏的会话事件、轨迹和 stderr。见[图片与 PDF 评测](multimodal.zh-CN.md)。

## 使用 Qwen Code、Kimi Code CLI、MiniMax Code 和 OpenCode

CodeBuddy 2.183.0、Kimi 2.7.0 和 MiniMax 0.7.8 在安装时校验并应用 Evaluator 的版本补丁。CodeBuddy 可以关闭项目和插件技能。Kimi 可关闭技能和项目 MCP，MiniMax 可关闭项目 MCP，并能在派发主请求前执行轮次上限。Solver 来源记录中的 `capabilityPatchSha256` 标识实际补丁，安装目录的 `capability-patch-receipt.json` 保存每个文件修改前后的 SHA-256。

Evaluator 默认在隔离的运行时中安装以下 CLI 的最新版本。Kimi Code 使用 TypeScript CLI，仅在显式启用原生认证时复用登录态。

| Solver 名 | 安装包 | 已验证的参考版本 | 轮次配置对应操作 |
| --- | --- | --- | --- |
| `qwencode` | `@qwen-code/qwen-code` | `0.28.0` | `--max-session-turns`、`model.maxSessionTurns`，并限制本次尝试发出的模型请求数，避免 ACP 忽略启动参数 |
| `kimicode` | `@moonshot-ai/kimi-code` | `2.7.0` | `loop_control.max_steps_per_turn` |
| `minimaxcode` | `@minimax-ai/code` | `0.7.8` | `exec --max-steps` |
| `opencode` | `opencode-ai` | `1.19.6` | `agent.build.steps`，另加模型请求数限制；原生 `steps` 只是要求模型收尾的提示，不能阻止模型继续调用工具 |

在现有实验中选择 Solver，其他 Benchmark 参数照常保留：

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
    api: openai-completions
    reasoningEffort: low
    maxTokens: 65536
    # 只有所选模型支持图片时才声明 image。
    inputModalities: [text, image]
benchmark:
  name: mmlu_pro
  config:
    solveNetwork: model-api
  solver:
    name: qwencode # 或 kimicode、minimaxcode、opencode
    config:
      tools: none
      mcp: disabled
      webSearch: disabled
      webFetch: disabled
      maxTurns: 2000
environment: docker
run:
  solveTimeoutSeconds: 600
```

`maxTokens` 控制单次回复的输出，`maxTurns` 设置原生步数，`solveTimeoutSeconds` 设置整题时限。Qwen、Kimi、MiniMax 和 OpenCode 的 1 轮与 2 轮对照分别产生 1 次和 2 次主 Agent 请求。省略 Solver 限额时沿用服务配置和 CLI 默认值。MiniMax 自定义模型默认单次输出上限为 16,384 token。Kimi 的原生 Chat 配置不发送输出上限，Evaluator 在模型转发入口补上显式 `maxTokens`。Kimi 和 MiniMax 的未知自定义模型默认使用 200,000 token 上下文，可通过 `contextWindow` 指定服务实际容量。

使用直连或网关时，四者均按所选服务的 `api` 选择协议；显式设置服务 `reasoningEffort` 时，Qwen Code、Kimi Code 和 OpenCode 通过各自的原生会话设置选择档位，MiniMax Code 使用原生 `--effort`。请求格式以及辅助请求是否继承档位均由 CLI 决定。Qwen Code 原生可选的最低档位是 `low`。模型 key 只留在转发进程，子 CLI 使用临时本地令牌。Qwen、Kimi、OpenCode 使用原生 ACP 输入图片，MiniMax 使用原生 `exec --file`。OpenCode 三种协议均可传原始 PDF。Qwen 的 Chat Completions 和 Messages 可传原始 PDF，Responses 使用页图。Kimi 的 ACP 会丢弃二进制资源，MiniMax 的 `--file` 对 PDF 只发送路径说明，这两者使用页图。默认将任务提供的技能目录和 MCP 服务传给所选 CLI。

关闭内置工具时，CLI 模型请求只保留已注册的 MCP 工具声明。评测器也停止自动添加补充搜索，但任务自己声明的搜索 MCP 仍由 `mcp` 控制。任务的网络策略继续生效。

OpenCode 的原生 `websearch` 直接使用 Exa，关闭 MCP 后仍有原生搜索入口。Qwen、Kimi、MiniMax 一旦关闭 MCP，就没有评测器补充的搜索服务；原生搜索能否返回来源取决于当前模型路由和认证。开关允许注册工具，搜索来源以 attempt 中的工具结果为准。

MiniMax 安装时会验证 SQLite 原生模块；如果预编译模块下载失败，原生安装器可能需要 Python、make 和 C++ 编译器。Qwen、Kimi 和 MiniMax 使用 Node.js 24；OpenCode 安装当前平台的正式二进制。下载源、Docker 源和代理使用[网络配置](network.zh-CN.md)，优先用 `--network` 指定可用来源。npm 镜像源尚未同步 MiniMax `0.7.8` 时，将网络 YAML 的 `sources.npm.registry` 改为 `https://registry.npmjs.org`。每次先运行 `warmup`，成功后再 `run`；[MMLU-Pro Playbook](../../playbook/mmlu-pro/) 提供四套示例。

运行产物保存原生 JSONL/ACP 事件、最终答案和用量。ACP 的 `usage_update` 通常表示上下文占用，不能当作累计 Token；优先采用原生最终用量，缺失时采用完整模型响应上报的用量，未上报的值保留为空。

## 使用 AgentBundle

下表按 Bundle 清单的 `harness.name` 说明开关的额外条件。

| Harness | 配置时需要注意的条件 |
| --- | --- |
| DSH | 六项开关针对锁定版 0.2.2-rc.1。显式开启搜索或抓取时，所选 profile 和模型服务须注册对应的 `web_search` 或 `web_fetch`。搜索插件可回退到补充搜索。 |
| Pi | 显式开启抓取时，优先使用 Evaluator 直连的 `web_fetch`，关闭 MCP 也可使用。由 `pi.webFetchTools` 声明的仅抓取工具和常见抓取工具名在此模式下由 Evaluator 的工具取代。省略 `webFetch` 时沿用 Bundle 的工具集。同一工具归入搜索和抓取时，两项开关不能相反。`simpleagent.bundle` 的别名遵循相同规则。 |
| JiuwenSwarm | 抓取缺省沿用 Bundle 设置，显式启用可装入原生抓取工具。`mcp: disabled` 会关闭补充搜索；同时显式开启搜索时，主会话必须实际暴露原生搜索工具。配置文件中写有工具名本身不足以证明它可用。 |
| DeepAgents | 内置工具、抓取、委派、MCP 和技能由 `build_agent_for_run` 构建的图控制。仓库维护的示例提供抓取。显式开启抓取时，评测器也会向图提供补充抓取工具。关闭 MCP 后仍可使用评测器注入的搜索和抓取工具。 |

JiuwenSwarm 关闭内层沙箱和审批。主 Agent 和三个默认子 Agent（`statusline-setup`、`explore_agent`、`plan_agent`）各自通过原生 `skill_tool` 读取任务或 Bundle 提供的技能。启用的 `code_agent` 和 `browser_agent` 也使用各自的读取器。`skills: disabled` 会关闭这些会话的技能发现和读取器，普通文件工具仍按各自的权限执行。网页抓取缺省沿用 Bundle 的工具配置。`webFetch: enabled` 启用原生 `fetch_webpage`，`webFetch: disabled` 会从模型的工具列表移除它，其他工具仍可用。Hermes 使用本地终端并关闭交互审批。DeepAgents 的工具执行由 Bundle 图配置，Dify 由部署的工作流执行。对于能够自行加载工具的图或远端工作流，适配器会拒绝无法落实的限制。

先按[源码安装](installation.zh-CN.md#直接安装)准备 Evaluator；pnpm 会自动安装 AgentBundle SDK，无需同级源码仓库。下面的 `AGENT_BUNDLE_PATH` 指向已制作好的 **Agent Bundle 目录**，需要另行准备，不是 SDK 安装路径。Bundle 的概念、CLI 和示例见 [AgentBundle 项目](https://github.com/ARSI-LAB/agentbundle)，各 Harness 的目录结构、清单及校验方法见 [Bundle 编写指南](https://github.com/ARSI-LAB/agentbundle/blob/master/docs/bundle-formats.zh-CN.md)。

```yaml
services:
  default:
    model: ${MODEL_NAME}
    base_url: ${MODEL_ENDPOINT}
    api_key: ${MODEL_API_KEY}
benchmark:
  name: gsm8k
  solver:
    name: agentbundle
    config:
      path: ${AGENT_BUNDLE_PATH}
environment: local
run:
  maxTasks: 2
  timeoutSeconds: 900
output:
  directory: ./results/gsm8k-agentbundle
```

`AGENT_BUNDLE_PATH` 建议使用绝对路径。Evaluator 会读取 Bundle 声明的 Harness，检查内容身份，再选择适配器，不通过目录名猜测。本地 Harness 还会检查解析出的版本是否满足声明范围；远程 Dify 的版本限制见下文。Bundle 修改后应开始新 run。

| Harness 声明 | 对应使用方式 |
| --- | --- |
| `dsh` | 按 DSH 协议准备与运行，工具输出格式见[DSH 说明](usage.zh-CN.md#dsh-工具输出) |
| `deepagents` **Beta** | 在 `langgraph.json` 的 `graphs.agent` 声明 `./agent.py:build_agent_for_run`。Evaluator 将本次策略、任务 MCP、技能目录和中间件传入构图函数，由 Bundle 在创建主图和子图前应用。旧的 `:agent` 声明在准备阶段报错。 |
| `hermes` **Beta** | 使用 Hermes 适配器 |
| `jiuwenswarm` **Beta** | 使用 Jiuwenswarm 适配器 |
| `pi` **Beta** | 使用 pi，检查发布产物与设置摘要 |
| `dify` **Beta** | 通过 SDK 安装远程应用，再运行 Workflow，见下文 |

某些 Harness 需要本机预装运行时，或在 Docker 准备阶段安装依赖；本机目录不会自动变成容器/远端可用路径。先确认 Bundle 和 Harness 的部署条件，再按 [Playbook](../../playbook/README.md) 选对应环境。

已有安装位置可用 `dshhome`、`dshprofile`、`hermeshome`、`jiuwenswarmhome` 等 Solver 配置指定；`jiuwenswarmTimeoutSeconds` 只针对对应 Harness。pi 的额外设置放在 `benchmark.solver.config.pi.settings`，其他 Harness 不接受这个字段。

本机 DSH 只做文本题时可以不安装图片 SDK。图片题要求使用已验证的 CLI 版本 0.2.2-rc.1，且从该入口能加载同版本的 `@deepseek-ai/dsh-sdk-client` 和 `@deepseek-ai/dsh-llm/assistant-stream`。`inspect` 静态检查这两个模块，提示缺包或版本不匹配。Evaluator 不改写本机安装。显式指定 `runtime.source: local` 时，分别记录 CLI 和实际依赖的摘要，依赖摘要包含选用的图片 SDK。该模式仍只适合单次本机实验。

Local 和 Docker 默认安装 npm 的 DSH `latest` 版本，同时检查 Bundle 的 `harness.version`。范围必须显式包含预发布版才能匹配 RC。若要使用本机 DSH，在 Local 中选择 `runtime: { source: local }`。

支持输出限额的 Bundle 使用 Solver 的 `maxTokens` 覆盖服务同名字段。Evaluator 的配置与执行方式见本页；Bundle 的制作、格式与安装见上述 AgentBundle 项目文档。

使用 DSH 时，`services.<名称>.contextWindow` 设置当前模型用于压缩计算的上下文容量。使用原生 DeepSeek API Key 路由时，显式填写会为所选模型配置本地目录条目。上下文容量需要给单次回复上限和 Profile 的压缩预留量留出空间，默认预留 65,536 Token。DSH 的普通任务循环没有原生 `maxTurns` 配置，可以用 `run.solveTimeoutSeconds` 设置整题时限。

## Docker 环境准备与网络

Solver 决定 Agent 怎样执行；任务环境决定使用现成镜像还是构建 Dockerfile。选择 `simpleagent` 或 `agentbundle` 不会直接决定镜像下载方式。`warmup` 不调用模型，但会准备任务镜像、Evaluator 共享的 Node 运行环境，以及所选 Harness 需要的安装依赖；可用缓存会被复用。

同一次预热可能既有 Dockerfile 的 `FROM` 拉取，也有 Evaluator 主动获取 Node 等现成镜像。前者使用 Docker daemon/BuildKit 的网络；后者才使用网络文件中的 `docker.mirrors` 和 `docker.pull`。即使 `docker.pull.method: docker`，Evaluator 仍会先替换镜像地址，再交给 Docker 下载。镜像获取、构建中安装依赖和运行时安装使用的配置边界见[预热期间的镜像与依赖下载](deployment/network.zh-CN.md#预热期间的镜像与依赖下载)。

## 使用 Dify

Dify 是 AgentBundle 的 Harness。准备声明 `harness.name: dify` 的 Bundle，使用下面的文本题示例：

```yaml
services:
  default:
    model: dify-internal-binding
    base_url: http://127.0.0.1:9/v1
    api_key: ${MODEL_API_KEY}
benchmark:
  name: gsm8k
  solver:
    name: agentbundle
    config:
      path: ${DIFY_BUNDLE_PATH}
      dify:
        baseUrl: ${DIFY_BASE_URL}
        registryPath: ${DIFY_REGISTRY_PATH}  # 可选
environment: local
run:
  maxTasks: 2
  timeoutSeconds: 900
output:
  directory: ./results/gsm8k-dify
```

`path` 指向 Dify Bundle；`dify.baseUrl` 填服务地址，例如 `https://dify.example`，不要带 `/v1`、`/workflows/run`、认证信息、查询参数或片段。安装与执行都使用这个地址，不受 SDK 环境变量 `DIFY_BASE` 覆盖。Workflow 接收名为 `task` 的文本输入，返回文本字段 `report` 或 `answer`；其他输出对象保存为 JSON 文本。

在运行 Evaluator 的进程所在机器上配置 Console 凭证：`DIFY_ADMIN_API_KEY`，或 `DIFY_EMAIL` 与 `DIFY_PASSWORD`，也可使用 SDK 已保存的登录凭证。未配置时直接报错，不等待交互登录。SDK 安装并发布应用后返回 `appId` 和 Service API key，不需要额外配置应用 key。Ray 部署中这些 Console 凭证需在执行安装的节点预先配置，本机环境变量不会自动分发。

services 保留框架要求的服务元数据，上例中的 `MODEL_API_KEY` 仅用于满足服务绑定要求，不会发往占位地址；实际模型由 Dify 应用内部绑定。`services.<名称>.maxTokens` 和 Solver 的 `maxTokens` 不会修改 Dify 工作流里的模型参数。

`dify.registryPath` 是安装记录文件，相对路径按 YAML 所在目录解析。省略时放在 SDK 默认记录目录下的 `dify/<服务地址摘要>/installations.json`。同一台机器上共享记录文件的并发 attempt 使用文件锁，只创建一个应用；远端节点使用各自的记录文件，不保证跨节点只安装一次。显式记录文件包含其他服务的同一 Bundle 时会报错，需换用另一文件。记录文件含 Service API key，不要提交；评测结果中的 `installation.json` 只保存不含密钥的安装证据。应用按 persistent 模式保留，评测结束不删除远程应用。

来源记录保存 Bundle 摘要、Runner 摘要及版本、Bundle 声明的平台版本范围。目前不探测远程 Dify 平台实际版本，也不保证服务端工作流未被外部修改。旧 `solver.name: dify`、`bundlePath`、`apiKeyEnv` 和 `appId` 配置不再接受；请改用上面的 Bundle 写法并开始新 run，已有结果仍可离线生成报告。

**Dify Harness 当前不把工作流生成的文件同步回任务环境。** Office、代码仓库修改等文件交付任务应使用能写入 EnvironmentSession 的 SimpleAgent 或其他 AgentBundle Harness。[Office Dify YAML](../../playbook/workbuddy/workbuddy-office-dify.yaml) 仅展示配置组合。

## 用 AgentX 测服务性能

不需要先制作 AgentBundle。选择 `benchmark.name: agentx` 后，由专用 Solver 发送 Trace 请求；API 必须满足流式、`ignore_eos`、完整上下文与输出长度要求。

- `replay`：显式指定 `traceCount`，完整跑完有限 Trace，适合适配验收。
- `standard`：固定的标准测量窗口及负载规则。

vLLM `/metrics` 和 Ascend 采样端点是可选项，不配置时只测模型 API。`replay` 不能作为正式可比成绩，standard 也要通过上游和本地的有效性检查。完整参数、Python 条件及 NPU 采集方式见 [AgentX 指南](benchmarks/agentx.zh-CN.md)。

[返回用户手册](README.zh-CN.md) · [日常操作](usage.zh-CN.md) · [完整配置参考](config.zh-CN.md)
