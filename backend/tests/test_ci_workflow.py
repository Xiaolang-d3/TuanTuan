"""Offline contracts for Web CI and the desktop repository boundary."""
from __future__ import annotations

from pathlib import Path
import os
import shutil
import subprocess

import pytest
import yaml


ROOT = Path(__file__).resolve().parents[2]


def workflow(name):
    # GitHub's on/true/false keys must remain strings, not YAML 1.1 booleans.
    return yaml.load((ROOT / f".github/workflows/{name}.yml").read_text(encoding="utf-8"), Loader=yaml.BaseLoader)


def test_main_candidates_require_core_e2e_but_prs_only_need_fast_checks():
    config = workflow("ci")
    assert "paths" not in (config["on"]["pull_request"] or {})
    jobs = config["jobs"]
    assert all(job["runs-on"] == "ubuntu-latest" for job in jobs.values())
    for name in ("backend-tests", "frontend-unit", "frontend-build"):
        assert "if" not in jobs[name]
    e2e = jobs["frontend-e2e"]
    assert e2e["needs"] == "frontend-build"
    assert e2e["if"] == "github.event_name != 'pull_request'"
    assert e2e["runs-on"] == "ubuntu-latest" and "strategy" not in e2e
    restore = next(step for step in e2e["steps"] if step.get("uses", "").startswith("actions/download-artifact@"))
    assert restore["with"] == {"name": "frontend-dist", "path": "frontend/dist"}
    run = next(step for step in e2e["steps"] if "E2E_SUITE" in step.get("env", {}))
    assert "core-smoke.spec.ts" in run["run"]
    assert "github.event_name == 'workflow_dispatch'" in run["env"]["E2E_SUITE"]
    assert config["on"]["workflow_dispatch"]["inputs"]["e2e_suite"]["options"] == ["core", "full"]
    assert not any("npm run build" in step.get("run", "") for step in e2e["steps"])
    assert jobs["ci-gate"]["if"] == "always()"
    assert set(jobs["ci-gate"]["needs"]) == {
        "validate-ref", "backend-tests", "frontend-unit", "frontend-build", "frontend-e2e",
    }


def test_worker_comparison_is_opt_in_and_keeps_the_full_suite():
    ci = workflow("ci")
    workers = ci["on"]["workflow_dispatch"]["inputs"]["pytest_workers"]
    assert workers["options"] == ["2", "3", "4"] and workers["default"] == "2"
    assert "pytest_workers" not in ci["on"]["workflow_call"]["inputs"]
    step = next(s for s in ci["jobs"]["backend-tests"]["steps"] if s.get("name") == "Run backend tests")
    assert step["env"]["PYTEST_WORKERS"] == "${{ inputs.pytest_workers || '2' }}"
    assert 'python -m pytest tests -q -n "$PYTEST_WORKERS" --dist loadfile' in step["run"]


def test_eval_concurrency_only_changes_for_manual_runs():
    ci = workflow("ci")
    jobs = ci["on"]["workflow_dispatch"]["inputs"]["eval_jobs"]
    assert jobs["options"] == ["2", "4"] and jobs["default"] == "2"
    assert "eval_jobs" not in ci["on"]["workflow_call"]["inputs"]
    step = next(s for s in ci["jobs"]["backend-tests"]["steps"] if "-m evals" in s.get("run", ""))
    assert step["env"]["EVAL_JOBS"] == "${{ inputs.eval_jobs || '2' }}"
    assert 'run --suite smoke --mode offline --jobs "$EVAL_JOBS"' in step["run"]


def test_cd_only_exports_cli_token_to_github_cli_steps():
    cd = workflow("cd")
    publish = cd["jobs"]["publish"]
    assert "GH_TOKEN" not in cd.get("env", {})
    assert "GH_TOKEN" not in publish["env"]
    steps = [s for s in publish["steps"] if "GH_TOKEN" in s.get("env", {})]
    assert [s["name"] for s in steps] == ["Ignore superseded CI runs", "Publish an immutable deployment candidate"]
    assert all(s["env"]["GH_TOKEN"] == "${{ github.token }}" for s in steps)


def bash_executable():
    if os.name != "nt":
        return shutil.which("bash")
    git = shutil.which("git")
    if git:
        root = Path(git).resolve().parent.parent
        return next((str(path) for path in (root / "bin/bash.exe", root / "usr/bin/bash.exe") if path.is_file()), None)
    return None


@pytest.mark.parametrize("build", ["success", "failure", "cancelled", "skipped"])
@pytest.mark.parametrize("event,backend,frontend,e2e,valid", [
    ("pull_request", "success", "success", "skipped", True),
    ("push", "success", "success", "success", True),
    ("workflow_dispatch", "success", "success", "success", True),
    ("pull_request", "failure", "success", "skipped", False),
    ("pull_request", "success", "skipped", "skipped", False),
    ("push", "success", "success", "skipped", False),
    ("push", "success", "success", "failure", False),
    ("push", "success", "success", "cancelled", False),
])
def test_gate_does_not_accept_failed_checks_or_skipped_candidate_acceptance(event, backend, frontend, build, e2e, valid):
    bash = bash_executable()
    if not bash:
        pytest.skip("requires Bash")
    step = workflow("ci")["jobs"]["ci-gate"]["steps"][0]
    script = step["run"]
    for job, result in {"validate-ref": "success", "backend-tests": backend,
                        "frontend-unit": frontend, "frontend-build": build, "frontend-e2e": e2e}.items():
        script = script.replace("${{ needs." + job + ".result }}", result)
    result = subprocess.run([bash, "-c", script], env={**os.environ, "EVENT_NAME": event}, capture_output=True, text=True)
    assert (result.returncode == 0) is (valid and build == "success"), result.stderr


def test_desktop_builds_are_owned_by_the_separate_repository():
    assert not (ROOT / ".github/workflows/platform-checks.yml").exists()
    assert not (ROOT / ".github/workflows/desktop-macos.yml").exists()
    tracked = subprocess.run(
        ["git", "ls-files", "--cached", "--", "desktop/"],
        cwd=ROOT, capture_output=True, text=True, check=True,
    )
    assert not tracked.stdout.strip()
