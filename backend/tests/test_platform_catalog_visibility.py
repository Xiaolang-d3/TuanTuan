"""平台已发布模型的公开字段及用户侧选模边界。"""
import json

from app import db, platform_models
from app.agent import model_catalog, model_purposes
from app.persistence.upgrades import initialize_workspace


def test_catalog_declares_public_fields_and_preserves_user_defaults(tmp_path, monkeypatch):
    monkeypatch.setattr(platform_models, "platform_db_path", lambda: tmp_path)
    source = {"id": "source", "name": "Shared", "enabled": True, "revision": 3,
              "protocol": "openai", "model_protocol": "openai", "base_url": "private-endpoint",
              "secret_ref": "private-reference", "credential_status": "available", "future_field": "private"}
    profile = {"id": "model", "connection_id": "source", "name": "Shared model", "model_name": "gpt-4.1",
               "enabled": True, "revision": 2, "supported_purposes": ["chat"], "output_types": ["chat"],
               "capabilities": {"vision": "supported", "chat": "supported", "new_config": "private", "tools": {"internal": True}},
               "parameters": {"internal": True}, "discovery": {"internal": True}, "future_field": "private"}
    platform = {"connections": [source, source | {"id": "empty"}],
                "profiles": [profile, profile | {"id": "draft", "enabled": False}],
                "default_profile_id": "model", "purpose_defaults": {"chat": "model", "image": "draft"}}
    monkeypatch.setattr(model_catalog, "get_model_catalog", lambda path: platform)
    own = {"connections": [{"id": "own-source", "own_metadata": True}], "profiles": [{"id": "own-model"}],
           "default_profile_id": "own-model", "purpose_defaults": {"chat": "own-model", "image": None}}
    public = platform_models.merge_platform_catalog(own)
    assert public["connections"] == [*own["connections"], {
        "id": "platform:source", "name": "Shared", "enabled": True, "revision": 3, "model_protocol": "openai",
        "protocol": "openai", "scope": "platform", "readonly": True}]
    assert public["profiles"] == [*own["profiles"], {
        "id": "platform:model", "connection_id": "platform:source", "name": "Shared model", "model_name": "gpt-4.1",
        "enabled": True, "revision": 2, "capabilities": {"vision": "supported", "chat": "supported"},
        "supported_purposes": ["chat"], "output_types": ["chat"], "scope": "platform", "readonly": True}]
    assert public["default_profile_id"] == "own-model"
    assert public["platform_default_profile_id"] == "platform:model"
    assert public["purpose_defaults"] == own["purpose_defaults"]


def test_selection_only_lists_published_models_and_keeps_default(tmp_path, monkeypatch):
    workspace = tmp_path / "user.db"
    monkeypatch.setattr(db, "DB_PATH", workspace)
    initialize_workspace(workspace)
    platform = platform_models.ensure_platform_db()
    with db.connect(platform) as conn:
        conn.executemany("""INSERT INTO model_connections (id, name, effective_base_url, protocol, data_boundary, enabled)
            VALUES (?, 'Shared', 'http://example.invalid', 'ollama', 'internal-boundary', ?)""", [("source", 1), ("offline", 0)])
        conn.executemany("""INSERT INTO model_profiles (id, connection_id, model_name, name, enabled)
            VALUES (?, ?, ?, 'Model', ?)""", [("active", "source", "llama3", 1), ("draft", "source", "draft-name", 0),
                                                ("unpublished", "offline", "offline-name", 1)])
        conn.execute("INSERT OR REPLACE INTO model_routing_policy(id, payload_json) VALUES (1, ?)",
                     (json.dumps({"purpose_defaults": {"chat": "active"}}),))
    result = model_purposes.preview_model_selection("chat", db_path=workspace)
    assert result == {"purpose": "chat", "eligible": True, "profile_id": "platform:active", "connection_id": "platform:source",
                      "model_name": "llama3", "reason": "purpose_default", "excluded": []}
    for hidden in ("draft", "unpublished"):
        preview = model_purposes.preview_model_selection("chat", f"platform:{hidden}", db_path=workspace)
        assert not preview["eligible"] and preview["excluded"] == []
        assert preview["connection_id"] is None and preview["model_name"] is None
