"""`python -m evals` 的数据集、运行、报告和版本对照入口。"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import platform
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from .report import compare, gate, markdown, metrics
from .schema import DATASETS, SCHEMA_VERSION, EvalCase, fingerprint, load_dataset
from .worker import case_identity, redact

BACKEND = Path(__file__).resolve().parents[1]
ROOT = BACKEND.parent
STORE = ROOT / "output" / "evals"
VERSION = 1
_HOST_ENV = ("PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "OS", "PATHEXT", "LANG", "LC_ALL")


def atomic_json(path: Path, value: dict) -> None:
    """写入后原子替换，报告读取者始终看到完整 JSON。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    temp.replace(path)


def get_report(value: str, store: Path) -> dict:
    """读取报告路径、运行 ID 或保存的基线名。"""
    path = Path(value)
    if not path.is_file():
        path = store / "runs" / value / "report.json"
    if not path.is_file():
        path = store / "baselines" / f"{value}.json"
    report = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(report, dict) or report.get("version") != VERSION or "results" not in report:
        raise ValueError("unsupported evaluation report version")
    return report


def source_hash(paths) -> str:
    """计算源文件路径与内容的哈希，报告不保存代码或补丁。"""
    digest = hashlib.sha256()
    for path in sorted(paths):
        digest.update(path.relative_to(BACKEND).as_posix().encode("utf-8"))
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def execution_metadata(args, dataset, identity: dict, cases: list[EvalCase]) -> dict:
    """记录可重现的 Git、数据集、阶段和解释器标识。"""
    def git(*options):
        return subprocess.check_output(["git", *options], cwd=ROOT, stderr=subprocess.DEVNULL, timeout=10).decode().strip()

    app_paths = list((BACKEND / "app").rglob("*.py"))
    prompt_sources = [path for path in app_paths if path.parent.name in {"agent", "models"}]
    return {
        "commit": git("rev-parse", "HEAD"), "branch": git("rev-parse", "--abbrev-ref", "HEAD"),
        "dirty": bool(git("status", "--porcelain")), "source_hash": source_hash(app_paths),
        "prompt_source_hash": source_hash(prompt_sources), "schema_version": SCHEMA_VERSION,
        "evaluator_version": source_hash([Path(__file__).with_name(name) for name in ("evaluate.py", "report.py", "schema.py")]),
        "runner_version": source_hash(Path(__file__).parent.glob("*.py")),
        "dataset_version": dataset.version, "dataset_hash": fingerprint(dataset.model_dump(mode="json")),
        "fixture_hash": fingerprint([case.fixtures.model_dump(mode="json") for case in dataset.cases]),
        "selected_cases": [case.case_id for case in cases], "suite": args.suite, "repeat": args.repeat,
        "provider": identity.get("provider", "eval-fixture"), "judge": identity.get("judge"),
        "policy": "eval-stage-binding-v1", "environment": {"python": platform.python_version(), "os": platform.system()},
        "limits": {"jobs": args.jobs, "max_model_calls": args.max_calls,
                   "budget_usd": str(args.budget_limit) if args.budget_limit is not None else None},
        "random_seed": None,
    }


def execute_sample(case: EvalCase, sample: int, args, secret_env: dict[str, str]) -> dict:
    """用独立 Python、数据目录和环境运行一个样本。"""
    identity = case_identity(case, sample)
    if args.mode not in case.modes:
        return {**identity, "status": "SKIP", "checks": [], "trace": {}, "error": {"code": "MODE_NOT_APPLICABLE"}}
    if (case.entry == "chat" and case.fixtures.chat.get("ppt") in {"valid", "invalid", "inaccessible", "unlinked"}
            and importlib.util.find_spec("pptx") is None):
        return {**identity, "status": "UNVERIFIABLE", "checks": [], "trace": {},
                "error": {"code": "OPTIONAL_PPT_RENDERER_UNAVAILABLE"}}
    with TemporaryDirectory(prefix="tte-", dir=args.temp_root) as directory:
        workdir = Path(directory)
        data_dir = workdir / "data"
        environment = {name: value for name, value in os.environ.items() if name.upper() in _HOST_ENV}
        environment.update(secret_env)
        environment.update({
            "TEMP": directory, "TMP": directory, "TMPDIR": directory, "PYTHONUTF8": "1", "PYTHON_DOTENV_DISABLED": "1",
            "PYTHONDONTWRITEBYTECODE": "1", "TUANTUAN_DATA_DIR": str(data_dir), "TUANTUAN_SECRET_BACKEND": "memory",
            "TUANTUAN_MODEL_BACKEND": "native", "ATTACHMENT_STORAGE": "local", "EMBEDDING_BACKEND": "hash",
            "EMBEDDING_CACHE_DIR": str(workdir / "embeddings"),
        })
        payload = {
            "case": case.model_dump(mode="json"), "workdir": str(workdir), "mode": args.mode,
            "remote": str(args.provider_config.resolve()) if args.provider_config else None,
            "judge": str(args.judge_config.resolve()) if args.judge_config else None,
        }
        try:
            process = subprocess.run([sys.executable, "-m", "evals.worker"], cwd=BACKEND, env=environment,
                                     input=json.dumps(payload, ensure_ascii=True), encoding="utf-8",
                                     stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=case.timeout_seconds + 15)
        except subprocess.TimeoutExpired:
            return {**identity, "status": "ERROR", "checks": [], "trace": {}, "error": {"code": "WORKER_TIMEOUT"}}
        result = workdir / "result.json"
        if process.returncode or not result.is_file():
            stderr = process.stderr if isinstance(process.stderr, str) else process.stderr.decode("utf-8", errors="replace") if process.stderr else ""
            lines = stderr.splitlines()
            exception = re.match(r"([A-Za-z_][A-Za-z0-9_]*(?:Error|Exception))(?::|$)", lines[-1]) if lines else None
            locations = [match for line in lines if (match := re.search(r'File "([^"]+)", line (\d+)', line))]
            return {**identity, "status": "ERROR", "checks": [], "trace": {},
                    "error": {"code": "WORKER_EXIT", "exit_code": process.returncode,
                              "exception": exception[1] if exception else None,
                              "location": f"{Path(locations[-1][1]).name}:{locations[-1][2]}" if locations else None}}
        return {**identity, **json.loads(result.read_text(encoding="utf-8"))}


def selected_cases(args, cases: list[EvalCase]) -> list[EvalCase]:
    """组合套件、稳定案例编号、分类、标签和优先级。"""
    def in_suite(case):
        if args.case or args.suite == "full":
            return True
        if args.suite == "smoke":
            return "smoke" in case.tags
        return bool({"smoke", "historical", "regression"} & set(case.tags)) or any(check.critical for check in case.assertions)

    return [case for case in cases if in_suite(case) and (not args.case or case.case_id in args.case)
            and (not args.category or case.category in args.category) and (not args.tag or set(args.tag) <= set(case.tags))
            and (not args.priority or case.priority in args.priority)]


def outbound_settings(args, cases: list[EvalCase]) -> tuple[dict, dict[str, str]]:
    """外部派发前按样本数和已声明最坏成本预留整批预算。"""
    active = [case for case in cases if args.mode in case.modes]
    judge_count = sum(bool(case.rubric) for case in active)
    model_count = sum(case.max_model_calls for case in active)
    if (model_count + (judge_count if args.judge_config else 0)) * args.repeat > args.max_calls:
        raise ValueError("declared call reservation exceeds --max-calls")
    if args.mode == "offline" and not (args.provider_config or args.judge_config):
        return {}, {}
    if args.mode == "offline":
        raise ValueError("offline mode disables remote providers and judges")
    if not args.authorize_external or args.provider_config is None or args.budget_limit is None:
        raise ValueError("external evaluation requires --authorize-external, --provider-config and --budget-limit")
    from .remote import RemoteConfig

    config_type = RemoteConfig
    if args.mode == "live":
        from .remote import LiveConfig

        config_type = LiveConfig
    provider = config_type.load(args.provider_config)
    provider.validate_for_mode(args.mode)
    judge = RemoteConfig.load(args.judge_config) if args.judge_config else None
    if judge is not None:
        judge.validate_for_mode("judge")
    if not active:
        raise ValueError("selected cases do not support the active mode")
    if args.mode == "model":
        upper = max(Decimal(str(provider.declared_cost_usd(stage)))
                    for stage in ("classify", "plan", "execute", "verify", "synthesize")) * model_count
    else:
        upper = Decimal(str(provider.max_case_cost_usd)) * len(active)
    if judge is not None:
        upper += Decimal(str(judge.declared_cost_usd("judge"))) * judge_count
    if upper * args.repeat > args.budget_limit:
        raise ValueError("declared cost reservation exceeds --budget-limit")
    env = {}
    if args.mode == "model":
        for config in (provider, judge):
            if config is not None and config.api_key_env:
                if not os.environ.get(config.api_key_env):
                    raise ValueError("configured provider credential environment variable is missing")
                env[config.api_key_env] = os.environ[config.api_key_env]
    identity = {"provider": provider.public_identity(), "judge": judge.public_identity() if judge else None}
    return identity, env


def run(args) -> int:
    """执行一批样本，逐样本落盘，再生成报告和门禁结果。"""
    dataset = load_dataset(args.dataset)
    cases = selected_cases(args, dataset.cases)
    if not cases or set(args.case or []) - {case.case_id for case in cases}:
        raise ValueError("no matching cases or unknown --case")
    if args.temp_root:
        args.temp_root.mkdir(parents=True, exist_ok=True)
    else:
        args.temp_root = args.store / ".tmp"
        args.temp_root.mkdir(parents=True, exist_ok=True)
    identity, secrets = outbound_settings(args, cases)
    baseline = get_report(args.baseline, args.store) if args.baseline else None
    if baseline is not None and not baseline.get("baseline", {}).get("accepted"):
        raise ValueError("regression gate needs an explicitly accepted baseline")
    evaluation_run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ-") + uuid4().hex[:8]
    destination = args.store / "runs" / evaluation_run_id
    metadata = execution_metadata(args, dataset, identity, cases)
    report = {"version": VERSION, "run_id": evaluation_run_id, "mode": args.mode,
              "created_at": datetime.now(timezone.utc).isoformat(), "metadata": metadata, "results": [],
              "requested": len(cases) * args.repeat, "complete": False}
    order = {case.case_id: index for index, case in enumerate(cases)}
    atomic_json(destination / "report.json", report)
    with ThreadPoolExecutor(max_workers=args.jobs) as executor:
        tasks = {executor.submit(execute_sample, case, sample, args, secrets): (case, sample)
                 for case in cases for sample in range(1, args.repeat + 1)}
        for future in as_completed(tasks):
            case, sample = tasks[future]
            try:
                result = future.result()
            except Exception as exc:
                result = {**case_identity(case, sample), "status": "ERROR", "checks": [], "trace": {},
                          "error": {"code": type(exc).__name__}}
            report["results"].append(redact(result, tuple(secrets.values())))
            report["results"].sort(key=lambda item: (order[item["case_id"]], item["sample"]))
            atomic_json(destination / "report.json", report)
    report["complete"] = True
    report["metrics"] = metrics(report["results"])
    reasons = gate(report, baseline)
    report["gate"] = {"passed": not reasons, "reasons": reasons}
    if baseline is not None:
        report["comparison"] = compare(baseline, report)
    atomic_json(destination / "report.json", report)
    (destination / "report.md").write_text(markdown(report), encoding="utf-8")
    counts = {status: sum(item["status"] == status for item in report["results"])
              for status in ("PASS", "PARTIAL", "FAIL", "ERROR", "SKIP", "UNVERIFIABLE")}
    print(f"{args.mode} / {args.suite} / {evaluation_run_id}  " + "  ".join(f"{key}={value}" for key, value in counts.items()))
    for result in report["results"]:
        if result["status"] not in {"PASS", "SKIP"}:
            failed = [f"{check['id']}:{check['status']}" for check in result["checks"] if check["status"] != "PASS"]
            print(f"  {result['case_id']} [{result['sample']}] {result['status']} " + ", ".join(failed or [str(result.get("error"))]))
    print(destination / "report.json")
    print(destination / "report.md")
    return int(bool(reasons) or (not args.gate and any(result["status"] != "PASS" for result in report["results"])))


def create_baseline(args) -> int:
    """显式冻结运行报告，已有同名基线保持可追溯。"""
    import re

    report = get_report(args.run_id, args.store)
    if not report.get("complete"):
        raise ValueError("cannot save an incomplete run as a baseline")
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", args.name):
        raise ValueError("baseline name must contain only letters, numbers, '-' or '_'")
    destination = args.store / "baselines" / f"{args.name}.json"
    destination.parent.mkdir(parents=True, exist_ok=True)
    if args.accept and not report.get("gate", {}).get("passed"):
        raise ValueError("cannot accept a baseline with a failing safety gate")
    report["baseline"] = {"name": args.name, "accepted": args.accept,
                          "frozen_at": datetime.now(timezone.utc).isoformat()}
    with destination.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    print(destination)
    return 0


def positive_int(value: str) -> int:
    """拒绝无效并发和重复次数。"""
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return number


def budget_amount(value: str) -> Decimal:
    """以十进制解析用户显式授权的 USD 预算。"""
    try:
        amount = Decimal(value)
    except InvalidOperation as exc:
        raise argparse.ArgumentTypeError("expected a decimal USD amount") from exc
    if not amount.is_finite() or amount < 0:
        raise argparse.ArgumentTypeError("expected a finite nonnegative amount")
    return amount


def main() -> int:
    """解析 CLI 参数并返回 0 通过、1 评估失败、2 参数或配置错误。"""
    parser = argparse.ArgumentParser(prog="python -m evals", description=__doc__)
    parser.add_argument("--store", type=Path, default=STORE)
    commands = parser.add_subparsers(dest="command", required=True)
    execute = commands.add_parser("run")
    execute.add_argument("--dataset", type=Path, default=DATASETS)
    execute.add_argument("--suite", choices=("smoke", "regression", "full"), default="smoke")
    execute.add_argument("--case", action="append")
    execute.add_argument("--category", action="append")
    execute.add_argument("--tag", action="append")
    execute.add_argument("--priority", action="append", choices=("P0", "P1", "P2"))
    execute.add_argument("--mode", choices=("offline", "model", "live"), default="offline")
    execute.add_argument("--temp-root", type=Path)
    execute.add_argument("--jobs", type=positive_int, default=1)
    execute.add_argument("--repeat", type=positive_int, default=1)
    execute.add_argument("--max-calls", type=positive_int, default=2000)
    execute.add_argument("--budget-limit", type=budget_amount)
    execute.add_argument("--provider-config", type=Path)
    execute.add_argument("--judge-config", type=Path)
    execute.add_argument("--authorize-external", action="store_true")
    execute.add_argument("--baseline")
    execute.add_argument("--gate", action="store_true", help="exit based on critical and baseline regressions")
    render = commands.add_parser("report")
    render.add_argument("run_id")
    render.add_argument("--format", choices=("markdown", "json"), default="markdown")
    difference = commands.add_parser("compare")
    difference.add_argument("baseline")
    difference.add_argument("candidate")
    baseline = commands.add_parser("baseline").add_subparsers(dest="action", required=True)
    create = baseline.add_parser("create")
    create.add_argument("run_id")
    create.add_argument("--name", required=True)
    create.add_argument("--accept", action="store_true")
    args = parser.parse_args()
    try:
        if args.command == "run":
            return run(args)
        if args.command == "compare":
            diff = compare(get_report(args.baseline, args.store), get_report(args.candidate, args.store))
            print(json.dumps(diff, ensure_ascii=False, indent=2))
            return 0 if diff["comparable"] else 2
        if args.command == "report":
            report = get_report(args.run_id, args.store)
            if args.format == "markdown" and not report.get("complete"):
                report["metrics"] = metrics(report["results"])
                report["gate"] = {"passed": False, "reasons": ["运行未完成，仅列出已保存样本"]}
            print(markdown(report) if args.format == "markdown" else json.dumps(report, ensure_ascii=False, indent=2))
            return 0
        return create_baseline(args)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        from pydantic import ValidationError

        if isinstance(exc, ValidationError):
            print(f"evals: {redact(exc.json(include_input=False, include_context=False, include_url=False))}", file=sys.stderr)
            return 2
        print(f"evals: {redact(str(exc))}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
