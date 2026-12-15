# Evaluating Existing Kernels on NPU (kernel-npu)

> English | [Simplified Chinese](./kernel-npu.zh-CN.md)

`kernel` validates existing candidates on Ascend NPUs, returning correctness, reference/candidate duration, speedup, and optional detailed hardware profiling. `kernel-replay` submits fixed artifacts without generation, repair, or model calls. Standalone use needs Evaluator, inputs, and NPU runtime. RSI generates candidates through its Proposer and evaluates frozen artifacts through the full SDK. This protocol performs correctness/timing/profiling; optimizers handle source diagnostics, model bottleneck analysis, and edits.

![NPU kernel evaluation checks candidate output against a reference before timing, reports runtime and speedup, and can collect optional profiling](imgs/01-flowchart-kernel-npu.png)

## Hardware Selection

Use top-level `hardware: npu` in experiment YAML; omission also means NPU. `hardware: gpu` fails with “Kernel GPU backend is not implemented” before reading candidates or starting Python. Built-in timing uses only the NPU profiler and fails without an NPU instead of falling back to CUDA or CPU. See the [existing kernel example](../../../playbook/kernel/existing.yaml).

## Environment and Execution

Prepare dependencies through [installation](../installation.md). pnpm downloads and builds the AgentBundle SDK from GitHub automatically; no sibling source repository is required. Built-in plugin imports need this dependency even when that Solver is not selected.

Requires Linux, NPU, CANN, torch, torch_npu, triton-ascend; detailed collection also pandas/NumPy/Jinja2. Use a verified operator-capable Python and load CANN first. Only `local` environment/scheduler, concurrency 1; no competing timing workloads on the device. Built-in workers verify, so no benchmark.verifier. Run only trusted candidates. Python executes as the local OS user and can access that user's files and processes. For model-generated code, use a dedicated evaluation account or host with no model credentials or private files available to it.

Kernel workers inherit an explicit list of runtime settings, including the Python and CANN paths, compiler settings and device bindings. Keep API keys in the process that calls the model.

```bash
export KERNEL_EVAL_PYTHON=/absolute/path/to/venv/bin/python
export KERNEL_MANIFEST=/absolute/path/to/cases/tasks.json
cp playbook/kernel/existing.yaml experiment.yaml
arsi-evaluator run experiment.yaml
```

Select `mode: operator` and set `benchmark.config.manifest`. Kernel uses the local executor and built-in verifier. Run, doctor and offline report work without model credentials.

## Choosing an Operation

Run every operation through the same experiment YAML:

```bash
arsi-evaluator run experiment.yaml
```

Set `benchmark.config.operation` to select the work:

| Operation | Behavior |
| --- | --- |
| `evaluate` (default) | Check correctness, then time the reference and candidate and calculate speedup; optional detailed profiling follows successful evaluation |
| `precision` | Check correctness only, including strict task-contract assessments when declared; no timing or profiling |
| `bench` | Time the candidate only, without correctness checks, reference timing, speedup or candidate score; uses Triton-only timing |
| `profile` | Collect fresh detailed diagnostics without correctness, standard timing or candidate score; see Detailed Profiling below |
| `full-call` | Check recorded output writes and measure the complete ordered call sequence with NPU events |

For example, use this benchmark configuration within the complete experiment:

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

`bench` defaults to seed `[0]`, warmup `25` and repeat `100`, and requires exactly one seed. `precision` and `evaluate` default to seeds `[0, 1, 2]` and share default tolerances `atol: 0.001` and `rtol: 0.001`, independent of tensor dtype. `evaluate` defaults to warmup `5` and repeat `20`; these timing settings are unused in `precision`. `precision` and `bench` reject `profiling.enabled: true`; select `profile` for separate diagnostics.

All operations use manifest task selection, declared multi-file candidate layouts and source locks, and the process limits described below. A strict `precision` result retains the correctness assessment and observed environment without timing evidence. A `bench` result establishes only candidate duration; it does not establish numerical correctness or strict assessment success.

## Task Files

Use manifest-relative paths for the reference, candidate and dependencies. Every task declares a `candidateRoot` import directory, including tasks with a single candidate file. Place the candidate entry under that directory and the reference outside it. Declare the entry in `candidate` and list all other required files in `files`, including package initializers, reference dependencies and candidate resources. Paths must stay within the manifest directory. Candidate sources must be regular files, with no symbolic links in their paths.

All four operations preserve the declared package layout. For example, an entry at `candidate/kernels/kernel.py` can import `.tiling` when `candidate/kernels/__init__.py` and `candidate/kernels/tiling.py` are listed. The reference imports from the manifest directory. Both modules run in one Python process, so use distinct names for top-level helpers.

Profiling stages the declared candidate files in a dedicated directory. `profiling.metadata.sources.candidateFiles` lists their root-relative paths and SHA-256 hashes in path order. The cache identity includes the entry path, every candidate file and the kernel selection policy. SDK captures also include the reference path and locked reference dependencies and runtime files. A change to a helper invalidates cached measurements. All operations use this declared source inventory.

Profiling selects the first Triton `@jit` function in the entry, then checks declared Python helpers in path order. If none defines a Triton function, profiling uses the entry filename stem. `metadata.kernelSelection` records the policy, source path and selected name.

Ascend C tasks (`format: ascendc`) require a strict contract and one seed. If neither the candidate nor the reference uses Triton, the recorded Triton version may be null. After `evaluate`, `verdict.details.hotspots` ranks candidate kernels by cumulative device time after warmup, breaking ties by name. Each entry includes the kernel name, launch count, duration in microseconds and fraction of candidate device time. To profile the top kernel with msprof, pass the complete hotspot receipt as `assessedHotspots` for the same candidate, case and seed. The receipt’s `candidateTreeSha256` identifies the entry path and all locked candidate files. Rerun `evaluate` if any candidate file changes or an older receipt lacks this digest.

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

- `problem.py` supplies Model/get_inputs(), optionally get_init_inputs(). Reference calls `Model(*get_init_inputs())(*get_inputs())`, moved to NPU/eval.
- Candidates supply `kernel_function(*inputs)`. A strict task contract permits candidate input mutation with `inputUnmodified: false`; set `output.independent: false` when the output shares input storage. Outputs must still match the reference numerically and satisfy the contracted shape, dtype, device and layout. The task author must provide explicit parameters, weights, state and entry signatures; Evaluator does not infer them.
- Output equivalence is checked, not Inductor symbol substitution or full-model end-to-end regression.
- `referenceKind: pytorch` means trusted mathematical PyTorch reference; `original-kernel` establishes `original-kernel` equivalence, not independently proven math correctness. Authors choose according to source.
- Compare full nested tensor/list/tuple/dict/scalar outputs by default. Explicit `outputIndices` selects top-level list/tuple elements. For (tensor,tiling metadata...), `[0]` excludes non-computational metadata; retain all relevant multi-tensor indices.
- Fixed seeds call candidates twice each. Compare shape/dtype/device/value and finite tensors/nested floats. Reference NaN/Inf invalidates evaluation; candidate NaN/Inf fails correctness. Separate input copies preserve strides.

Source locks include SHA-256 for manifests, candidate/reference/dependencies, `precision.py`, `timing.py`, `strict.py`, `timing_evidence.py`, and `msprof_replay.py` (the msprof-attached operator replay). Changes require new runs; resume rejects them. Dependencies enter only after solving switches to verification; public Solver inputs exclude references.

## Strict Task Contracts and Audited Timing

A manifest task may provide `contract` with caseId, input tensor contracts, output tensor contract, and inputUnmodified. Each tensor declares its shape, dtype (`float16`, `bfloat16`, `float32`, `int64`, or `int32`) and contiguous flag. Use `[]` for a scalar and positive integer extents for other shapes. Set `contiguous: false` to permit strided tensors. The output also declares independent. Strict evaluation checks entry, shape, dtype, device, layout, output independence, input preservation and numerical equality twice per seed. Results contain the contract digest, per-check assessment, effective protocol and observed environment. Reference or infrastructure failures invalidate an evaluation. Candidate failures are attributed to the candidate.

For example, add this `contract` to a task whose actual inputs and output match these shapes:

```json
{
  "caseId": "operator-example",
  "inputs": [{ "shape": [2, 4], "dtype": "float16", "contiguous": true }],
  "output": { "shape": [2, 2, 2], "dtype": "float16", "contiguous": true, "independent": true },
  "inputUnmodified": true
}
```

A strict success requires every check to pass and observed identities for Python, torch, torch_npu, Triton, CANN, driver, device and visible devices. Missing environment identity invalidates measurement. `verdict.details.assessment` retains the checks and effective settings; the benchmark verifies the requested seeds and tolerances; `evaluate` also verifies warmup, repeat and timing evidence.

Strict timing uses schemaVersion 2 / `profiler-flow/v1` evidence and CPU-to-NPU flow associations to assign device kernels to profiler steps. Raw CSV Step Id values are retained, not rewritten or trusted as the sole association. The audit rejects incomplete/ambiguous evidence and excludes warmup steps. The reported iteration mean covers all device kernels, not host launch time. CSV and trace artifacts accompany timing results. Public SDK exports parse contracts, assessments and timing evidence, and audit each timing sample.

Successful strict `evaluate` operations record schema version 2 timing evidence for both the reference and candidate, with the requested warmup and repeat counts. With `inputUnmodified: false`, warmup and measured calls each receive fresh inputs. The timer synchronizes input preparation before measuring the operator. Reference and candidate samples record `stepLayout: "prepare-then-run"`. To audit these samples, pass the locked task contract to `parseKernelTimingEvidence(value, contract)` and `auditKernelTimingSample(sample, csv, trace, contract)`. The raw trace retains preparation activity. Only execution steps contribute to the reported mean. Detailed profiling likewise prepares the formal input before opening the MSTX range.

## Detailed Profiling

The NPU backend owns Python/msprof execution, device binding and cleanup. The benchmark owns task identity and verdict validation. Full evaluation (`operation: evaluate`, the default) can collect diagnostics after successful correctness/timing by enabling profiling. Independent `operation: profile` defaults to seed `[0]` and fresh capture, processing each selected manifest task serially. Explicit settings must retain one seed, `profiling.enabled: true` and `cacheEnabled: false`. It skips precision/timing and returns a performance result with no candidate score.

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

Merge this fragment into an existing experiment including the placeholder service above. `benchmark.config.device` selects one physical card: both visibility variables are set to that card and the worker uses logical device 0. Inherited multi-card visibility does not expand the allocation.

The following fields belong to `benchmark.config.profiling`:

| Field | Default and behavior |
| --- | --- |
| `enabled` | `false`; evaluation still runs correctness and standard timing when disabled |
| `warmup` | `25` replay calls before capture; separate from `benchmark.config.warmup` used for timing |
| `attemptTimeoutSeconds` | `300` seconds per profiler process |
| `maxAttempts` | `2`, including the first attempt; structural omissions such as missing required CSVs are not retried |
| `retryDelayMs` | Optional nonnegative integer before each retry; `0` skips waiting. Omitted: exponential 2s, 4s, …, split across valid Node timer intervals |
| `roundNum` | `1`; labels artifacts and metadata, without repeating capture |
| `msprofBin` | Optional existing executable path; otherwise try `/usr/local/Ascend/ascend-toolkit/latest/bin/msprof`, then `msprof` on PATH |
| `cacheEnabled` | `true` for evaluation; independent `operation: profile` requires an explicit `false` |
| `cacheDir` | Optional cache directory; use an absolute path because this field is not rebased to the experiment YAML |
| `cacheMaxEntries` | Optional positive integer; evict the oldest cache entries after writes only when a capacity is configured |
| `deviceName` | Accepted for existing configurations; it does not currently supply hardware denominators or enable UB/core-derived metrics |

`benchmark.config.timeoutSeconds` caps the entire verification phase, including correctness, timing and profiling. It defaults to `maxAttempts * attemptTimeoutSeconds + 300` with profiling enabled, otherwise `300`. A shorter `run.timeoutSeconds` sets an earlier task deadline. It stops capture and waits for process cleanup, leaving the interrupted measurement invalid. Allow time for retry backoff and parsing when choosing deadlines.

`benchmark.config.seeds` accepts any nonempty list of unique unsigned 32-bit integers. Timing `warmup` and `repeat`, profiling warmup, attempt count and timeouts are caller-controlled positive integers. There is no separate seed-count or iteration-count ceiling. `bench` and independent profiling require exactly one seed; `precision` and `evaluate` accept multiple seeds. Invalid seed entries are rejected before execution.

These process controls belong directly to `benchmark.config`:

| Field | Default and behavior |
| --- | --- |
| `outputLimitBytes` | Omitted: retain complete worker/profiler output. An explicit positive integer caps each stdout/stderr stream and fails collection if exceeded |
| `cleanupGraceMs` | `100`; graceful-stop period used by the kernel result reader and profiler cleanup |
| `cleanupTimeoutMs` | `3000`; wait to confirm profiler exit after stopping it; an unconfirmed exit remains an infrastructure failure |

Complete protocol output is retained even when the child exits before output consumption begins. Native worker errors and strict-check messages are stored without character clipping. Profiler console logs are retained for unsuccessful process exits as well as successful captures. Cache entries are retained without automatic eviction when `cacheMaxEntries` is omitted.

Timeouts and cleanup waits must fit the Node timer range of 2147483647 milliseconds; larger values are rejected before execution. Retry delays can exceed one timer interval because they are split without shortening the requested wait.

Replay uses the unchanged `problem.get_inputs()` and the first configured seed. Warmup completes before one call inside an MSTX range (`rsi_operator_profile`). SDK sessions own all profiler children. Cancellation propagates to those child processes; unconfirmed cleanup is an infrastructure failure.

Two explicit collection protocols are supported:

- `PipeTimeline,Default` (default) requires PipeUtilization, L2Cache, ResourceConflictRatio CSVs and usable trace evidence.
- `Default` requires the three CSVs and marks trace unavailable with reason `not-requested-by-default-protocol`. Pipeline overlap/bubble/Double Buffer analysis is null. It never claims the full protocol passed.

Missing required evidence produces unavailable diagnostics, distinct from incorrect candidate code. Raw CSV, trace when available, replay metadata and process logs are retained. Source identity, case, seed, warmup, collection and device context identify reusable evidence. Independent profile runs disable disk cache so the caller owns reuse; evaluation-mode caching is optional.

`KA_MSPROF_CACHE_DISABLED=1` disables disk caching even with an explicit `cacheDir`. Otherwise, the directory is `cacheDir`, then `KA_MSPROF_CACHE_DIR`, then `~/.kernel_agent/msprof_cache`. A hit requires matching candidate bytes, tree layout and member hashes, reference hash, case, seed, warmup, collection and device scope; cached replay metadata is validated and available cached profile evidence is copied into the current attempt. `profiling.metadata.cacheRequested`, `cacheEnabled` and `cacheHit` distinguish requested caching, actual availability and reuse.

Before publishing a completed independent diagnostic, the benchmark checks the effective case/seed/warmup/collection, trace availability, frozen candidate/reference hashes, the full declared candidate tree, and replay logical device 0. A mismatch fails verification. A failed collection produces `verdict.details.status: unavailable`, `verdict.passed: null` and no candidate score. This differs from an incorrect candidate in a full evaluation.

Parsing retains ngo-agent-style block tables, final-row selection and three-decimal numeric rounding. Empty, nonnumeric and nonfinite CSV cells are omitted from per-block metrics; measured zero is preserved. Missing roofline inputs remain null. UB ratio and core utilization derived from hardcoded hardware assumptions are unavailable; hardware facts must come from verified context. Roofline classification checks underutilization first: maximum pipeline utilization below 0.8 yields `no`; otherwise pipelines at or above 0.4 are classified in scalar → vec → mte2 → mte3 order. Diagnostic roofline classifications are hints, not proof of speedup. Profiler durations do not replace referenceMs/candidateMs.

| Metric fields | Units and interpretation |
| --- | --- |
| `aic_time(us)`, `aiv_time(us)` | Microseconds from the profiling sample |
| `aic_*_ratio`, `aiv_*_ratio` | Pipeline utilization, wait, conflict or arithmetic ratios according to the named field; not percentages, GB/s or FLOPS |
| `aic_read_hit_rate(%)` and related L2 hit fields | Percent |
| `aiv_gm_to_ub_bw(GB/s)`, `aiv_main_mem_read_bw(GB/s)` | Measured GB/s |
| `GM_to_UB_bw_usage_rate(%)` | Bandwidth utilization in percent |
| `read_main_memory_datas(KB)`, `write_main_memory_datas(KB)` | Original KB, without conversion to KiB |
| `aiv_mte2_instructions` | Instruction count |
| `l2_cache_analysis` | Structured conclusions and supporting evidence |

`Memory.csv` and `ArithmeticUtilization.csv` are optional; their fields may be absent, including for cube-only operators. Required tables and at least one finite core-pipeline ratio in the range 0–1 must be present for fresh capture to succeed. Inspect `profiling.metadata.metricUnits` and `missingMetrics` when present, along with the raw CSVs, before using individual fields.

## Metrics and Results

`evaluate` and `precision` use the quality evaluation type; `bench` and `profile` use performance. For quality results, `passed/score` means output equivalence only: 1 on pass, 0 for candidate error or incorrectness. Correct slower candidates still pass with `speedup < 1`. Performance operations have `verdict.passed: null` and no candidate score; their results do not contribute correctness or speedup evidence.

The benchmark locks and uses the packaged NPU timer. `evaluate` uses `triton_only=False` for both reference and candidate, covering all device kernels per call and excluding CPU launch overhead. `bench` uses `triton_only=True`, preserving the candidate-only Triton timing scope. `precision` does not invoke the timer. Built-in timing retains real reductions such as ReduceSum and validates finite nonnegative CSV rows. Missing columns/data, incomplete records, or nonpositive totals invalidate timing. Warmup is excluded; units ms. `evaluate` timing uses the final seed's input; `bench` uses its sole seed. Separate shapes into tasks.

`metrics.json` `metrics["kernel"]` contains:

| Field | Meaning |
| --- | --- |
| `selected / valid / invalid / pending` | Selected, judged, invalid, unfinished task counts |
| `passed / measured / faster` | Correct, timed, correct-and-faster counts |
| `passRateValid` | Correct / valid judgments |
| `passCoverage / fasterCoverage` | Correct or faster / all selected |
| `geometricMeanSpeedup` | Geometric mean for correct, fully timed tasks only |
| `profilingRequested` | Saved tasks explicitly requesting profiling |
| `profiled / profilingErrors / profilingUncollected` | Completed, failed, requested-but-uncollected |
| `profilingCoverage` | Profiled / all selected |
| `rows` | Operation, timing scope, reference kind, status, durations, speedup, profile summary/evidence per task |

Missing NPUs, reference failures, missing/invalid timing, worker protocol errors, and verification timeouts invalidate evaluation rather than candidate zero. No-data metrics are null, never NaN/Infinity. Consider coverage alongside average successful speedup.

`faster` means strictly>1, not statistically significant improvement; repeat near1 differences. Keep drivers/Python versions consistent; source locks do not manage environments.

`evaluate`, `precision` and `bench` attempts save `verifier/kernel-result.json`; independent profiling saves the validated diagnostic receipt as `verifier/kernel-profile-result.json`. Profiling saves `verifier/kernel-profile.json`, `kernel-profile.raw.json` and a `kernel-profile_profiling_root/` artifact tree, including replay metadata, raw CSVs, trace when requested, `profiling/original-result.json` and logs. Use the saved `profiling.artifacts` list for verifier-relative paths. Each capture attempt has its own replay result, profiler output and Triton cache. The kernel's artifact list identifies its selected capture, and the top-level list also retains failed attempts for diagnosis. For failures, inspect `profiling.error`, `profiling/logs/profiler.log`, `console.log` for the first attempt and `console-attempt-N.log` for retries in the same log directory. For timeout without full results, inspect attempt `errors`; the framework stops worker process groups. Saved results rebuild offline.

`report.md` shows the selected block, its metrics and L2 analysis, capture status and evidence links. `metrics.json` stores coverage and per-task summaries. RSI reads `verdict.details.profiling` from `tasks/<task-key>/attempts/<attempt-id>/result.json`:

```text
profiling.status / error                    # Collection status and error
profiling.kernels[].name                    # Kernel identity
profiling.kernels[].metrics[blockId]         # Available fields from the selected block
profiling.kernels[].metadata.outputPolicy   # kernel-original-f542-v1
profiling.kernels[].metadata.upstreamCommit # Pinned source implementation commit
profiling.kernels[].metadata.originalMetadata # Captured paths, round and timestamp
profiling.metadata.diagnosticProtocol       # Effective case, seed, warmup, collection, scope and selection policy
profiling.metadata.sources                  # Frozen candidate/reference hashes and optional contract hash
profiling.metadata.replay                   # Observed replay settings, device and MSTX capture
profiling.metadata.trace                    # Trace availability and reason
profiling.metadata.cacheRequested / cacheEnabled / cacheHit # Cache request, availability and reuse
profiling.metadata.hardwareDerived          # Unavailable hardware-derived fields and reason
profiling.analysis.trace / roofline         # Each analysis may be null when unavailable
profiling.artifacts                        # Raw evidence paths relative to verifier/
```

Completed profiles require `kernel-original-f542-v1` in the profile and kernel metadata. The replay receipt and diagnostic protocol record the effective `inputUnmodified` setting.

Check executionStatus/scoreStatus/verdict.passed for correctness/timing and `profiling.status` independently for collection. Profile failure does not imply incorrectness. Numeric consumers must verify actual required finite fields, not only exit codes. Uses existing CLI/Node SDK without HTTP services; Python may subprocess the CLI and read JSON. Offline reports call neither models nor NPUs.

```bash
# Use the directory printed by run; no model credentials or operator rerun needed.
arsi-evaluator report /absolute/path/to/results/run-id
# Resume with identical configuration; referenced environment variables are still required.
arsi-evaluator run experiment.yaml --resume
```

dry-run proves only configuration/source parsing, not NPU readiness. Missing torch/torch_npu/NPU during `run` returns nonzero with invalid records, not evidence of candidate correctness.

## Full-call replay

Set `benchmark.config.operation: full-call`, select one seed and disable profiling. In the task manifest, set `"replay": "replay.py"` to an adapter outside `candidateRoot`. The source lock includes this file.

The adapter exports `prepare_calls(candidate, problem, *, case_id, seed, rtol, atol)`. Prepare the tensors and expected outputs there, then return one `(invocation_id, reset, invoke, verify)` tuple per recorded call, in order. `reset()` restores the caller’s output buffers. Bind `invoke` to the recorded arguments with `replay_contract.bind_candidate_call(candidate, "launch", args, kwargs, invocation_id=invocation_id)`. In `verify(result)`, check the caller’s buffers and raise `AssertionError` on a mismatch.

The SDK checks precision before timing. A missing or incompatible entry point produces a failed precision verdict with `candidateAbiFailure`. A precision failure yields no samples and a null mean. Build, reset and execution errors are reported as infrastructure failures.

Each round uses one pair of NPU events around all resets and invocations. `verdict.details.fullCall` records the case, seed, invocation IDs, adapter digest, environment, tolerances, active samples in milliseconds and their arithmetic mean. Warmup rounds are excluded.

## RSI Integration

RSI's `application.kernel` seals candidate source, `proposer.operator` generates changes, and `evaluator.operatorbench` invokes `Evaluator.run()` using the kernel benchmark and kernel-replay solver. RSI installs the pinned `arsi-evaluator` SDK and selects the same benchmark operations through experiment configuration. Measurement evidence links to the saved native result and verifier artifacts; evidence availability and calibration label confidence separately from candidate generation.

The SDK owns runtime assets, dependencies and prepare/build. Use the SDK package exports for contract and timing validation. An installed-consumer test can prove packaging and software integration without proving NPU correctness or performance; those require a real device run.

## Optional recorded timing

A single-file Ascend C task with a locked replay adapter can set `recordedTiming: { profileLayouts: true }` on its manifest entry. For evaluate, a passing strict assessment starts an independent full-call worker in the same session and exposes its verdict under `details.recordedTiming`. For full-call, evidence is under `details.fullCall`. The adapter supplies `layout_key(problem, invocation_id)` to group recorded calls by layout. The first call per group is timed separately after scoring. Disable layout diagnostics with `profileLayouts: false`.

When recorded evaluation runs, the top-level status, error and candidate mean describe the complete replay. A failed replay has no candidate timing. The strict single-scenario timing stays in `details.strictTiming` for diagnosis. The replay has no comparable reference timing, so `referenceMs` and `speedup` are null.

For paired runs, add `incumbent: { source: incumbent.py, measurementRef: m1, candidateRef: c1 }` inside recordedTiming. The locked adapter must implement `isolate_incumbent(source)` to return equivalent code with distinct global symbols. Both versions must pass all calls in identical order. AB and BA alternate, restarting with AB for measured pairs. Output reset is inside each window. Compare the candidate mean with the incumbent mean in this receipt. Do not compare it with the previous run.

Before each paired `prepare_calls`, the SDK resets Python, PyTorch and NPU random seeds. Use frozen inputs or seed any other generators yourself. For dynamic inputs, the adapter can implement `replay_input_sha256(invocation_id, invoke)`. Return a lowercase SHA-256 hex digest of the prepared inputs, including values and layout, without running the kernel or hashing output buffers. For calls bound with `bind_candidate_call`, inspect `invoke.args` and `invoke.keywords`. A missing or invalid digest from this hook or a mismatch stops the comparison before timing. Without the hook, the adapter is responsible for identical input values.

A timing error reports the phase, one-based iteration, execution order, arm (A for incumbent, B for candidate) and stage. These fields identify where the error surfaced. An asynchronous failure may originate earlier.

Missing or unsupported layout keys set `layoutUnavailable`. Missing profiler support during setup sets `layoutTrace.status` to `unavailable`. Both preserve completed timing samples. A device failure while replaying a call still fails evaluation.

When layout diagnostics are enabled, the adapter may define `matches_layout_kernel(name, kind)` to filter an additional CPU and NPU profiler trace. The profiler records separate reset and invocation steps for each representative in one session. The SDK uses launch flows in `trace_view.json` to associate rows in `kernel_details.csv` with their invocation steps. Each invocation must match exactly one device kernel, with a single stream and distinct timestamps across representatives. Missing or ambiguous associations set `layoutTrace.status` to `unavailable`. Device and capture errors still fail evaluation.
