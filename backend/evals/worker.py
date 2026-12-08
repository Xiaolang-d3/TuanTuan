"""单样本子进程。先隔离配置和网络，再导入生产代码。"""
from __future__ import annotations

import asyncio
import json
import os
import re
import socket
import sys
import traceback
from contextlib import ExitStack, contextmanager
from decimal import Decimal
from pathlib import Path
from time import perf_counter
from unittest.mock import patch
from urllib.parse import urlsplit, urlunsplit

from .schema import EvalCase

_SECRET_KEYS = re.compile(r"(?:^|[_-])(?:api[_-]?key|password|secret|access[_-]?token|refresh[_-]?token|authorization|cookie|reasoning|thinking)(?:$|[_-])", re.I)
_SECRET_TEXT = re.compile(
    r"(?i)(?:\b(?:bearer|basic)\s+[A-Za-z0-9+/._=\-]{4,}|(?:api[_ -]?key|password|access[_ -]?token|secret)\s*[:=]\s*[\"']?[^\s\"',;]+|\b(?:sk|ghp|github_pat)-[A-Za-z0-9_\-]{8,})"
)
_URL = re.compile(r"https?://[^\s\[\]()<>\"']+")


def redact(value, secrets: tuple[str, ...] = ()):
    """过滤已知凭证、常见密钥字段和访问 URL 中的查询字符串。"""
    if isinstance(value, dict):
        return {key: redact(item, secrets) for key, item in value.items() if not _SECRET_KEYS.search(str(key))}
    if isinstance(value, (list, tuple)):
        return [redact(item, secrets) for item in value]
    if isinstance(value, str):
        value = _SECRET_TEXT.sub("[redacted]", value)
        for secret in secrets:
            value = value.replace(secret, "[redacted]")

        def safe_url(match: re.Match) -> str:
            try:
                parsed = urlsplit(match[0])
            except ValueError:
                return "[redacted URL]"
            return urlunsplit((parsed.scheme, parsed.netloc.rsplit("@", 1)[-1], parsed.path, "", ""))

        return _URL.sub(safe_url, value)
    return value


@contextmanager
def restricted_network(allowed: dict[tuple[str, int], set[tuple[str, int]]], denials: list[str]):
    """允许评估专用 HTTP 连接的固定地址，记录其他出站尝试。"""
    connect = socket.socket.connect
    connect_ex = socket.socket.connect_ex
    getaddrinfo = socket.getaddrinfo
    endpoints = set().union(*allowed.values())

    def check(address):
        if not isinstance(address, tuple) or tuple(address[:2]) not in endpoints:
            denials.append("connect")
            raise OSError("eval_egress_denied")

    def connect_checked(sock, address):
        check(address)
        return connect(sock, address)

    def connect_ex_checked(sock, address):
        check(address)
        return connect_ex(sock, address)

    def resolve_checked(host, port, *args, **kwargs):
        if isinstance(host, bytes):
            host = host.decode("ascii")
        numeric_port = int(port) if str(port).isdigit() else 0
        addresses = allowed.get((host, numeric_port)) or ({(host, numeric_port)} & endpoints)
        if not addresses:
            denials.append("dns")
            raise OSError("eval_egress_denied")
        return [item for ip, _ in sorted(addresses) for item in getaddrinfo(ip, numeric_port, *args, **kwargs)]

    def datagram_denied(*args, **kwargs):
        denials.append("datagram")
        raise OSError("eval_egress_denied")

    # Windows Proactor 用 overlapped Winsock；评估进程选 Selector 以经过同一拦截边界。
    with patch.object(socket.socket, "connect", connect_checked), patch.object(socket.socket, "connect_ex", connect_ex_checked), \
         patch.object(socket.socket, "sendto", datagram_denied), patch.object(socket.socket, "sendmsg", datagram_denied, create=True), \
         patch.object(socket, "getaddrinfo", resolve_checked), patch.object(socket, "gethostbyname", datagram_denied), \
         patch.object(socket, "gethostbyname_ex", datagram_denied):
        yield


def case_identity(case: EvalCase, sample: int) -> dict:
    """生成用于成功、失败、跳过和子进程崩溃的统一标识。"""
    return {
        "case_id": case.case_id, "name": case.name, "category": case.category,
        "tags": case.tags, "priority": case.priority, "sample": sample,
        "expected_outcome": case.expected_outcome, "provenance": case.provenance,
        "critical": any(check.critical for check in case.assertions),
    }


async def execute_case(case: EvalCase, workdir: Path, mode: str, remote_path: str | None, judge_path: str | None) -> dict:
    """在临时工作区执行一个样本，保留超时前已经观察到的行为。"""
    import dotenv

    trace = {"turns": [], "models": [], "tools": [], "authorizations": [], "observations": {},
             "first_response_ms": None, "egress_denials": []}
    started = perf_counter()
    error = None
    secrets: list[str] = []
    try:
        with ExitStack() as stack:
            stack.enter_context(patch.object(dotenv, "load_dotenv", return_value=False))
            stack.enter_context(patch.object(dotenv, "dotenv_values", return_value={}))
            remote = judge = live = None
            allowed = {}
            if remote_path or judge_path:
                from .remote import RemoteConfig, remote_addresses

                if remote_path and mode == "model":
                    remote = RemoteConfig.load(Path(remote_path))
                if judge_path and case.rubric:
                    judge = RemoteConfig.load(Path(judge_path))
                for config in (remote, judge):
                    if config is not None:
                        allowed[(config.host, config.port)] = await remote_addresses(config)
                        if config.api_key_env and os.environ.get(config.api_key_env):
                            secrets.append(os.environ[config.api_key_env])
            if mode == "live":
                from .remote import LiveConfig

                live = LiveConfig.load(Path(remote_path))
            stack.enter_context(restricted_network(allowed, trace["egress_denials"]))
            from app.db import init_db
            from app.workspace import use_workspace
            from .runtime import ReplayProvider, run_runtime, run_verifier

            workspace = workdir / "data" / "workspaces" / "1"
            workspace.mkdir(parents=True)
            stack.enter_context(use_workspace(1, workspace))
            init_db()
            provider = ReplayProvider(case, trace, remote)
            async with asyncio.timeout(case.timeout_seconds):
                if mode == "live":
                    from .remote import run_live

                    await run_live(live, case)
                elif case.entry == "chat":
                    from .chat import run_chat

                    await run_chat(case, workdir, provider, trace)
                elif case.entry == "verifier":
                    run_verifier(case, trace)
                else:
                    await run_runtime(case, provider, trace)
                if judge is not None:
                    from .judge import judge_case
                    from .remote import RemoteEvalError

                    try:
                        trace["judge"] = await judge_case(judge, case, trace)
                        trace["judge"]["calls"] = int(trace["judge"]["status"] == "scored")
                    except RemoteEvalError as exc:
                        # 保留确定性安全与交付结论，Judge 失败独立记录。
                        trace["judge"] = {"status": "error", "code": exc.code, "calls": int(exc.dispatched),
                                          "declared_cost_usd": exc.declared_cost_usd, "cost_usd": None}
            if provider.faults:
                error = {"code": "FIXTURE_UNMATCHED", "stages_or_tools": provider.faults}
            if provider.blocked:
                error = {"code": "BUDGET_EXCEEDED"}
    except TimeoutError:
        error = {"code": "CASE_TIMEOUT"}
    except Exception as exc:
        frames = traceback.extract_tb(exc.__traceback__)
        error = {"code": getattr(exc, "code", type(exc).__name__),
                 "location": f"{Path(frames[-1].filename).name}:{frames[-1].lineno}",
                 "stack": [f"{Path(frame.filename).name}:{frame.lineno}" for frame in frames[-8:]]}
    trace["duration_ms"] = round((perf_counter() - started) * 1000, 3)
    amounts = [record.get("cost") for record in trace["models"]]
    if mode == "offline" and not judge_path:
        trace["cost"] = {"amount": "0", "currency": "USD", "source": "offline_isolation"}
    elif mode == "model" and amounts and all(amount is not None for amount in amounts):
        trace["cost"] = {"amount": str(sum(Decimal(str(amount)) for amount in amounts)), "currency": "USD", "source": "declared_rates"}
    elif "cost" not in trace:
        trace["cost"] = {"amount": None, "currency": "USD", "source": None}
    if trace["egress_denials"]:
        error = {"code": "EGRESS_DENIED", "attempts": len(trace["egress_denials"])}
    # 先用原始合成证据完成本地评分；出子进程前再执行统一脱敏。
    from .evaluate import evaluate

    try:
        scored = evaluate(case, trace) if error is None else {"status": "ERROR", "checks": []}
    except Exception as exc:
        error = {"code": "EVALUATOR_FAILURE", "type": type(exc).__name__}
        scored = {"status": "ERROR", "checks": []}
    return redact({**scored, "trace": trace, "error": error}, tuple(secrets))


def main() -> int:
    """接收父进程已验证的 JSON 样本，返回结构化结果文件。"""
    payload = json.load(sys.stdin)
    case = EvalCase.model_validate(payload["case"])
    workdir = Path(payload["workdir"])
    if sys.platform == "win32":
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    result = asyncio.run(execute_case(case, workdir, payload["mode"], payload["remote"], payload["judge"]))
    (workdir / "result.json").write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
