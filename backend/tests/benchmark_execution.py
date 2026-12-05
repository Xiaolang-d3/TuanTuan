"""Compare offline execution checks against another checkout using the same Python.

Run from backend: python tests/benchmark_execution.py --baseline ../other/backend
Each sample starts a fresh pytest process. Times are pytest call durations (not
process startup or fixture setup), and include local mocked workflow assertions.
"""
from __future__ import annotations

import argparse
import json
import math
import platform
import statistics
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path


CASES = {
    "image": "tests/test_chat_image_skill.py::test_image_skill_publishes_checked_asset_in_original_run[pass]",
    "read_only_resume": (
        "tests/test_agent_task_react.py::"
        "test_library_checkpoint_carries_evidence_and_avoids_repeating_completed_reads[decision]"
    ),
    "pptx": "tests/test_quick_ppt_jobs.py::test_hosted_worker_exports_real_pptx_without_docker[asyncio-3]",
}


def summarize(samples: list[float | None]) -> dict:
    durations = sorted(value for value in samples if value is not None)
    return {
        "passed": len(durations),
        "samples": len(samples),
        "median_ms": round(statistics.median(durations), 1) if durations else None,
        "p95_ms": round(durations[math.ceil(len(durations) * .95) - 1], 1) if durations else None,
    }


def check(backend: Path, output: Path) -> dict[str, float | None]:
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-o", "junit_duration_report=call",
         "--basetemp", str(output.parent / "pytest"), "--junitxml", str(output), *CASES.values()],
        cwd=backend, capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if result.returncode != 0:
        raise SystemExit(result.stdout + result.stderr)
    tests = {node.get("name"): node for node in ET.parse(output).iter("testcase")}
    return {
        name: None if tests[node_id.split("::")[1]].find("skipped") is not None
        else float(tests[node_id.split("::")[1]].attrib["time"]) * 1000
        for name, node_id in CASES.items()
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, help="对照工作树的 backend 路径")
    parser.add_argument("--samples", type=int, default=10)
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples 必须大于零")
    roots = {"current": Path(__file__).resolve().parents[1]}
    if args.baseline:
        roots["baseline"] = args.baseline.resolve()
    results = {name: {case: [] for case in CASES} for name in roots}
    with tempfile.TemporaryDirectory(prefix="tt-bench-") as directory:
        report = Path(directory) / "results.xml"
        for index in range(args.samples + 1):
            for name, root in (roots.items() if index % 2 == 0 else reversed(roots.items())):
                measurements = check(root, report)
                if index:
                    for case, duration in measurements.items():
                        results[name][case].append(duration)
    summary = {name: {case: summarize(values) for case, values in cases.items()} for name, cases in results.items()}
    print(json.dumps({"python": sys.version.split()[0], "platform": platform.platform(), "warmups_per_checkout": 1,
                      "metric": "offline pytest call duration", "results": summary}, indent=2))
    if any(metric["passed"] != args.samples for cases in summary.values() for metric in cases.values()):
        raise SystemExit("存在跳过的基准用例，请核对测试依赖")


if __name__ == "__main__":
    main()
