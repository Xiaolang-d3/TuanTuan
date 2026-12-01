"""平台模型：管理员权限、用户目录合并、密钥隔离、用量聚合。"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import db
from app.config import get_settings
from app.main import app

PASSWORD = "a-long-test-password"


@pytest.fixture
def clients(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "auth.db")
    db.init_db()
    get_settings.cache_clear()
    result = {}
    for name, route in (("admin", "/auth/bootstrap"), ("user", "/auth/register")):
        client = TestClient(app)
        token = client.post(route, json={"email": f"{name}@example.com", "password": PASSWORD}).json()["user"] and client.post(
            "/auth/login", json={"email": f"{name}@example.com", "password": PASSWORD}).json()["access_token"]
        client.headers["Authorization"] = f"Bearer {token}"
        result[name] = client
    yield result
    get_settings.cache_clear()


def publish(admin):
    created = admin.post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
        "api_key": "sk-platform-secret", "model_name": "gpt-4.1"}).json()
    assert admin.get("/admin/model/catalog").json()["profiles"]
    return created


def test_only_admin_can_use_admin_api(clients):
    assert clients["admin"].get("/admin/model/catalog").status_code == 200
    assert clients["user"].get("/admin/model/catalog").status_code == 403
    assert clients["user"].get("/auth/me").json()["user"]["role"] == "user"


def test_console_cookie_login_requires_marker_and_logout_revokes(clients):
    browser = TestClient(app)
    response = browser.post("/auth/login", json={"email": "admin@example.com", "password": PASSWORD},
                            headers={"X-Tuantuan-Session": "cookie"})
    assert response.status_code == 200
    assert "HttpOnly" in response.headers["set-cookie"] and "access_token" not in response.json()
    headers = {"X-Tuantuan-Session": response.json()["session_id"]}
    assert browser.get("/admin/me", headers=headers).status_code == 200
    assert browser.get("/admin/me").status_code == 401
    assert browser.get("/admin/me", headers={**headers, "Sec-Fetch-Site": "cross-site"}).status_code == 403
    previous_cookies = dict(browser.cookies)
    assert browser.post("/auth/logout", headers=headers).status_code == 204
    browser.cookies.update(previous_cookies)
    assert browser.get("/admin/me", headers=headers).status_code == 401


def test_published_models_reach_users_without_secrets(clients):
    created = publish(clients["admin"])
    own = clients["user"].get("/agent/model-connections").json()
    platform = [p for p in own["profiles"] if p.get("scope") == "platform"]
    assert [p["model_name"] for p in platform] == ["gpt-4.1"]
    assert platform[0]["id"].startswith("platform:")
    text = clients["user"].get("/agent/model-connections").text
    assert "sk-platform-secret" not in text and "upstream.example.test" not in text
    connection_id = f"platform:{created['connections'][0]['id']}"
    for action in ("reveal-key", "discover", "check"):
        assert clients["user"].post(f"/agent/model-connections/{connection_id}/{action}").status_code == 403
    assert clients["user"].post(f"/agent/model-profiles/{platform[0]['id']}/capabilities/probe").status_code == 403


def test_admin_responses_do_not_echo_or_cache_credentials(clients, monkeypatch):
    from app.api import admin
    from app.models import ModelProviderError

    sample = "private-fixture-value"
    response = clients["admin"].post("/admin/model/connections", json={"api_key": [sample]})
    assert response.status_code == 422
    assert sample not in response.text
    assert response.headers["cache-control"] == "no-store"

    class Provider:
        async def list_models(self):
            raise ModelProviderError("route_not_found", sample)

    monkeypatch.setattr(admin, "build_model_provider", lambda **_: Provider())
    connection = publish(clients["admin"])["connections"][0]
    response = clients["admin"].post(f"/admin/model/connections/{connection['id']}/discover")
    assert response.status_code == 502
    assert sample not in response.text
    assert "/v1" in response.json()["detail"]
    assert clients["admin"].get("/admin/model/catalog").headers["cache-control"] == "no-store"


def test_disabled_platform_connection_is_hidden(clients):
    created = publish(clients["admin"])
    connection = created["connections"][0]
    clients["admin"].patch(f"/admin/model/connections/{connection['id']}", json={"expected_revision": connection["revision"], "enabled": False})
    assert not [p for p in clients["user"].get("/agent/model-connections").json()["profiles"] if p.get("scope") == "platform"]


def test_platform_profile_resolves_with_platform_key(clients):
    from app.agent.model_catalog import get_profile_connection
    from app.workspace import use_workspace, workspace_root_for
    publish(clients["admin"])
    profile = next(p for p in clients["user"].get("/agent/model-connections").json()["profiles"] if p.get("scope") == "platform")
    with use_workspace(2, workspace_root_for(2)):
        resolved = get_profile_connection(profile["id"])
    assert resolved["api_key"] == "sk-platform-secret"
    assert resolved["profile_id"] == profile["id"]


def test_last_admin_cannot_be_demoted(clients):
    assert clients["admin"].patch("/admin/users/1/role", json={"role": "user"}).status_code == 409
    assert clients["admin"].patch("/admin/users/2/role", json={"role": "admin"}).status_code == 200
    assert clients["admin"].patch("/admin/users/1/role", json={"role": "user"}).status_code == 200
    assert clients["admin"].get("/admin/users").status_code == 403


def test_user_can_choose_platform_model_as_purpose_default(clients):
    from app.agent.model_purposes import resolve_purpose_connection
    from app.workspace import use_workspace, workspace_root_for
    publish(clients["admin"])
    catalog = clients["user"].get("/agent/model-connections").json()
    profile = next(p for p in catalog["profiles"] if p.get("scope") == "platform")
    saved = clients["user"].post("/agent/model-defaults/chat", json={"profile_id": profile["id"], "expected_version": catalog["purpose_version"]})
    assert saved.status_code == 200, saved.text
    after = clients["user"].get("/agent/model-connections").json()
    assert after["purpose_defaults"]["chat"] == profile["id"]
    with use_workspace(2, workspace_root_for(2)):
        assert resolve_purpose_connection("chat")["api_key"] == "sk-platform-secret"


def test_unpublished_platform_default_falls_back_to_other_model(clients):
    from app.agent.model_purposes import preview_model_selection
    from app.workspace import use_workspace, workspace_root_for
    created = publish(clients["admin"])
    catalog = clients["user"].get("/agent/model-connections").json()
    profile = next(p for p in catalog["profiles"] if p.get("scope") == "platform")
    clients["user"].post("/agent/model-defaults/chat", json={"profile_id": profile["id"], "expected_version": catalog["purpose_version"]})
    connection = created["connections"][0]
    clients["admin"].patch(f"/admin/model/connections/{connection['id']}", json={"expected_revision": connection["revision"], "enabled": False})
    with use_workspace(2, workspace_root_for(2)):
        result = preview_model_selection("chat")
    assert not result["eligible"] and result["profile_id"] != profile["id"]
    assert clients["user"].get("/agent/model-connections").status_code == 200


def test_editing_own_connection_protocol_with_platform_default(clients):
    publish(clients["admin"])
    user = clients["user"]
    own = user.post("/agent/model-connections", json={"name": "自有", "model_base_url": "https://own.example.test/v1", "model_protocol": "openai", "api_key": "sk-own-zzzzzzzz"}).json()
    catalog = user.get("/agent/model-connections").json()
    profile = next(p for p in catalog["profiles"] if p.get("scope") == "platform")
    user.post("/agent/model-defaults/chat", json={"profile_id": profile["id"], "expected_version": catalog["purpose_version"]})
    connection = next(c for c in own["connections"] if c["name"] == "自有")
    changed = user.patch(f"/agent/model-connections/{connection['id']}", json={"expected_revision": connection["revision"], "model_protocol": "anthropic"})
    assert changed.status_code == 200, changed.text


def test_admin_discovers_models_and_adds_selected(clients, monkeypatch):
    from app.api import admin

    class Provider:
        async def list_models(self):
            return ["gpt-4.1", "gpt-4.1-mini"]

    monkeypatch.setattr(admin, "build_model_provider", lambda **_: Provider())
    created = clients["admin"].post("/admin/model/connections", json={
        "name": "无首个模型", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai", "api_key": "sk-own-zzzzzzzz"}).json()
    connection_id = created["connections"][0]["id"]
    assert not created["profiles"]
    assert clients["admin"].post(f"/admin/model/connections/{connection_id}/discover").json()["models"] == ["gpt-4.1", "gpt-4.1-mini"]
    added = clients["admin"].post("/admin/model/profiles", json={"connection_id": connection_id, "model_name": "gpt-4.1-mini"}).json()
    assert [p["model_name"] for p in added["profiles"]] == ["gpt-4.1-mini"]


def test_new_admin_models_are_unpublished_until_enabled(clients):
    admin = clients["admin"]
    connection = admin.post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
        "api_key": "sk-platform-secret"}).json()["connections"][0]
    profile = admin.post("/admin/model/profiles", json={"connection_id": connection["id"], "model_name": "gpt-4.1"}).json()["profiles"][0]
    assert profile["enabled"] is False
    platform = lambda: [p for p in clients["user"].get("/agent/model-connections").json()["profiles"] if p.get("scope") == "platform"]
    assert not platform()
    admin.patch(f"/admin/model/profiles/{profile['id']}", json={"expected_revision": profile["revision"], "enabled": True})
    assert [p["model_name"] for p in platform()] == ["gpt-4.1"]


def test_platform_defaults_are_per_purpose(clients):
    admin = clients["admin"]
    connection = admin.post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
        "api_key": "sk-platform-secret"}).json()["connections"][0]
    for name in ("gpt-4.1", "gpt-image-1"):
        admin.post("/admin/model/profiles", json={"connection_id": connection["id"], "model_name": name})
    profiles = {p["model_name"]: p for p in admin.get("/admin/model/catalog").json()["profiles"]}
    assert profiles["gpt-image-1"]["supported_purposes"] == ["image"]
    for profile in profiles.values():
        admin.patch(f"/admin/model/profiles/{profile['id']}", json={"expected_revision": profile["revision"], "enabled": True})
    for purpose, name in (("chat", "gpt-4.1"), ("image", "gpt-image-1")):
        version = admin.get("/admin/model/catalog").json()["purpose_version"]
        assert admin.post(f"/admin/model/defaults/{purpose}", json={"profile_id": profiles[name]["id"], "expected_version": version}).status_code == 200
    defaults = clients["user"].get("/agent/model-connections").json()["purpose_defaults"]
    assert defaults["chat"] == f"platform:{profiles['gpt-4.1']['id']}"
    assert defaults["image"] == f"platform:{profiles['gpt-image-1']['id']}"
    assert "upstream.example.test" not in clients["user"].get("/agent/capabilities").text
    chosen = clients["user"].post("/agent/model-selection/preview", json={"purpose": "image"}).json()
    assert chosen["profile_id"] == defaults["image"]
    version = admin.get("/admin/model/catalog").json()["purpose_version"]
    assert admin.post("/admin/model/defaults/image", json={"profile_id": None, "expected_version": version}).status_code == 200
    assert not clients["user"].get("/agent/model-connections").json()["purpose_defaults"]["image"]


def test_admin_discovery_classifies_models_by_provider_or_name(clients, monkeypatch):
    from app.api import admin
    from app.models.catalog_discovery import DiscoveredModels

    class Provider:
        async def list_models(self):
            return DiscoveredModels([
                {"id": "gpt-image-1", "output_types": ["image"], "output_types_source": "inferred"},
                {"id": "my-custom-art", "output_types": ["image"], "output_types_source": "provider"},
                {"id": "mystery", "output_types": [], "output_types_source": "unknown"},
            ])

    monkeypatch.setattr(admin, "build_model_provider", lambda **_: Provider())
    created = clients["admin"].post("/admin/model/connections", json={
        "name": "分类", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai", "api_key": "sk-own-zzzzzzzz"}).json()
    connection_id = created["connections"][0]["id"]
    entries = {e["id"]: e for e in clients["admin"].post(f"/admin/model/connections/{connection_id}/discover").json()["entries"]}
    assert entries["gpt-image-1"]["output_types"] == ["image"] and entries["mystery"]["output_types"] == []
    added = clients["admin"].post("/admin/model/profiles", json={"connection_id": connection_id, "model_name": "my-custom-art", "output_types": ["image"]}).json()
    assert added["profiles"][0]["output_types"] == ["image"] and added["profiles"][0]["supported_purposes"] == ["image"]


def test_admin_vision_is_inferred_or_probed_when_added(clients, monkeypatch):
    from app.api import admin

    class Provider:
        async def probe_vision(self):
            return {"status": "supported", "detail": "ok"}

    monkeypatch.setattr(admin, "build_model_provider", lambda **_: Provider())
    connection = clients["admin"].post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
        "api_key": "sk-platform-secret"}).json()["connections"][0]
    for name in ("gpt-4.1", "grok-4.6"):
        added = clients["admin"].post("/admin/model/profiles", json={"connection_id": connection["id"], "model_name": name}).json()
    profiles = {p["model_name"]: p for p in added["profiles"]}
    assert "vision" in profiles["gpt-4.1"]["supported_purposes"]
    assert "vision" in profiles["grok-4.6"]["supported_purposes"]


def test_admin_vision_stays_unknown_when_probe_fails(clients, monkeypatch):
    from app.api import admin
    from app.models import ModelProviderError

    class Provider:
        async def probe_vision(self):
            raise ModelProviderError("upstream", "boom")

    monkeypatch.setattr(admin, "build_model_provider", lambda **_: Provider())
    connection = clients["admin"].post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
        "api_key": "sk-platform-secret"}).json()["connections"][0]
    added = clients["admin"].post("/admin/model/profiles", json={"connection_id": connection["id"], "model_name": "grok-4.6"}).json()
    assert added["profiles"][0]["supported_purposes"] == ["chat"]


def test_admin_vision_is_detected_after_saving_key_or_publishing(clients, monkeypatch):
    from app.api import admin

    class Provider:
        async def probe_vision(self):
            return {"status": "supported", "detail": "ok"}

    created = clients["admin"].post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai"}).json()["connections"][0]
    clients["admin"].post("/admin/model/profiles", json={"connection_id": created["id"], "model_name": "grok-4.6"})
    monkeypatch.setattr(admin, "build_model_provider", lambda **_: Provider())
    saved = clients["admin"].patch(f"/admin/model/connections/{created['id']}", json={"expected_revision": created["revision"], "api_key": "sk-platform-secret"}).json()
    assert "vision" in saved["profiles"][0]["supported_purposes"]
