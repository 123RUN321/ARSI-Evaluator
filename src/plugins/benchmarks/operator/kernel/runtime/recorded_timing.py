# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.
"""Interleave replay timing and collect layout diagnostics separately."""

import csv
import hashlib
import io
import math
import os
import random
import re
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path


def _window(torch, units, positive, context):
    stage = "submit"
    try:
        start, end = (torch.npu.Event(enable_timing=True) for _ in range(2))
        start.record()
        for _, reset, invoke, _ in units:
            reset()
            invoke()
        end.record()
        stage = "synchronize"
        torch.npu.synchronize()
        stage = "elapsed"
        return positive(start.elapsed_time(end))
    except Exception as exc:
        if not context:
            raise
        # Async faults can surface later. Identify the window without assigning blame.
        raise RuntimeError(f"Paired replay {context} stage={stage}: {type(exc).__name__}: {exc}") from exc


def _groups(units, key_for):
    groups = {}
    for unit in units:
        key = key_for(unit[0])
        if not isinstance(key, str) or not key.strip() or len(key) > 256:
            raise ValueError("Expected a nonempty layout key up to 256 characters")
        groups.setdefault(key, []).append(unit)
    if len(groups) > 64:
        raise ValueError("Too many distinct replay layouts")
    return groups


def _diagnose(torch, groups, warmup, repeat, positive):
    rows = []
    for key, members in groups.items():
        ident, reset, invoke, _ = members[0]
        samples = []
        for index in range(warmup + repeat):
            torch.npu.synchronize()
            before = time.perf_counter_ns()
            reset()
            torch.npu.synchronize()
            reset_us = (time.perf_counter_ns() - before) / 1000
            start, end = (torch.npu.Event(enable_timing=True) for _ in range(2))
            start.record()
            before = time.perf_counter_ns()
            invoke()
            submit_us = (time.perf_counter_ns() - before) / 1000
            end.record()
            torch.npu.synchronize()
            if index >= warmup:
                samples.append(dict(resetUs=reset_us, submitUs=submit_us,
                                    deviceUs=positive(start.elapsed_time(end)) * 1000))
        rows.append(dict(key=key, invocationIds=[u[0] for u in members], representative=ident, samples=samples))
    return rows


def _trace_rows(data, trace, matches, count):
    """Require one unambiguous kernel launch per representative, in order on a single stream."""
    from timing_evidence import associate_steps

    reader = csv.DictReader(io.StringIO(data.decode("utf-8-sig")), strict=True)
    if not reader.fieldnames or len(set(reader.fieldnames)) != len(reader.fieldnames):
        raise ValueError("Invalid profiler columns")
    records = list(reader)
    if any(None in row or None in row.values() for row in records):
        raise ValueError("Incomplete profiler row")
    # Use flow records to exclude resets before looking up optional counters by stream and timestamp.
    launches = associate_steps(records, trace, count, prepared=True)
    raw = {(row["Stream ID"].strip(), float(row["Start Time(us)"])): row for row in records}
    if len(raw) != len(records) or any(not math.isfinite(start) for _, start in raw):
        raise ValueError("Ambiguous device timestamps")
    rows = {}
    for launch in launches:
        row = raw[launch["stream"], launch["startUs"]]
        if not matches(row["Name"], row.get("Type", "")):
            continue
        step = launch["step"]
        if step in rows:
            raise ValueError("Multiple matching kernels for one representative")
        rows[step] = row
    if len(rows) != count or len({row["Stream ID"].strip() for row in rows.values()}) != 1:
        raise ValueError("Ambiguous representative launches")
    result = []
    for step in range(count):
        row = rows[step]
        duration = float(row["Duration(us)"])
        if not math.isfinite(duration) or duration <= 0:
            raise ValueError("Invalid representative device time")
        values = {"durationUs": duration}
        for name in ("aiv_time(us)", "aiv_vec_ratio", "aiv_scalar_ratio", "aiv_mte2_ratio", "aiv_mte3_ratio"):
            if row.get(name) in (None, "", "N/A"):
                continue
            value = float(row[name])
            if not math.isfinite(value) or value < 0:
                raise ValueError("Invalid representative metric")
            values[name] = value
        result.append(values)
    return result


def _profile(torch, layouts, units, matches, directory):
    """Trace representatives in order after timing so profiling cannot affect the score."""
    callbacks = {unit[0]: unit[1:3] for unit in units}
    # Missing profiler support leaves the timing valid. Device errors during capture must propagate.
    try:
        from torch_npu import profiler

        config = profiler._ExperimentalConfig(aic_metrics=profiler.AiCMetrics.PipeUtilization,
                                               profiler_level=profiler.ProfilerLevel.Level1,
                                               l2_cache=False, data_simplification=False)
        directory.mkdir()
        session = profiler.profile(
            activities=[profiler.ProfilerActivity.NPU, profiler.ProfilerActivity.CPU],
            schedule=profiler.schedule(wait=0, warmup=0, active=2 * len(layouts), repeat=1),
            experimental_config=config,
            on_trace_ready=profiler.tensorboard_trace_handler(dir_name=os.path.relpath(directory)),
        )
    except (ImportError, AttributeError, TypeError, NotImplementedError):
        return {"status": "unavailable", "reason": "profiler-setup"}
    with ExitStack() as stack:
        try:
            prof = stack.enter_context(session)
        except (ImportError, NotImplementedError):
            return {"status": "unavailable", "reason": "profiler-setup"}
        for layout in layouts:
            reset, invoke = callbacks[layout["representative"]]
            # Separate reset and invocation steps so an extra launch cannot mask a missing one in another layout.
            reset()
            torch.npu.synchronize()
            prof.step()
            invoke()
            torch.npu.synchronize()
            prof.step()
    try:
        kernels, = directory.rglob("kernel_details.csv")
        trace, = directory.rglob("trace_view.json")
        data = kernels.read_bytes()
        observations = _trace_rows(data, trace.read_bytes(), matches, len(layouts))
        checksum = hashlib.sha256(data).hexdigest()
    except (ValueError, KeyError, AttributeError, OSError, TypeError, csv.Error):
        return {"status": "unavailable", "reason": "trace-association"}
    for layout, row in zip(layouts, observations):
        layout["deviceTrace"] = row
    return {"status": "completed", "sha256": checksum}


def prepare_paired_calls(adapter, implementation, problem, case, torch):
    """Restart input generation after each implementation has been loaded."""
    seed = case["seed"]
    random.seed(seed)
    torch.manual_seed(seed)
    torch.npu.manual_seed_all(seed)
    units = list(adapter.prepare_calls(implementation, problem, case_id=case["caseId"], seed=seed,
                                       rtol=case["rtol"], atol=case["atol"]))
    # Only the adapter knows which arguments are inputs and which are output buffers.
    digests = {}
    if hasattr(adapter, "replay_input_sha256"):
        for name, _, invoke, _ in units:
            digest = adapter.replay_input_sha256(name, invoke)
            if not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest):
                raise ValueError(f"Invalid replay input SHA-256 for invocation {name}")
            digests[name] = digest
    return units, digests


def _incumbent(spec, adapter, problem, case, load, directory, torch, candidate_inputs):
    path = Path(spec["source"])
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != spec["sha256"]:
        raise ValueError("Incumbent source digest mismatch")
    # Shared symbols could resolve both entry points to the same implementation.
    source = adapter.isolate_incumbent(raw.decode("utf-8"))
    if not isinstance(source, str) or not source.strip() or source.encode() == raw:
        raise ValueError("Replay adapter must isolate incumbent symbols")
    private = Path(directory) / "incumbent.py"
    private.write_text(source, encoding="utf-8")
    incumbent = load(private, private.parent)
    units, inputs = prepare_paired_calls(adapter, incumbent, problem, case, torch)
    if [u[0] for u in units] != case["invocationIds"]:
        raise ValueError("Incumbent replay order mismatch")
    for name in case["invocationIds"]:
        if inputs.get(name) != candidate_inputs.get(name):
            raise ValueError(f"Paired input digest mismatch for invocation {name}")
    for _, reset, invoke, verify in units:
        reset()
        result = invoke()
        torch.npu.synchronize()
        verify(result)
    return units, hashlib.sha256(source.encode()).hexdigest()


def measure(options, torch, units, adapter, problem, case, load, positive, profile_root=Path("."), *,
            candidate_inputs=None):
    """Start paired timing only after both implementations pass every recorded precision check."""
    spec = options.get("incumbent")
    with tempfile.TemporaryDirectory() as directory:
        arms = {"B": units}
        if spec:
            arms["A"], runtime_hash = _incumbent(spec, adapter, problem, case, load, directory, torch,
                                                 candidate_inputs or {})
            case["paired"] = {k: spec[k] for k in ("measurementRef", "candidateRef", "sha256")}
            case["paired"].update(runtimeSha256=runtime_hash, order=[], warmupOrder=[], samplesMs=[], warmupSamplesMs=[])
        case["warmupSamplesMs"] = []
        torch.npu.synchronize()
        for count, samples, sequence in ((case["warmup"], "warmupSamplesMs", "warmupOrder"),
                                         (case["repeat"], "samplesMs", "order")):
            for index in range(count):
                order = "AB" if index % 2 == 0 else "BA"
                if spec:
                    case["paired"][sequence].append(order)
                for arm in order if spec else "B":
                    target = case if arm == "B" else case["paired"]
                    context = None
                    if spec:
                        phase = "warmup" if sequence == "warmupOrder" else "measure"
                        context = (f"incumbent={spec['sha256']} phase={phase} iteration={index + 1} "
                                   f"order={order} arm={arm}")
                    target[samples].append(_window(torch, arms[arm], positive, context))
        for item in [case, case["paired"]] if spec else [case]:
            item["meanMs"] = sum(item["samplesMs"]) / case["repeat"]
        if options["profileLayouts"]:
            try:
                groups = _groups(units, lambda ident: adapter.layout_key(problem, ident))
            except (AttributeError, TypeError, ValueError, LookupError):
                case.update(precisionPassed=True, layoutUnavailable="unsupported-layout")
                return
            case["layouts"] = _diagnose(torch, groups, case["warmup"], case["repeat"], positive)
            if hasattr(adapter, "matches_layout_kernel"):
                case["layoutTrace"] = _profile(torch, case["layouts"], units, adapter.matches_layout_kernel,
                                               profile_root / "recorded-layouts")
        case["precisionPassed"] = True
