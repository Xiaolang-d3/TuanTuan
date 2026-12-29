"""Contracts for CI artifact uploads and candidate provenance."""
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[2]


def workflow(name):
    return yaml.load((ROOT / f".github/workflows/{name}.yml").read_text(encoding="utf-8"), Loader=yaml.BaseLoader)

def test_pull_requests_do_not_require_artifact_uploads_for_success():
    jobs = workflow("ci")["jobs"]
    frontend = jobs["frontend-unit"]["steps"]
    build = jobs["frontend-build"]["steps"]
    for steps, directory, command in [(frontend, "frontend", "npm run test"), (build, "frontend", "npm run build"),
                                      (frontend, "admin", "npm run test"), (frontend, "admin", "npm run build")]:
        commands = [s["run"].splitlines()[-1].strip() for s in steps if s.get("working-directory") == directory]
        assert commands.index("npm ci") < commands.index(command)
    cache = next(s for s in frontend if s.get("uses", "").startswith("actions/setup-node@"))
    assert cache["with"]["cache-dependency-path"].splitlines() == ["frontend/package-lock.json", "admin/package-lock.json"]
    build_artifact = next(step for step in build if step.get("name") == "Upload frontend dist")
    assert build_artifact["if"] == "github.event_name != 'pull_request'"
    assert build_artifact["with"]["name"] == "frontend-dist"
    assert build_artifact["with"]["path"] == "frontend/dist"
    admin = next(step for step in frontend if step.get("name") == "Upload admin console dist")
    assert admin["if"] == build_artifact["if"]
    assert admin["with"]["name"] == "admin-dist" and admin["with"]["path"] == "admin/dist"
    assert admin["with"]["if-no-files-found"] == build_artifact["with"]["if-no-files-found"] == "error"
    assert int(build_artifact["with"]["retention-days"]) == 14

    backend = jobs["backend-tests"]["steps"]
    assert any("-m pytest" in step.get("run", "") for step in backend)
    report = next(step for step in backend if step.get("name") == "Upload backend test report")
    assert report["if"] == "failure()"
    assert int(report["with"]["retention-days"]) == 7


def test_candidate_build_artifact_is_still_used_for_acceptance_and_deployment():
    ci = workflow("ci")["jobs"]
    frontend = next(step for step in ci["frontend-build"]["steps"] if step.get("name") == "Upload frontend dist")
    acceptance = next(step for step in ci["frontend-e2e"]["steps"] if step.get("name") == "Restore frontend dist")
    cd = workflow("cd")["jobs"]["publish"]
    deployment = next(step for step in cd["steps"] if step.get("uses", "").startswith("actions/download-artifact@"))
    release = workflow("release")["jobs"]["publish"]
    publication = next(step for step in release["steps"] if step.get("name") == "Download frontend dist")
    assert frontend["with"]["name"] == acceptance["with"]["name"]
    assert frontend["with"]["name"] == deployment["with"]["name"] == publication["with"]["name"]
    assert deployment["with"]["run-id"] == "${{ github.event.workflow_run.id }}"
    admin = next(s for s in cd["steps"] if s.get("with", {}).get("name") == "admin-dist")
    assert admin["with"]["run-id"] == deployment["with"]["run-id"]
    assert admin["with"]["path"] == "admin/dist"


def test_candidate_is_accepted_before_publication_and_ships_its_evidence():
    steps = workflow("cd")["jobs"]["publish"]["steps"]
    names = [step.get("name", "") for step in steps]
    package = names.index("Package the exact code, frontend and admin console that passed CI")
    accept = names.index("Accept the packaged release against the legacy auth database upgrade")
    publish = names.index("Publish an immutable deployment candidate")
    assert package < accept < publish
    assert "candidate_acceptance.py --output /tmp/tuantuan-release" in steps[accept]["run"]
    assert "-r backend/requirements-lock.txt" in steps[accept]["run"]
    assert steps[accept]["if"] == steps[publish]["if"]
    upload, create = (line for line in steps[publish]["run"].splitlines() if "app.tar.gz" in line)
    assert "gh release upload" in upload and "gh release create" in create
    assert "/tmp/tuantuan-release/acceptance.json" in upload and "/tmp/tuantuan-release/acceptance.json" in create
