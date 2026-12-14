import contextlib
import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

runtime = Path(__file__).resolve().parents[2] / 'src/plugins/benchmarks/operator/kernel/runtime'
spec = importlib.util.spec_from_file_location('precision', runtime / 'precision.py')
sys.path.insert(0, str(runtime))
precision = importlib.util.module_from_spec(spec)
spec.loader.exec_module(precision)


class FullCall(unittest.TestCase):
    def replay(self, mismatch=False, prepare_override=None, candidate='candidate'):
        calls = []
        class Event:
            def __init__(self, *, enable_timing):
                assert enable_timing
            def record(self):
                calls.append('event')
            def elapsed_time(self, end):
                assert calls[-1] == 'sync'
                return 3.5

        npu = SimpleNamespace(Event=Event, synchronize=lambda: calls.append('sync'),
                              is_available=lambda: True, set_device=lambda _: None,
                              manual_seed_all=lambda seed: calls.append(('npu-seed', seed)))
        torch = SimpleNamespace(npu=npu, manual_seed=lambda seed: calls.append(('seed', seed)), inference_mode=contextlib.nullcontext)
        def prepare(candidate, problem, *, case_id, seed, rtol, atol):
            self.assertEqual((candidate, problem, case_id, seed, rtol, atol), ('candidate', 'problem', 'case', 7, .001, .002))
            calls.append('prepare')
            def unit(name):
                def verify(result):
                    calls.append('check-' + name)
                    if mismatch:
                        raise AssertionError('incorrect output buffer')
                    self.assertEqual(result, name)
                def invoke():
                    calls.append('run-' + name)
                    return name
                return (name, lambda: calls.append('reset-' + name), invoke, verify)
            return [unit('a'), unit('b')]
        modules = {'problem': 'problem', 'candidate': candidate, 'adapter': SimpleNamespace(prepare_calls=prepare_override or prepare)}
        request = dict(operation='full-call', candidate='candidate', candidateRoot='root', dataRoot='data',
                       problem='problem', replay='adapter', seeds=[7], caseId='case',
                       warmup=1, repeat=2, rtol=.001, atol=.002, hashes={'adapter': 'sha'})
        original_load = precision.load_module
        with patch.object(precision, 'verify_hashes'), patch.dict(sys.modules, {'torch': torch, 'torch_npu': SimpleNamespace()}), \
                patch.object(precision, 'load_task_module', side_effect=lambda path, _: modules[path]), \
                patch.object(precision, 'load_module') as load:
            def fake_load(path, name):
                if str(path).endswith('strict.py'):
                    return SimpleNamespace(observe_environment=lambda *_: {'device': 'test'})
                return original_load(path, name)
            load.side_effect = fake_load
            return precision.evaluate(request), calls

    def test_in_place_reset_and_all_recorded_calls_share_each_event_window(self):
        result, calls = self.replay()
        self.assertEqual(result['status'], 'passed')
        self.assertEqual(result['fullCall']['invocationIds'], ['a', 'b'])
        self.assertEqual(result['fullCall']['samplesMs'], [3.5, 3.5])
        self.assertEqual(result['fullCall']['meanMs'], 3.5)
        window = ['event', 'reset-a', 'run-a', 'reset-b', 'run-b', 'event', 'sync']
        self.assertEqual(calls[calls.index('event'):], window * 3)
        self.assertEqual(calls[:3], [('seed', 7), ('npu-seed', 7), 'prepare'])
        self.assertEqual(calls.count('prepare'), 1)

    def test_precision_failure_records_case_without_timing(self):
        result, calls = self.replay(mismatch=True)
        self.assertEqual(result['status'], 'incorrect')
        self.assertEqual(result['fullCall']['samplesMs'], [])
        self.assertIsNone(result['fullCall']['meanMs'])
        self.assertNotIn('event', calls)

    def test_candidate_abi_binding_distinguishes_missing_and_incompatible_hooks_from_runtime_errors(self):
        def prepare(candidate, problem, **settings):
            from replay_contract import bind_candidate_call
            bind_candidate_call(candidate, "build")()
            invoke = bind_candidate_call(candidate, "launch", [5], {"out": 3}, invocation_id="record-3")
            return [("record-3", lambda: None, invoke, lambda result: None)]

        def launch(x, *, out):
            return x + out
        def broken(x, *, out):
            raise TypeError("device library failed inside launch")

        for candidate, hook, invocation_id in [
                (SimpleNamespace(launch=launch), "build", None),
                (SimpleNamespace(build=lambda: None, launch=42), "launch", "record-3"),
                (SimpleNamespace(build=lambda: None, launch=lambda x, y: x + y), "launch", "record-3")]:
            with self.subTest(candidate=candidate):
                result, calls = self.replay(prepare_override=prepare, candidate=candidate)
                self.assertEqual(result["status"], "incorrect")
                self.assertEqual(result["fullCall"]["candidateAbiFailure"], {"hook": hook, "invocationId": invocation_id})
                self.assertEqual(result["fullCall"]["samplesMs"], [])
                self.assertIsNone(result["fullCall"]["meanMs"])
                self.assertNotIn("event", calls)
        result, _ = self.replay(prepare_override=prepare, candidate=SimpleNamespace(build=lambda: None, launch=launch))
        self.assertEqual(result["fullCall"]["invocationIds"], ["record-3"])
        with self.assertRaisesRegex(TypeError, "device library failed"):
            self.replay(prepare_override=prepare, candidate=SimpleNamespace(build=lambda: None, launch=broken))


class RecordedTiming(unittest.TestCase):
    def profile_replay(self, directory, session, invoke=lambda key: None):
        from recorded_timing import measure

        profiler = SimpleNamespace(
            _ExperimentalConfig=lambda **kwargs: None,
            AiCMetrics=SimpleNamespace(PipeUtilization=True),
            ProfilerLevel=SimpleNamespace(Level1=True),
            ProfilerActivity=SimpleNamespace(NPU="NPU", CPU="CPU"),
            schedule=lambda **kwargs: kwargs,
            profile=lambda **kwargs: session,
            tensorboard_trace_handler=lambda dir_name: None,
        )
        event = SimpleNamespace(record=lambda: None, elapsed_time=lambda _: 2)
        npu = SimpleNamespace(Event=lambda **kwargs: event, synchronize=lambda: None)
        adapter = SimpleNamespace(layout_key=lambda _, key: key, matches_layout_kernel=lambda name, _: name == "target")
        units = [(key, lambda: None, lambda key=key: invoke(key), lambda _: None) for key in ("x", "y")]
        case = dict(warmup=5, repeat=20, samplesMs=[])
        with patch.dict(sys.modules, {"torch_npu": SimpleNamespace(profiler=profiler)}):
            measure(dict(profileLayouts=True), SimpleNamespace(npu=npu), units, adapter, None, case,
                    None, float, Path(directory))
        return case

    def test_profiler_unavailable_on_entry_keeps_completed_replay(self):
        import tempfile

        @contextlib.contextmanager
        def unsupported():
            raise NotImplementedError("profiling unsupported")
            yield

        with tempfile.TemporaryDirectory() as directory:
            case = self.profile_replay(directory, unsupported())
        self.assertEqual(case["layoutTrace"], {"status": "unavailable", "reason": "profiler-setup"})
        self.assertTrue(case["precisionPassed"])
        self.assertEqual(case["samplesMs"], [2] * 20)

    def test_profiler_device_and_capture_failures_propagate(self):
        import tempfile

        @contextlib.contextmanager
        def capture(failure):
            if failure == "start":
                raise RuntimeError("device failed to start")
            yield SimpleNamespace(step=lambda: None)
            raise NotImplementedError("capture failed on exit")

        for stage, error in (("start", RuntimeError), ("exit", NotImplementedError)):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as directory:
                with self.assertRaisesRegex(error, stage):
                    self.profile_replay(directory, capture(stage))

    def test_layout_trace_requires_one_match_in_each_invocation(self):
        import hashlib
        import json
        import tempfile

        def run(directory, first, second, missing_trace=False):
            kernels = {"x": first, "y": second}
            rows = ["Device_id,Stream ID,Name,Start Time(us),Duration(us)\n"]
            events = []
            step = None

            def advance():
                nonlocal step
                events.append(dict(ph="X", name=f"ProfilerStep#{step}", pid=1, tid=1, ts=100 * step, dur=100))
                step += 1

            def launch(key):
                if step is None:
                    return
                for stream, start, duration in kernels[key]:
                    seq = len(rows)
                    rows.append(f"0,{stream},target,{start},{duration}\n")
                    events.extend([
                        dict(ph="X", name="target", pid=2, tid=stream, ts=start, dur=duration),
                        dict(ph="s", name="torch_to_npu", pid=1, tid=1, ts=100 * step + seq, id=seq),
                        dict(ph="f", name="torch_to_npu", pid=2, tid=stream, ts=start, id=seq),
                    ])

            @contextlib.contextmanager
            def capture():
                nonlocal step
                step = 0
                yield SimpleNamespace(step=advance)
                root = Path(directory) / "recorded-layouts"
                (root / "kernel_details.csv").write_text(rows[0] + "".join(reversed(rows[1:])))
                if not missing_trace:
                    (root / "trace_view.json").write_text(json.dumps(events))

            return self.profile_replay(directory, capture(), launch)

        first, second = (7, 110, 6), (7, 310, 9)
        for scenario in [([first, second], []), ([first], []), ([first], [first]),
                         ([first], [(8, 310, 9)]), ([first], [(7, 310, "nan")]), ([first], [second], True)]:
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                case = run(directory, *scenario)
                self.assertEqual(case["layoutTrace"], {"status": "unavailable", "reason": "trace-association"})
                self.assertTrue(all("deviceTrace" not in row for row in case["layouts"]))
                self.assertEqual(case["samplesMs"], [2] * 20)
        with tempfile.TemporaryDirectory() as directory:
            case = run(directory, [first], [second])
            raw = (Path(directory) / "recorded-layouts" / "kernel_details.csv").read_bytes()
            self.assertEqual(case["layoutTrace"], {"status": "completed", "sha256": hashlib.sha256(raw).hexdigest()})
            self.assertEqual([row["deviceTrace"]["durationUs"] for row in case["layouts"]], [6, 9])

    def test_optional_profiler_isolated_from_scoring_and_device_failure(self):
        import tempfile
        from recorded_timing import measure

        event = SimpleNamespace(record=lambda: None, elapsed_time=lambda _: 2)
        npu = SimpleNamespace(Event=lambda **kwargs: event, synchronize=lambda: None)
        adapter = SimpleNamespace(layout_key=lambda *_: "wide", matches_layout_kernel=lambda *_: True)
        with tempfile.TemporaryDirectory() as directory:
            def run(invoke):
                case = dict(warmup=5, repeat=20, samplesMs=[])
                units = [("0", lambda: None, invoke, lambda _: None)]
                measure(dict(profileLayouts=True), SimpleNamespace(npu=npu), units, adapter, None, case,
                        None, float, Path(directory))
                return case

            with patch.dict(sys.modules, {"torch_npu": SimpleNamespace(profiler=SimpleNamespace())}):
                case = run(lambda: None)
                self.assertEqual(case["layoutTrace"], {"status": "unavailable", "reason": "profiler-setup"})
                self.assertTrue(case["precisionPassed"])
                self.assertEqual(case["samplesMs"], [2] * 20)
                self.assertEqual(len(case["layouts"][0]["samples"]), 20)
            launches = 0

            def fault():
                nonlocal launches
                launches += 1
                if launches > 25:
                    raise RuntimeError("device fault")

            with self.assertRaisesRegex(RuntimeError, "device fault"):
                run(fault)
            del adapter.layout_key
            self.assertEqual(run(lambda: None)["layoutUnavailable"], "unsupported-layout")

    def test_interleaves_verified_calls_and_diagnoses_only_representatives(self):
        from recorded_timing import measure
        import hashlib
        import tempfile
        events = []
        class Event:
            def __init__(self, **kwargs):
                pass

            def record(self):
                pass

            def elapsed_time(self, end):
                return 2 if events[-1].startswith("A") else 1

        def units(role):
            def unit(key):
                return (key, lambda: events.append("reset"), lambda: events.append(role + key),
                        lambda _: events.append("verify-" + key))
            return [unit(key) for key in ("1", "2", "3")]

        torch = SimpleNamespace(npu=SimpleNamespace(Event=Event, synchronize=lambda: None))
        adapter = SimpleNamespace(isolate_incumbent=lambda raw: raw + "#distinct",
                                  prepare_calls=lambda *a, **kw: units("A"),
                                  layout_key=lambda _, key: "narrow" if key == "3" else "wide")
        case = dict(invocationIds=["1", "2", "3"], warmup=1, repeat=2, caseId="case", seed=7, rtol=.01,
                    atol=.01, samplesMs=[])
        with tempfile.TemporaryDirectory() as directory:
            src = Path(directory) / "input.py"
            src.write_text("pass")
            spec = dict(source=str(src), sha256=hashlib.sha256(src.read_bytes()).hexdigest(),
                        measurementRef="m", candidateRef="c")
            args = (dict(profileLayouts=True, incumbent=spec), torch, units("B"), adapter, None, case,
                    lambda *_: None, precision.positive_measurement)
            measure(*args)
            self.assertEqual(case["meanMs"], 1)
            self.assertEqual(case["paired"]["meanMs"], 2)
            self.assertEqual(case["paired"]["order"], ["AB", "BA"])
            self.assertEqual([v["invocationIds"] for v in case["layouts"]], [["1", "2"], ["3"]])
            self.assertEqual([v for v in events if v.startswith("verify")], ["verify-1", "verify-2", "verify-3"])
            self.assertEqual([v for v in events if v.startswith(("A", "B"))],
                             [role + key for role in "AABABBA" for key in "123"] + ["B1"] * 3 + ["B3"] * 3)
            adapter.prepare_calls = lambda *a, **kw: reversed(units("A"))
            with self.assertRaisesRegex(ValueError, "order mismatch"):
                measure(*args)
            adapter.isolate_incumbent = lambda raw: raw
            with self.assertRaisesRegex(ValueError, "isolate"):
                measure(*args)


if __name__ == '__main__':
    unittest.main()
