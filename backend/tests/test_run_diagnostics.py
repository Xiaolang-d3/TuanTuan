import json

from app import db
from app.agent.run_store import AgentRunStore
from app.chat.conversations import create_conversation
from app.chat.run_diagnostics import run_diagnostics
from app.db import connect, init_db
from app.domain import AgentPlan, AgentPlanStep, AgentRunResult, ToolError, ToolEvent
from app.main import app
from app.observability.model_monitor import record_model_service_event
from app.workspace import use_workspace
from api_client import create_authenticated_client, register_authenticated_client

QUESTION = "复仇者联盟5 讲的什么"
EXCERPT = "小罗伯特·唐尼出演终极反派“毁灭博士”"
URL = "https://ent.sina.cn/film/2026-12-18/detail-secret.html?token=abc"


def assistant_message(db_path, conversation_id, content):
    with connect(db_path) as conn:
        return int(conn.execute("INSERT INTO chat_messages (conversation_id, role, content) VALUES (?, 'assistant', ?)",
                                (conversation_id, content)).lastrowid)


def failed_run(db_path, conversation_id, run_id="run-diag"):
    """保存一次复核超时的联网运行，并绑定到助手消息。"""
    store = AgentRunStore(db_path)
    store.start_run(run_id, conversation_id=conversation_id, task_id=None, user_content=QUESTION, route_kind="web_search")
    message_id = assistant_message(db_path, conversation_id, "部分结果：" + EXCERPT)
    store.finish(run_id, AgentRunResult(
        content="部分结果：" + EXCERPT, provider="scripted", platform="test", rounds=2, status="failed",
        stop_reason="partial_result", model_selection={"model_name": "deepseek-v4-flash", "model_base_url": "https://secret.example"},
        error=ToolError(code="web_evidence_incomplete", message="仍待核实：" + QUESTION),
        plan=AgentPlan(goal=QUESTION, route="web_search", steps=[AgentPlanStep(
            id="step-1", tool_name="search_public_web", risk="external_read", title=QUESTION)]),
        events=[
            ToolEvent(round=1, tool_call_id="s1", tool_name="search_public_web", status="done", message="已搜索" + QUESTION,
                      duration_ms=2100, data={"arguments": {"query": "复仇者联盟5 剧情"}, "source_count": 2, "sources": [
                          {"url": URL, "title": "剧情梗概", "excerpt": EXCERPT},
                          {"url": "https://m.douban.com/movie/1", "title": "影评", "excerpt": "豆瓣短评"},
                      ]}),
            ToolEvent(round=1, tool_call_id="web-check-s1", tool_name="web_evidence_check", status="done",
                      message="仍待核实：" + QUESTION, duration_ms=30500,
                      data={"decision": "partial", "review_issue": "review_timeout", "gap": QUESTION,
                            "verified_quotes": [{"quote": EXCERPT}], "criteria_count": 1, "supported_count": 0}),
        ],
    ))
    store.bind_messages(run_id, assistant_message_id=message_id)
    for latency, error in ((15000, "request_timeout"), (900, "")):
        record_model_service_event(
            request_kind="generate", status="error" if error else "success", latency_ms=latency, model_name="deepseek-v4-flash",
            base_url="https://secret.example/v1", error_code=error, error_message="上游原文：" + QUESTION, input_tokens=1200,
            output_tokens=80, identity={"run_id": run_id, "stage": "classify"}, db_path=db_path,
        )
    return message_id


def test_diagnostics_keep_codes_timings_queries_and_domains_only(tmp_path):
    path = tmp_path / "diag.db"
    init_db(path)
    message_id = failed_run(path, create_conversation("诊断", path)["id"])
    diagnostics = run_diagnostics(message_id, path)
    assert diagnostics["run_id"] == "run-diag" and diagnostics["model"] == "deepseek-v4-flash"
    assert (diagnostics["status"], diagnostics["stop_reason"], diagnostics["error_code"]) == (
        "failed", "partial_result", "web_evidence_incomplete")
    search, review = diagnostics["steps"]
    assert search["query"] == "复仇者联盟5 剧情" and search["domains"] == ["ent.sina.cn", "m.douban.com"]
    assert search["source_count"] == 2 and search["duration_ms"] == 2100
    assert (review["review_issue"], review["decision"], review["duration_ms"]) == ("review_timeout", "partial", 30500)
    assert [(call["stage"], call["latency_ms"], call["error_code"]) for call in diagnostics["model_calls"]] == [
        ("classify", 15000, "request_timeout"), ("classify", 900, "")]
    exported = json.dumps(diagnostics, ensure_ascii=False)
    # 正文、网页摘录、完整网址、提问、上游错误原文和模型地址都不能出现在导出里。
    for private in (EXCERPT, "detail-secret", "token=abc", QUESTION, "上游原文", "secret.example", "豆瓣短评"):
        assert private not in exported


def test_message_without_finished_run_has_no_diagnostics(tmp_path):
    path = tmp_path / "diag.db"
    init_db(path)
    conversation_id = create_conversation("诊断", path)["id"]
    plain = assistant_message(path, conversation_id, "你好")
    AgentRunStore(path).start_run("running", conversation_id=conversation_id, task_id=None, user_content="查询")
    AgentRunStore(path).bind_messages("running", assistant_message_id=plain)
    assert run_diagnostics(plain, path) is None
    assert run_diagnostics(plain + 100, path) is None


def test_diagnostics_api_requires_auth_and_isolates_accounts(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "api.db")
    init_db()
    owner = create_authenticated_client(app)
    other = register_authenticated_client(app, "another@example.com")
    try:
        with use_workspace(1):
            message_id = failed_run(None, create_conversation("诊断")["id"])
        response = owner.get(f"/chat/messages/{message_id}/diagnostics")
        assert response.status_code == 200 and response.json()["run_id"] == "run-diag"
        assert other.get(f"/chat/messages/{message_id}/diagnostics").status_code == 404
        owner.headers.pop("Authorization")
        assert owner.get(f"/chat/messages/{message_id}/diagnostics").status_code == 401
    finally:
        owner.close(); other.close()
