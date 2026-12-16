"""用隔离工作区验证上下文预览和执行模型的容量归属。"""
import json

import pytest

from app import db
from app.agent.memory import context as memory
from app.agent.model_router import ModelRouter
from app.chat.contracts import ContextOptions
from app.knowledge.embeddings import HashEmbedder


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "budget.db")
    db.init_db(db.DB_PATH)
    with db.connect() as conn:
        conn.execute("INSERT OR IGNORE INTO agent_settings (id) VALUES (1)")
        conn.execute("UPDATE agent_settings SET default_model_profile_id='default'")
        conn.execute("INSERT OR REPLACE INTO model_routing_policy (id, payload_json) VALUES (1, ?)", (
            json.dumps({"roles": {"execute": "worker"}, "purpose_defaults": {"vision": "vision"}}),
        ))
        conn.execute("""INSERT INTO model_connections (id, name, effective_base_url, protocol, data_boundary)
                        VALUES ('local', '本地', '', 'ollama', 'local')""")
        conn.executemany("""INSERT INTO model_profiles
                         (id, connection_id, name, model_name, context_limit, capabilities_json)
                         VALUES (?, 'local', '测试', ?, ?, ?)""", [
            ("default", "qwen-default", 8000, '{}'), ("worker", "qwen-worker", 16000, '{}'),
            ("vision", "qwen-vision", None, '{"vision":"supported"}'),
            ("image", "gpt-image-2", 9999, '{}'),
        ])
        conn.executemany("""INSERT INTO model_catalog_entries
                         (connection_id, connection_revision, model_id, metadata_json)
                         VALUES ('local', 1, ?, ?)""", [
            ("qwen-vision", '{"id":"qwen-vision","context_window":32000}'),
            ("qwen-worker", '{"id":"qwen-worker","context_window":64000}'),
        ])
        return conn.execute("INSERT INTO conversations DEFAULT VALUES").lastrowid


def test_bound_capacity_uses_only_matching_discovery(workspace):
    connection = {"connection_id": "local", "connection_revision": 1, "model_name": "qwen-vision"}
    router = ModelRouter({"execute": connection}, {})
    assert router.execution_context_limit == 32000
    assert ModelRouter({"execute": connection | {"context_limit": 42}}, {}).execution_context_limit == 42
    assert ModelRouter({"execute": connection | {"connection_revision": 2}}, {}).execution_context_limit is None
    assert router.answer_context_limit({"fallback_from_profile_id": "vision"}) is None
    assert router.answer_context_limit({"answered_model_name": "other"}) is None
    assert router.answer_context_limit({"answered_model_name": "qwen-vision"}) == 32000


def test_platform_capacity_is_scoped_to_visible_platform_catalog(workspace, tmp_path, monkeypatch):
    from app import platform_models, platform_ops
    from app.chat.context_budget import resolve_limit

    monkeypatch.setattr(platform_models, "platform_db_path", lambda: tmp_path / "platform.db")
    path = platform_models.ensure_platform_db()
    with db.connect(path) as conn:
        conn.execute("""INSERT INTO model_connections (id, name, effective_base_url, protocol, data_boundary)
                        VALUES ('local', '平台', '', 'ollama', 'local')""")
        conn.execute("""INSERT INTO model_profiles (id, connection_id, name, model_name)
                        VALUES ('worker', 'local', '平台', 'qwen-worker')""")
        conn.execute("""INSERT INTO model_catalog_entries (connection_id, connection_revision, model_id, metadata_json)
                        VALUES ('local', 1, 'qwen-worker', '{"context_window":24000}')""")
    version = db.db_write_version(path)
    monkeypatch.setattr(platform_ops, "can_user_access_platform_models", lambda user_id: True)
    assert resolve_limit("platform:worker") == 24000
    monkeypatch.setattr(platform_ops, "can_user_access_platform_models", lambda user_id: False)
    assert resolve_limit("platform:worker") is None
    assert db.db_write_version(path) == version


def test_preview_selects_execution_profile_without_initializing_runtime(workspace, monkeypatch):
    from app.chat.context_budget import resolve_limit

    monkeypatch.setattr("app.models.litellm_core.get_litellm", lambda: pytest.fail("预览不得预热模型"))
    version = db.db_write_version()
    assert resolve_limit(None) == 16000
    assert resolve_limit("default") == 8000
    assert resolve_limit("image") == 8000
    assert resolve_limit("worker", vision=True) == 32000
    assert resolve_limit("missing") is None
    assert db.db_write_version() == version


@pytest.mark.parametrize("metadata", ['{"id":"other","context_window":200}', '{"context_window":true}', 'bad'])
def test_unverified_vision_capacity_never_inherits_text_limit(workspace, metadata):
    from app.chat.context_budget import resolve_limit

    with db.connect() as conn:
        conn.execute("UPDATE model_catalog_entries SET metadata_json=? WHERE model_id='qwen-vision'", (metadata,))
    assert resolve_limit("worker", vision=True) is None


def test_unavailable_vision_default_only_allows_explicit_vision_choice(workspace):
    from app.chat.context_budget import resolve_limit

    with db.connect() as conn:
        conn.execute("UPDATE model_routing_policy SET payload_json=? WHERE id=1", (
            json.dumps({"purpose_defaults": {"vision": "missing"}}),
        ))
    assert resolve_limit("worker", vision=True) is None
    assert resolve_limit("vision", vision=True) == 32000


def test_preview_memory_matches_lexical_injection_without_embedding(workspace, monkeypatch):
    from app.chat.context_budget import preview_memory

    with db.connect() as conn:
        conn.executemany("INSERT INTO memory_summaries (kind, summary) VALUES ('fact', ?)",
                         [(f"团团偏好 {i}",) for i in range(7)] + [("无关内容",)])
        conn.execute("INSERT INTO memory_rules (rule) VALUES ('先写结论')")
    monkeypatch.setattr(memory, "get_agent_settings", lambda path: {"user_memory_enabled": True})
    monkeypatch.setattr(memory, "get_embedder", HashEmbedder)
    expected = memory.memory_context_messages("团团", excluded_memories=(7,))
    assert expected[0].memory_ids == [6, 5, 4, 3, 2]
    monkeypatch.setattr(memory, "get_embedder", lambda: pytest.fail("预览不能初始化嵌入器"))
    version = db.db_write_version()
    assert preview_memory(workspace, "团团", ContextOptions(excluded_memories=[7])) == expected
    assert preview_memory(workspace, "", ContextOptions())[0].content == "[规则] 用户明确要求：\n先写结论"
    assert preview_memory(workspace, "团团", ContextOptions(pause_memory=True)) == []
    assert preview_memory(workspace, "只依据附件回答", ContextOptions()) == []
    assert db.db_write_version() == version
    with db.connect() as conn:
        conn.execute("UPDATE agent_settings SET user_memory_enabled=0")
    assert preview_memory(workspace, "团团", ContextOptions()) == []


def test_token_estimate_for_empty_ascii_and_mixed_text():
    from app.chat.context_budget import estimate_tokens

    assert estimate_tokens("") == 0
    assert estimate_tokens("abcde") == 2
    assert estimate_tokens("团团abcd") == 3


def test_loaded_litellm_context_limit_fallback_without_cold_start(workspace, monkeypatch):
    import sys
    from types import SimpleNamespace
    from app.chat.context_budget import resolve_limit

    monkeypatch.setattr("app.models.litellm_core.get_litellm", lambda: pytest.fail("预览不得冷启动 LiteLLM"))
    with db.connect() as conn:
        conn.execute("""INSERT INTO model_profiles (id, connection_id, name, model_name, context_limit, capabilities_json)
                        VALUES ('uncached', 'local', '未缓存', 'deepseek-chat', NULL, '{}')""")
    monkeypatch.delitem(sys.modules, "litellm", raising=False)
    assert resolve_limit("uncached") is None

    fake_litellm = SimpleNamespace(get_model_info=lambda candidate: {"max_input_tokens": 128000} if "deepseek-chat" in candidate else None)
    monkeypatch.setitem(sys.modules, "litellm", fake_litellm)
    assert resolve_limit("uncached") == 128000
    assert resolve_limit("default") == 8000
