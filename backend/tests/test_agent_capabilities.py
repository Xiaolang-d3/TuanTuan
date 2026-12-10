from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app import db
from app.db import init_db
from app.config import Settings
from app.main import app
from api_client import create_authenticated_client


class AgentCapabilitiesApiTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.original_db_path = db.DB_PATH
        db.DB_PATH = Path(self.temp_dir.name) / "capabilities.db"
        init_db()
        self.client = create_authenticated_client(app)
        from app.agent.settings import save_agent_settings
        save_agent_settings({"model_name": "capability-test-model"})

    def tearDown(self) -> None:
        self.client.close()
        db.DB_PATH = self.original_db_path
        self.temp_dir.cleanup()

    def test_capabilities_returns_200_when_api_key_missing(self) -> None:
        with patch(
            "app.agent.bootstrap.get_profile_connection",
            return_value={
                "model_name": "gpt-5.5",
                "model_base_url": "",
                "model_protocol": "auto",
                "resolved_model_protocol": "openai",
                "api_key": "",
            },
        ):
            response = self.client.get("/agent/capabilities")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertIs(payload["configured"], False)
        self.assertEqual(payload["model_providers"], [])
        self.assertTrue(payload["tools"])
        self.assertIn("web_research", payload)
        self.assertIn("API Key", payload.get("setup_message", ""))

    def test_capabilities_marks_configured_when_key_present(self) -> None:
        with patch(
            "app.agent.bootstrap.get_profile_connection",
            return_value={
                "model_name": "gpt-5.5",
                "model_base_url": "https://gateway.example.test",
                "model_protocol": "openai",
                "resolved_model_protocol": "openai",
                "api_key": "sk-test",
            },
        ):
            response = self.client.get("/agent/capabilities")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertIs(payload["configured"], True)
        self.assertTrue(payload["model_providers"])
        self.assertNotIn("setup_message", payload)

    def test_capabilities_reports_resolved_search_provider_without_credentials(self) -> None:
        for enabled, provider, expected in (
            (True, "auto", "tavily"), (True, "agent_search", "agent_search"),
            (False, "auto", "disabled"),
        ):
            with self.subTest(enabled=enabled, provider=provider), patch(
                "app.agent.bootstrap.get_settings", return_value=Settings(
                    web_research_enabled=enabled, web_search_provider=provider,
                    tavily_api_key="tvly-private-test-key",
                ),
            ), patch("app.agent.bootstrap.get_profile_connection", return_value={
                "model_name": "test-model", "model_base_url": "", "api_key": "",
            }):
                response = self.client.get("/agent/capabilities")
            self.assertEqual(response.status_code, 200)
            search = response.json()["web_research"]
            self.assertEqual(search["enabled"], enabled)
            self.assertEqual(search["provider"], expected)
            self.assertEqual(search["supported_topics"],
                             ["auto", "general", "news", "finance"] if expected == "tavily"
                             else ["auto", "general", "news"] if expected == "agent_search" else [])
            self.assertIs(search["supports_auto_parameters"], expected == "tavily")
            self.assertIs(search["supports_technical_preference"], expected == "tavily")
            self.assertNotIn("tvly-private-test-key", response.text)

    def test_ag_ui_returns_400_when_api_key_missing(self) -> None:
        conversation = self.client.post("/conversations", json={"title": "未配置模型"}).json()
        with patch(
            "app.agent.bootstrap.get_profile_connection",
            return_value={
                "model_name": "gpt-5.5",
                "model_base_url": "",
                "model_protocol": "auto",
                "resolved_model_protocol": "openai",
                "api_key": "",
            },
        ):
            # Clear any cached runtime built under a prior connection.
            from app.agent.bootstrap import reload_agent_components

            reload_agent_components()
            response = self.client.post(
                "/ag-ui",
                json={
                    "threadId": str(conversation["id"]),
                    "runId": "missing-key-run",
                    "state": {},
                    "messages": [
                        {"id": "user-1", "role": "user", "content": "你好"}
                    ],
                    "tools": [],
                    "context": [],
                    "forwardedProps": {},
                },
            )

        self.assertEqual(response.status_code, 400)
        self.assertIn("API Key", response.json()["detail"])


if __name__ == "__main__":
    unittest.main()


def test_capabilities_and_catalog_upgrade_v51_platform_and_workspace_dbs(tmp_path, monkeypatch) -> None:
    import sqlite3

    from app import platform_models, platform_ops
    from app.workspace import invalidate_workspace_cache, workspace_db_path, workspace_root_for

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "tuantuan.db")
    platform_ops.reset_runtime_state()
    client = create_authenticated_client(app)
    try:
        user_db = workspace_db_path(workspace_root_for(1))
        platform_db = platform_models.platform_db_path()
        init_db(platform_db)
        with sqlite3.connect(platform_db) as conn:
            conn.execute(
                "INSERT INTO model_connections(id,name,effective_base_url,protocol,data_boundary,enabled) "
                "VALUES('p-conn','平台连接','http://example.invalid','ollama','internal-boundary',1)"
            )
            conn.execute(
                "INSERT INTO model_profiles(id,connection_id,model_name,name,enabled) "
                "VALUES('p-prof','p-conn','platform-v51-model','platform-v51-model',1)"
            )
            conn.execute("UPDATE agent_settings SET default_model_profile_id='p-prof' WHERE id=1")
        for target in (user_db, platform_db):
            with sqlite3.connect(target) as conn:
                conn.execute("ALTER TABLE model_profiles DROP COLUMN deleted_at")
                conn.execute("UPDATE schema_migrations SET version=51, name='performance_indexes'")

        db.invalidate_db_cache()
        invalidate_workspace_cache()

        catalog_resp = client.get("/agent/model-connections")
        assert catalog_resp.status_code == 200, catalog_resp.text
        platform_profiles = [p for p in catalog_resp.json()["profiles"] if p.get("scope") == "platform"]
        assert [p["model_name"] for p in platform_profiles] == ["platform-v51-model"]

        cap_resp = client.get("/agent/capabilities")
        assert cap_resp.status_code == 200, cap_resp.text
        cap_payload = cap_resp.json()
        assert cap_payload["configured"] is True
        assert cap_payload["active_model_name"] == "platform-v51-model"
    finally:
        client.close()
        platform_ops.reset_runtime_state()


def test_selection_catalog_excludes_soft_deleted_profile(tmp_path, monkeypatch) -> None:
    from app import secret_store
    from app.agent.model_catalog import create_model_connection, ensure_service_model_profile, get_model_catalog, remove_model_profile
    from app.agent.model_purposes import selection_catalog

    workspace = tmp_path / "selection.db"
    monkeypatch.setattr(db, "DB_PATH", workspace)
    monkeypatch.setattr(secret_store, "_MEMORY_SECRETS", {})
    init_db(workspace)

    created = create_model_connection({
        "name": "Svc", "model_base_url": "https://svc.example.test/v1",
        "model_protocol": "openai", "api_key": "sk-test", "model_name": "keep-model",
    }, db_path=workspace)
    ensure_service_model_profile(created["id"], {"model_name": "drop-model", "expected_revision": created["revision"]}, db_path=workspace)
    catalog = get_model_catalog(workspace)
    drop_profile = next(item for item in catalog["profiles"] if item["model_name"] == "drop-model")

    remove_model_profile(drop_profile["id"], {"expected_revision": drop_profile["revision"]}, db_path=workspace)

    selected = selection_catalog(workspace)
    assert [item["model_name"] for item in selected["profiles"]] == ["keep-model"]
