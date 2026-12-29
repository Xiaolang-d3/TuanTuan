"""CD 发布前验收使用真实后端代码打包，不访问网络。"""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys

import pytest


SCRIPTS = Path(__file__).parents[2] / "scripts"
REVISION = "c" * 40


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


sys.path.insert(0, str(SCRIPTS))
try:
    deployment = load("deployment")
    acceptance = load("candidate_acceptance")
finally:
    sys.path.remove(str(SCRIPTS))


@pytest.fixture
def release(tmp_path):
    source = tmp_path / "source"
    shutil.copytree(Path(__file__).parents[1] / "app", source / "backend/app",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    for filename in ("backend/scripts/install_deps.sh", "backend/requirements-lock.txt",
                     "backend/requirements-ppt-lock.txt", "frontend/dist/index.html", "admin/dist/index.html"):
        path = source / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("fixture")
    return source, tmp_path / "output"


def test_passing_release_writes_evidence_bound_to_the_exact_package(release):
    source, output = release
    deployment.bundle(source, output, REVISION)
    evidence = acceptance.accept(output, REVISION)
    manifest = json.loads((output / "release.json").read_text())
    assert json.loads((output / "acceptance.json").read_text()) == evidence
    assert (evidence["policy"], evidence["source"], evidence["result"]) == ("legacy-auth-v1", "ci-bundle", "passed")
    assert (evidence["revision"], evidence["sha256"], evidence["bytes"]) == (REVISION, manifest["sha256"], manifest["bytes"])


def test_tampered_package_is_rejected_before_running_candidate_code(release):
    source, output = release
    deployment.bundle(source, output, REVISION)
    with (output / "app.tar.gz").open("ab") as archive:
        archive.write(b"!")
    with pytest.raises(ValueError, match="release.json"):
        acceptance.accept(output, REVISION)
    assert not (output / "acceptance.json").exists()


def test_wrong_revision_is_rejected(release):
    source, output = release
    deployment.bundle(source, output, REVISION)
    with pytest.raises(ValueError, match="release.json"):
        acceptance.accept(output, "d" * 40)
    with pytest.raises(ValueError, match="full commit SHA"):
        acceptance.accept(output, "abc")


def test_release_that_skips_the_auth_migration_fails_without_evidence(release):
    source, output = release
    with (source / "backend/app/workspace.py").open("a", encoding="utf-8") as workspace:
        workspace.write("\n\ndef init_auth_db():\n    return None\n")
    deployment.bundle(source, output, REVISION)
    with pytest.raises(subprocess.CalledProcessError):
        acceptance.accept(output, REVISION)
    assert not (output / "acceptance.json").exists()
