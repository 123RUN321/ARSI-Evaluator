# 已有 kernel 的 NPU 评测（kernel-npu）

> [English](./kernel-npu.md) | 中文

`kernel` 在昇腾 NPU 上验证已有候选，输出正确性、参考耗时、候选耗时和加速比，并可采集候选的详细硬件性能指标。`kernel-replay` 仅提交固定产物，不生成或修复代码，不调用模型。独立运行只需要 Evaluator、输入样例和 NPU 运行时。与 RSI 联合使用时，由 RSI Proposer 生成新候选，再通过完整 SDK 评测冻结产物；正确性、计时和详细 profiling 均由本协议完成。静态源码诊断、模型分析瓶颈和修改 kernel 由优化器负责。

![NPU 算子评测先对照参考结果检查正确性，通过后计时并报告耗时与加速比，也可选择采集详细性能指标](imgs/01-flowchart-kernel-npu.png)

## 硬件选择

实验 YAML 使用顶层 `hardware: npu`，省略时也默认 NPU。`hardware: gpu` 会在读取候选和启动 Python 前报“Kernel GPU backend is not implemented”。内置计时只使用 NPU profiler，缺少 NPU 时失败，不回退 CUDA 或 CPU。配置示例见[已有 kernel 评测](../../../playbook/kernel/existing.yaml)。

## 环境与运行

先按[安装指南](../installation.zh-CN.md)准备 Evaluator 依赖。AgentBundle SDK 由 pnpm 从 GitHub 自动下载并构建，不需要同级源码仓库；即使不使用 AgentBundle Solver，内置插件的静态导入仍需要该依赖。

需要 Linux、可用 NPU、CANN、torch、torch_npu、triton-ascend；详细采集模块还依赖 pandas、NumPy 和 Jinja2。Python 应使用已验证可运行算子的解释器；启动前加载其 CANN 环境。仅支持 `local` 环境与 `local` 调度器，并发固定为 1；确保指定设备没有其他计时任务。验证由本 Benchmark 内置 worker 执行，不能另配 `benchmark.verifier`。仅运行可信候选。Python 使用当前系统账户的权限，可以访问该账户的文件与进程。运行模型生成的代码时，使用独立评测账户或主机，并将模型凭据与私有文件保存在其权限范围之外。

kernel worker 按白名单继承 Python 和 CANN 路径、编译器设置、设备绑定等运行时变量。模型密钥应仅由调用模型的进程持有。

```bash
export KERNEL_EVAL_PYTHON=/absolute/path/to/venv/bin/python
export KERNEL_MANIFEST=/absolute/path/to/cases/tasks.json
cp playbook/kernel/existing.yaml experiment.yaml
arsi-evaluator run experiment.yaml
```

使用 `mode: operator` 和 `benchmark.config.manifest` 即可选择本地清单。Kernel 使用本地执行器和内置验证，运行、诊断和离线报告均无需模型凭据。

## 选择操作

所有操作均通过同一个实验 YAML 运行：

```bash
arsi-evaluator run experiment.yaml
```

使用 `benchmark.config.operation` 选择执行内容：

| 操作 | 行为 |
| --- | --- |
| `evaluate`（默认） | 检查正确性，通过后测量参考与候选耗时并计算加速比；可随后采集详细 profiling |
| `precision` | 只检查正确性，任务声明严格契约时保留严格 assessment；不计时或采集 profiling |
| `bench` | 只测量候选耗时，不检查正确性、不测量参考、不计算加速比或候选分数；计时范围仅包含 Triton kernel |
| `profile` | 独立采集全新详细诊断，不检查正确性、不执行标准计时、不产生候选分数；详见下文 |
| `full-call` | 检查录制调用对输出缓冲区的写回，以 NPU Event 测量整轮原始顺序调用 |

例如，在完整实验中使用以下 Benchmark 配置：

```yaml
mode: operator
benchmark:
  name: kernel
  config:
    operation: bench
    manifest: ${KERNEL_MANIFEST}
    python: ${KERNEL_EVAL_PYTHON}
    device: 0
    seeds:
    - 0
    warmup: 25
    repeat: 100
```

`bench` 默认 seed 为 `[0]`、warmup 为 `25`、repeat 为 `100`，并且只接受一个 seed。`precision` 与 `evaluate` 默认 seeds 为 `[0, 1, 2]`，共用默认容差 `atol: 0.001`、`rtol: 0.001`，不按张量 dtype 切换默认值。`evaluate` 默认 warmup 为 `5`、repeat 为 `20`；`precision` 不使用这些计时设置。`precision` 与 `bench` 拒绝 `profiling.enabled: true`；单独诊断请使用 `profile`。

四种操作均支持清单任务选择、声明的多文件候选目录和来源锁，并使用下文的进程限制。严格 `precision` 结果保留正确性 assessment 和实际环境，但不含计时证据。`bench` 结果只证明候选耗时，不能证明数值正确性或严格契约检查通过。

## 任务文件

参考、候选及依赖均使用清单目录内的相对路径。每个任务都要声明候选导入目录 `candidateRoot`，单文件任务也是如此。候选入口放在该目录内，参考放在目录外。`candidate` 指定入口，`files` 列出其余所需文件，包括包初始化文件、参考依赖和候选资源。候选源文件必须是普通文件，路径中不得包含符号链接。

四种操作均保留声明的包结构。例如，入口 `candidate/kernels/kernel.py` 可以从 `.tiling` 导入函数，清单需列出 `candidate/kernels/__init__.py` 和 `candidate/kernels/tiling.py`。参考从清单目录导入模块。参考与候选运行在同一 Python 进程，顶层辅助模块应使用不同名称。

Profiling 将声明的候选文件复制到独立目录。`profiling.metadata.sources.candidateFiles` 按相对候选根的路径排序，记录每个文件及其 SHA-256。缓存标识包含入口路径、所有候选文件和内核选择策略。SDK 的缓存标识还包含参考路径、锁定的参考依赖和运行时文件。任何辅助文件变化都会使缓存失效。所有操作均使用清单声明的完整来源清单。

Profiling 优先选择入口中的第一个 Triton `@jit` 函数，再按路径顺序检查已声明的 Python 辅助模块。如果都没有定义该函数，则使用入口文件的主文件名。`metadata.kernelSelection` 记录选择策略、源路径和选中的名称。

Ascend C 任务（`format: ascendc`）要求严格契约和单个 seed。候选和参考实现均无需 Triton 时，环境记录中的 Triton 版本可以为空。`evaluate` 完成后，`verdict.details.hotspots` 按预热后候选设备核的累计耗时排名，同耗时按名称排序。每项记录核名称、启动次数、累计耗时（微秒）及其占候选设备总耗时的比例。要用 msprof 采集排名第一的核，将完整热点记录作为同一候选、case 和 seed 的 `assessedHotspots` 传给 `profile`。记录中的 `candidateTreeSha256` 标识入口路径和全部已锁定的候选文件。候选文件有改动或旧记录缺少此摘要时，重新运行 `evaluate`。

```json
{
  "tasks": [
    {
      "id": "operator-example",
      "problem": "problem.py",
      "candidateRoot": "candidate",
      "candidate": "candidate/kernel.py",
      "files": ["input.py"],
      "referenceKind": "original-kernel",
      "outputIndices": [0]
    }
  ]
}
```

- `problem.py` 提供 `Model`、`get_inputs()`，可选 `get_init_inputs()`。参考调用为 `Model(*get_init_inputs())(*get_inputs())`，模型转到 NPU 并设为 eval。
- 候选提供 `kernel_function(*inputs)`。严格任务契约可通过 `inputUnmodified: false` 允许候选修改输入；输出与输入共享存储时，还需设置 `output.independent: false`。输出仍须与参考数值一致，并符合契约的形状、dtype、设备和布局。任务作者须显式提供参数、权重、状态和入口签名，Evaluator 不会推断这些信息。
- 当前验证算子调用的输出等价性，不验证回填 Inductor 时的符号替换契约，也不代替整个模型的端到端回归测试。
- `referenceKind: pytorch` 表示可信的 PyTorch 数学参考；`original-kernel` 表示与原始 kernel 的输出等价，不能据此声称独立验证了数学正确性。此字段由任务作者根据参考源码选择。
- 默认比较完整输出，包括嵌套 tensor/list/tuple/dict 和标量。只有显式声明 `outputIndices` 才选择顶层 tuple/list 的指定元素。某些导出的输出含 `(tensor, tiling参数...)`，此时可用 `[0]` 排除非计算输出的元数据；多 tensor 输出须保留所有相关索引。
- 固定种子，每个种子重复调用候选两次。比较形状、dtype、设备与数值；Tensor 和嵌套 Python 浮点标量均检查有限性。参考含 NaN/Inf 属于无效评测，候选含 NaN/Inf 判为不通过。参考及候选输入分别复制并保留 stride。

来源锁包含清单、候选、参考、依赖、验证入口 `precision.py`、计时模块 `timing.py`、`strict.py`、`timing_evidence.py`、采集目标 `msprof_replay.py`（被 msprof 进程 attach 跑算子的重放脚本）的 SHA-256。变化后必须新建 run；续跑会拒绝变化。依赖文件在 Solver 结束并切换到验证阶段后注入，Solver 的公开输入不包含参考内容。

## 严格任务契约与计时审计

Manifest 的任务可提供 `contract`，包含 caseId、输入张量契约、输出张量契约与 inputUnmodified。每个张量声明 shape、dtype（`float16`、`bfloat16`、`float32`、`int64` 或 `int32`）和 contiguous。标量使用 `[]`，其他形状的各维长度须为正整数。`contiguous: false` 允许非连续张量。输出还需声明 independent。严格评测对每个 seed 执行两次，检查入口、形状、类型、设备、布局、输出独立性、输入不变性与数值一致性。结果保存契约摘要、逐项检查、有效协议和实际环境。参考实现或基础设施失败属于无效评测，候选失败属于候选问题。

例如，为实际输入与输出符合以下形状的任务添加此 `contract`：

```json
{
  "caseId": "operator-example",
  "inputs": [{ "shape": [2, 4], "dtype": "float16", "contiguous": true }],
  "output": { "shape": [2, 2, 2], "dtype": "float16", "contiguous": true, "independent": true },
  "inputUnmodified": true
}
```

严格成功要求所有检查通过，并取得 Python、torch、torch_npu、Triton、CANN、驱动、设备与可见设备的实际身份。缺少环境身份属于无效测量。`verdict.details.assessment` 保存检查和实际设置；Benchmark 会核对请求的 seeds 和容差；`evaluate` 还会核对 warmup、repeat 和计时证据。

严格计时保存 schemaVersion 2 / `profiler-flow/v1` 证据，通过 CPU→NPU flow 关联分配设备 kernel 到 profiler Step。原 CSV Step Id 原样保留，不改写，也不作为唯一关联依据。审计拒绝缺失或歧义证据并排除 warmup Step。均值包含每次调用的全部设备 kernel，不包含主机发射时延；CSV 与 trace 随结果保存。公共 SDK 导出契约、assessment、计时证据解析和逐样本审计接口。

严格评测通过时，参考和候选均生成 schema 版本 2 计时证据，记录请求的预热与正式调用次数。设置 `inputUnmodified: false` 后，每次预热和正式调用都使用一份新输入。计时器先完成并同步输入准备，再测量算子。参考与候选的样本均记录 `stepLayout: "prepare-then-run"`。审计这类样本时，将冻结的任务契约传给 `parseKernelTimingEvidence(value, contract)` 和 `auditKernelTimingSample(sample, csv, trace, contract)`。原始 trace 保留准备活动，均值只计入执行步骤。详细 profiling 也会在开启 MSTX 区间前准备好正式输入。

## 详细性能采集

NPU backend 负责 Python/msprof 执行、设备绑定和清理；Benchmark 负责任务身份与裁决验证。默认 `operation: evaluate` 在精度和计时成功后可采集诊断。独立 `operation: profile` 默认使用单 seed `[0]` 并启用新采集，可按清单逐个处理所选任务。显式配置须保持单 seed、`profiling.enabled: true` 和 `cacheEnabled: false`。该操作跳过精度与计时，返回不带候选分数的 performance 结果。

```yaml
mode: operator
benchmark:
  name: kernel
  config:
    operation: profile
    manifest: ${KERNEL_MANIFEST}
    python: ${KERNEL_EVAL_PYTHON}
    device: 0
    seeds:
    - 42
    timeoutSeconds: 900
    profiling:
      enabled: true
      collection: Default
      warmup: 25
      attemptTimeoutSeconds: 300
      maxAttempts: 2
      cacheEnabled: false
run:
  timeoutSeconds: 960
```

此片段合入包含上述占位 service 的实验配置。`benchmark.config.device` 选择一张物理卡：两个可见设备变量均固定该卡，worker 使用逻辑设备 0；继承的多卡环境变量不会扩大设备范围。

以下字段均位于 `benchmark.config.profiling`：

| 字段 | 默认值与行为 |
| --- | --- |
| `enabled` | `false`；关闭时评测仍运行正确性与标准计时 |
| `warmup` | 采集前重放 `25` 次，与用于计时的 `benchmark.config.warmup` 分开 |
| `attemptTimeoutSeconds` | 每个 profiler 进程 `300` 秒 |
| `maxAttempts` | `2`，包含首次；缺少必需 CSV 等结构性缺失不重试 |
| `retryDelayMs` | 可选非负整数，控制每次重试前的等待；`0` 不等待。省略时按 2s、4s、… 指数退避，并拆成 Node 支持的定时间隔 |
| `roundNum` | `1`；用于产物名和元数据，不代表重复采集次数 |
| `msprofBin` | 可选的现有可执行文件路径；省略时依次尝试 `/usr/local/Ascend/ascend-toolkit/latest/bin/msprof` 和 PATH 中的 `msprof` |
| `cacheEnabled` | 评测模式默认 `true`；独立 `operation: profile` 必须显式设为 `false` |
| `cacheDir` | 可选缓存目录；该字段不会相对实验 YAML 重定位，应使用绝对路径 |
| `cacheMaxEntries` | 可选正整数；只有显式配置容量时，写入后才淘汰最旧缓存条目 |
| `deviceName` | 为已有配置保留；当前不会据此补入硬件分母或启用 UB/核利用率派生指标 |

`benchmark.config.timeoutSeconds` 限制整个验证阶段，包括正确性、计时和 profiling。开启 profiling 时默认 `maxAttempts * attemptTimeoutSeconds + 300`，否则为 `300`。`run.timeoutSeconds` 可设置更短的任务期限。外层超时会停止采集并等待进程清理，本次采样不会形成有效测量。配置期限时需计入重试退避和解析所需时间。

`benchmark.config.seeds` 接受任意非空、无重复的无符号 32 位整数列表。计时 `warmup`、`repeat`、profiling 预热、尝试次数和超时均由调用方配置为正整数，不额外限制 seed 数量或迭代次数。`bench` 和独立 profiling 只接受一个 seed，`precision` 与 `evaluate` 可使用多个 seed。非法 seed 会在执行前被拒绝。

以下进程控制字段直接放在 `benchmark.config`：

| 字段 | 默认值与行为 |
| --- | --- |
| `outputLimitBytes` | 省略时保留完整 worker/profiler 输出；显式正整数分别限制 stdout/stderr，超出时采集失败 |
| `cleanupGraceMs` | `100`；kernel 结果读取器与 profiler 清理使用的优雅停止等待时间 |
| `cleanupTimeoutMs` | `3000`；停止 profiler 后确认其退出的等待时间；无法确认退出仍属于基础设施失败 |

即使子进程在开始消费输出前已经退出，完整协议输出也会保留。原生 worker 错误和严格检查消息不按字符截断。Profiler 成功与非零退出均保留原始控制台日志。省略 `cacheMaxEntries` 时不自动淘汰缓存条目。

超时与清理等待须在 Node 定时器的 2147483647 毫秒范围内，超出时在执行前拒绝。重试等待可超过单次定时范围，会分段等待而不缩短请求时长。

Replay 使用未修改的 `problem.get_inputs()` 和配置中的第一个 seed，预热完成后仅在 MSTX 区间 `rsi_operator_profile` 内调用一次。SDK session 管理 profiler 子进程；取消信号传播至这些子进程，清理无法确认属于基础设施失败。

支持两个显式采集协议：

- 默认 `PipeTimeline,Default` 要求 PipeUtilization、L2Cache、ResourceConflictRatio 三类 CSV 和可用 trace。
- `Default` 要求上述三类 CSV，将 trace 标为 unavailable，原因为 `not-requested-by-default-protocol`；流水重叠、气泡与 Double Buffer 分析为 null，不宣称完整协议通过。

缺少必需证据时诊断不可用，与候选数值错误区分。保留原始 CSV、可用 trace、replay 元数据与进程日志。源码身份、case、seed、warmup、collection 和设备环境共同标识可复用证据。独立 profile 关闭磁盘缓存，由调用方管理复用；evaluate 模式可显式使用缓存。

`KA_MSPROF_CACHE_DISABLED=1` 会禁用磁盘缓存，即使显式设置了 `cacheDir`。否则目录依次取 `cacheDir`、`KA_MSPROF_CACHE_DIR`、`~/.kernel_agent/msprof_cache`。命中要求候选字节、候选树的布局及各文件哈希、参考哈希、case、seed、warmup、collection 与设备范围一致；缓存中的 replay 元数据会重新校验，仍可读取的缓存 profile 证据复制到当前 attempt。`profiling.metadata.cacheRequested`、`cacheEnabled` 与 `cacheHit` 分别表示缓存请求、实际启用和复用。

发布已完成的独立诊断前，Benchmark 核对有效 case/seed/warmup/collection、trace 可用状态、冻结候选与参考哈希、完整候选树证据，以及 replay 逻辑设备 0；不匹配属于验证失败。采集失败返回 `verdict.details.status: unavailable`、`verdict.passed: null`，不包含候选分数，与完整评测中的候选不正确区分。

指标解析沿用 ngo-agent 的 block 表、末行选择和数值保留三位小数。空白、非数值和非有限 CSV 单元格不进入逐 block 指标，真实零值保留。Roofline 缺少的输入保持 null。依赖硬编码硬件规格推导的 UB 占比与核利用率标为不可用；硬件事实来自已核实上下文。Roofline 优先检查欠利用：最高管道利用率低于 0.8 时判为 `no`；否则利用率不低于 0.4 的管道按 scalar → vec → mte2 → mte3 顺序归类。Roofline 分类只提供方向，不能证明加速。Profiler 耗时不替代 referenceMs/candidateMs。

| 指标字段 | 单位与含义 |
| --- | --- |
| `aic_time(us)`、`aiv_time(us)` | profiling 样本的微秒耗时 |
| `aic_*_ratio`、`aiv_*_ratio` | 按字段名区分的管道利用率、等待、冲突或算术比值；不是百分数、GB/s 或 FLOPS |
| `aic_read_hit_rate(%)` 等 L2 命中字段 | 百分数 |
| `aiv_gm_to_ub_bw(GB/s)`、`aiv_main_mem_read_bw(GB/s)` | 实测 GB/s |
| `GM_to_UB_bw_usage_rate(%)` | 带宽利用率百分数 |
| `read_main_memory_datas(KB)`、`write_main_memory_datas(KB)` | 原始 KB，不换算为 KiB |
| `aiv_mte2_instructions` | 指令数 |
| `l2_cache_analysis` | 结构化结论和支持证据 |

`Memory.csv` 与 `ArithmeticUtilization.csv` 可选，相关字段可能不存在，包括只有 Cube 的算子。新采集成功要求必需表存在，且至少有一个有限、范围为 0–1 的核心管道比值。消费单项指标前，检查原始 CSV 以及存在时的 `profiling.metadata.metricUnits`、`missingMetrics`。

## 指标与结果

`evaluate` 与 `precision` 使用 `quality` 类型，`bench` 与 `profile` 使用 `performance` 类型。Quality 结果的 `passed/score` 只表示输出等价性，通过为 1，候选错误或不正确为 0。正确但更慢的候选仍为通过，`speedup < 1`。Performance 操作的 `verdict.passed: null`，不带候选分数；不能用其结果证明正确性或加速比。

评测使用随包发布的 NPU 计时器，并将计时模块纳入来源锁。`evaluate` 的参考与候选均使用 `triton_only=False`，统计整个调用中所有设备 kernel 的耗时，不含 CPU 发射开销。`bench` 使用 `triton_only=True`，保留候选 Triton kernel 的纯计时范围。`precision` 不调用计时器。内置计时器保留真实 ReduceSum 等归约耗时，逐行验证 CSV 耗时是否为有限非负数；缺列、空数据、记录数不完整或非正总耗时均视为无效测量。预热在有效样本之外，耗时单位为 ms。`evaluate` 计时使用最后一个测试种子的输入，`bench` 使用唯一 seed 的输入；多种 shape 应拆成独立任务。

`metrics.json` 的 `metrics["kernel"]` 字段包含：

| 字段 | 含义 |
| --- | --- |
| `selected / valid / invalid / pending` | 所选、已判定、无效和未完成任务数 |
| `passed / measured / faster` | 正确、有计时、正确且加速的任务数 |
| `passRateValid` | 正确数 / 有效判定数 |
| `passCoverage / fasterCoverage` | 正确数或加速数 / 全部所选任务数 |
| `geometricMeanSpeedup` | 仅正确且完整计时任务的加速比几何均值 |
| `profilingRequested` | 已保存结果中明确请求详细采集的任务数 |
| `profiled / profilingErrors / profilingUncollected` | 详细采集完成、失败、已请求但未采集的任务数 |
| `profilingCoverage` | 详细采集完成数 / 全部所选任务数 |
| `rows` | 各任务操作、计时范围、参考种类、状态、耗时、加速比、详细采集摘要与证据路径 |

缺少 NPU、参考失败、计时缺失或非法、worker 协议错误以及验证超时属于无效评测，不当作候选零分。无数据的指标为 null，不写 NaN/Infinity。不要只看成功样本的平均加速比而忽略覆盖率。

`faster` 按加速比严格大于 1 计数，不代表统计显著提升；接近 1 的差异需要重复实验判断。运行前保持驱动和 Python 依赖版本一致，来源锁不替代环境版本管理。

`evaluate`、`precision` 和 `bench` 的 attempt 保存 `verifier/kernel-result.json`；独立 profiling 将校验后的诊断回执保存为 `verifier/kernel-profile-result.json`。Profiling 保存 `verifier/kernel-profile.json`、`kernel-profile.raw.json` 和 `kernel-profile_profiling_root/` 产物树，包含 replay 元数据、原始 CSV、请求的 trace、`profiling/original-result.json` 和日志。通过 `profiling.artifacts` 获取相对 verifier 的实际路径。每次采集都有独立的 replay 结果、profiler 输出和 Triton 缓存。kernel 的产物列表指向选中的采集，顶层列表另保留失败尝试以供排查。失败时查看 `profiling.error` 和 `profiling/logs/profiler.log`。同一日志目录中的 `console.log` 对应首次尝试，`console-attempt-N.log` 对应第 N 次尝试。超时没有完整结果时查看 attempt 的 `errors`；框架负责停止 worker 进程组。已保存结果支持离线报告重建。

`report.md` 展示所选 block、指标、L2 结论、采集状态及证据链接。`metrics.json` 记录总体覆盖率与逐题摘要。RSI 需要性能反馈时读取 `tasks/<task-key>/attempts/<attempt-id>/result.json` 的 `verdict.details.profiling`：

```text
profiling.status / error                    # 采集状态与错误
profiling.kernels[].name                    # kernel 身份
profiling.kernels[].metrics[blockId]         # 所选 block 中可用的字段
profiling.kernels[].metadata.outputPolicy   # kernel-original-f542-v1
profiling.kernels[].metadata.upstreamCommit # 固定的来源实现提交
profiling.kernels[].metadata.originalMetadata # 采集路径、轮次与时间
profiling.metadata.diagnosticProtocol       # 有效 case、seed、warmup、collection、范围与选择策略
profiling.metadata.sources                  # 冻结候选/参考哈希与可选契约哈希
profiling.metadata.replay                   # 实际重放参数、设备与 MSTX 采集信息
profiling.metadata.trace                    # trace 可用状态与原因
profiling.metadata.cacheRequested / cacheEnabled / cacheHit # 缓存请求、实际启用与复用
profiling.metadata.hardwareDerived          # 不可用的硬件派生字段与原因
profiling.analysis.trace / roofline         # 不可用的分析分别为 null
profiling.artifacts                        # 相对 verifier/ 的原始证据路径
```

已完成的采集在 profile 和 kernel 元数据中都要求 `kernel-original-f542-v1`。重放回执和诊断协议均记录实际使用的 `inputUnmodified`。

调用方通过 `executionStatus`、`scoreStatus`、`verdict.passed` 判断原有正确性和计时是否有效，通过 `profiling.status` 单独判断详细采集是否返回结果；采集失败不等于候选不正确。需要消费数值指标时还应检查所需字段实际存在且为有限数值，不能仅看进程退出码。该能力沿用 Evaluator CLI 和 Node.js SDK，不新增 HTTP 服务；Python 调用方可用子进程执行 CLI 后读取上述 JSON。报告重建从已保存 JSON 计算，不调用模型或再次运行 NPU。

```bash
# 使用 run 输出的结果目录；无需模型凭证或重新执行算子。
arsi-evaluator report /absolute/path/to/results/run-id
# 沿用同一配置续跑；仍须设置配置引用的环境变量。
arsi-evaluator run experiment.yaml --resume
```

`--dry-run` 通过只表示配置和任务来源可解析，不检查 NPU 是否可用。实际 `run` 缺少 torch、torch_npu 或 NPU 时会返回非零退出码，并留下无效评测记录；不能据此判断候选算子的正确性。

## 完整调用回放

将 `benchmark.config.operation` 设为 `full-call`，选择一个 seed 并关闭 profiling。在任务清单中设置 `"replay": "replay.py"`，指向 `candidateRoot` 之外的适配器。该文件纳入来源锁。

适配器导出 `prepare_calls(candidate, problem, *, case_id, seed, rtol, atol)`。在其中准备张量和期望输出，按录制顺序为每次调用返回一组 `(invocation_id, reset, invoke, verify)`。`reset()` 恢复调用方的输出缓冲区。用 `replay_contract.bind_candidate_call(candidate, "launch", args, kwargs, invocation_id=invocation_id)` 将 `invoke` 绑定到录制参数。在 `verify(result)` 中检查调用方的缓冲区，结果不符时抛出 `AssertionError`。

SDK 先检查精度，再开始计时。候选入口缺失或签名不匹配时，精度判定失败并记录 `candidateAbiFailure`。精度失败时样本列表为空，均值为 null。构建、复位和执行错误记为基础设施故障。

每轮用一对 NPU Event 测量全部复位和调用。`verdict.details.fullCall` 记录 case、seed、调用 ID、适配器摘要、环境、容差、有效轮次的样本（毫秒）及其算术均值。预热轮次不计入均值。

## 与 RSI 框架对接

RSI 的 `application.kernel` 封存候选源码，`proposer.operator` 生成改动，`evaluator.operatorbench` 通过完整 `Evaluator.run()` SDK 调用 kernel Benchmark 与 kernel-replay Solver。RSI 安装固定提交的 `arsi-evaluator`，通过实验配置选择相同的 Benchmark 操作。Measurement 证据链接原生结果与 verifier 产物；证据可用性及校准用于标记可信度，与候选生成区分。

SDK 拥有运行资产、依赖和 prepare/build 生命周期。契约与计时验证通过公共导出消费。独立安装包测试只能证明打包和软件链路，真实精度与性能仍须在 NPU 验证。

## 可选录制计时

带有锁定回放适配器的单文件 Ascend C 任务可在清单条目中设置 `recordedTiming: { profileLayouts: true }`。evaluate 严格验收通过后，在同一会话中启动独立全调用进程，结果放在 `details.recordedTiming`。full-call 的证据保留在 `details.fullCall`。适配器实现 `layout_key(problem, invocation_id)`，按布局分组，评分后单独测量每组首个调用。关闭布局诊断可设置 `profileLayouts: false`。

执行录制评测后，顶层状态、错误和候选均值对应全调用回放。回放失败时不报告候选耗时。单场景的严格验收计时保留在 `details.strictTiming`，用于诊断。由于没有同口径的参考计时，`referenceMs` 和 `speedup` 均为空。

配对时在 recordedTiming 内增加 `incumbent: { source: incumbent.py, measurementRef: m1, candidateRef: c1 }`。锁定的适配器须实现 `isolate_incumbent(source)`，返回全局入口已隔离的等价源码。两路先按相同顺序独立验精度。预热和正式阶段均从 AB 开始，交替执行 AB 与 BA。复位计入窗口。采纳时使用同一份回执里的两路均值。

配对时，SDK 在两版各自执行 `prepare_calls` 前重设 Python、PyTorch 和 NPU 的随机种子。请使用冻结输入，或自行固定其他随机数生成器的种子。动态生成输入的适配器可实现 `replay_input_sha256(invocation_id, invoke)`，对准备好的输入值和布局计算 SHA-256，返回小写十六进制字符串。计算时不要执行算子或纳入输出缓冲区。用 `bind_candidate_call` 绑定的调用可从 `invoke.args` 和 `invoke.keywords` 读取参数。回调未返回有效摘要或两版摘要不同，评测会在计时前停止。未实现回调时，适配器须自行保证输入值一致。

计时出错时记录预热或正式阶段、从 1 开始的轮次、执行顺序、版本（A 为当前版本，B 为候选）和出错环节。这些信息只标识观察到错误的位置，异步故障可能发生得更早。

缺少布局回调或无法识别布局时，回执记录 `layoutUnavailable`。初始化时缺少 profiler 支持则记录 `layoutTrace.status` 为 `unavailable`。这两种情况都保留已完成的计时样本。执行调用时发生设备故障仍判为评测失败。

启用布局诊断时，适配器还可以提供 `matches_layout_kernel(name, kind)` 筛选设备记录。profiler 在同一次 CPU 和 NPU 采集中，将每个代表的复位和调用分成两个步骤。SDK 通过 `trace_view.json` 中的启动关系，将 `kernel_details.csv` 的设备记录关联到实际调用。每个代表调用须恰好命中一个设备 kernel，且所有命中记录位于同一条设备流，时间戳互不重复。关联证据缺失或有歧义时，`layoutTrace.status` 为 `unavailable`。设备和采集故障仍会终止评测。
