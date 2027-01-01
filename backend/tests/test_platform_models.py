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
    from app import platform_ops

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "auth.db")
    db.init_db()
    get_settings.cache_clear()
    platform_ops.reset_runtime_state()
    result = {}
    for name, route in (("admin", "/auth/bootstrap"), ("user", "/auth/register")):
        client = TestClient(app)
        token = client.post(route, json={"email": f"{name}@example.com", "password": PASSWORD}).json()["user"] and client.post(
            "/auth/login", json={"email": f"{name}@example.com", "password": PASSWORD}).json()["access_token"]
        client.headers["Authorization"] = f"Bearer {token}"
        result[name] = client
    yield result
    platform_ops.reset_runtime_state()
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


def test_platform_video_options_are_public_without_raw_parameters(clients, monkeypatch):
    from app.models.catalog_discovery import DiscoveredModels, normalize_catalog

    class Provider:
        async def list_models(self):
            return DiscoveredModels(normalize_catalog([{"id": "sora-2", "kind": "video", "video_options": {"supportsAudio": True}}]))

    admin = clients["admin"]
    profile = admin.post("/admin/model/connections", json={
        "name": "视频", "model_base_url": "https://video.example.test/v1", "model_protocol": "openai",
        "api_key": "synthetic-key", "model_name": "sora-2",
    }).json()["profiles"][0]
    monkeypatch.setattr("app.api.admin.build_model_provider", lambda **kwargs: Provider())
    assert admin.post(f"/admin/model/connections/{profile['connection_id']}/discover").status_code == 200
    updated = admin.patch(f"/admin/model/profiles/{profile['id']}", json={
        "expected_revision": profile["revision"], "parameters": {"video": {"durations": [8]}},
    })
    assert updated.status_code == 200, updated.text
    catalog = clients["user"].get("/agent/model-connections").json()
    public = next(item for item in catalog["profiles"] if item.get("scope") == "platform")
    assert public["video_options"]["durations"] == [8]
    assert public["video_options"]["supportsAudio"] is True
    assert "parameters" not in public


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


def test_admin_profile_soft_delete_and_default_protection(clients):
    admin = clients["admin"]
    connection = admin.post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
        "api_key": "sk-platform-secret"}).json()["connections"][0]
    for name in ("gpt-4.1", "gpt-4.1-mini"):
        admin.post("/admin/model/profiles", json={"connection_id": connection["id"], "model_name": name})
    profiles = {p["model_name"]: p for p in admin.get("/admin/model/catalog").json()["profiles"]}
    for profile in profiles.values():
        admin.patch(f"/admin/model/profiles/{profile['id']}", json={"expected_revision": profile["revision"], "enabled": True})
    version = admin.get("/admin/model/catalog").json()["purpose_version"]
    assert admin.post("/admin/model/defaults/chat", json={"profile_id": profiles["gpt-4.1"]["id"], "expected_version": version}).status_code == 200

    blocked = admin.delete(f"/admin/model/profiles/{profiles['gpt-4.1']['id']}", params={"expected_revision": profiles["gpt-4.1"]["revision"] + 1})
    assert blocked.status_code == 400

    removed = admin.delete(f"/admin/model/profiles/{profiles['gpt-4.1-mini']['id']}", params={"expected_revision": profiles["gpt-4.1-mini"]["revision"] + 1})
    assert removed.status_code == 200
    assert [p["model_name"] for p in removed.json()["profiles"]] == ["gpt-4.1"]
    assert [p["model_name"] for p in clients["user"].get("/agent/model-connections").json()["profiles"] if p.get("scope") == "platform"] == ["gpt-4.1"]


def test_admin_batch_create_profiles_and_pricing(clients, monkeypatch):
    from app.api import admin as admin_api

    probes: list[str] = []

    class Provider:
        async def probe_vision(self):
            probes.append("probe")
            return {"status": "supported", "detail": "ok"}

    monkeypatch.setattr(admin_api, "build_model_provider", lambda **_: Provider())
    connection = clients["admin"].post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
        "api_key": "sk-platform-secret"}).json()["connections"][0]
    batch = clients["admin"].post("/admin/model/profiles/batch", json={
        "connection_id": connection["id"],
        "items": [
            {"model_name": "grok-4.6"},
            {"model_name": "grok-4.6"},
            {"model_name": "custom-art", "output_types": ["image"]},
        ],
    })
    assert batch.status_code == 200
    profiles = {p["model_name"]: p for p in batch.json()["profiles"]}
    assert set(profiles) == {"grok-4.6", "custom-art"}
    assert all(not p["enabled"] for p in profiles.values())
    assert len(probes) == 1
    assert "vision" in profiles["grok-4.6"]["supported_purposes"]

    updated = clients["admin"].patch(f"/admin/model/profiles/{profiles['grok-4.6']['id']}", json={
        "expected_revision": profiles["grok-4.6"]["revision"],
        "price_per_million_input": 2.5,
        "price_per_million_output": 10.0,
    })
    assert updated.status_code == 200
    priced = next(p for p in updated.json()["profiles"] if p["id"] == profiles["grok-4.6"]["id"])
    assert priced["price_per_million_input"] == 2.5
    assert priced["price_per_million_output"] == 10.0


def test_admin_profile_connectivity_test_hides_upstream_secrets(clients, monkeypatch):
    from app.api import admin as admin_api
    from app.models import ModelProviderError

    class OkProvider:
        async def check_connection(self):
            return None

    class FailProvider:
        async def check_connection(self):
            raise ModelProviderError("authentication_failed", "Bearer sk-upstream-leak")

    connection = clients["admin"].post("/admin/model/connections", json={
        "name": "平台", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
        "api_key": "sk-platform-secret"}).json()["connections"][0]
    profile = clients["admin"].post("/admin/model/profiles", json={"connection_id": connection["id"], "model_name": "gpt-4.1"}).json()["profiles"][0]

    monkeypatch.setattr(admin_api, "build_model_provider", lambda **_: OkProvider())
    ok_res = clients["admin"].post(f"/admin/model/profiles/{profile['id']}/test")
    assert ok_res.status_code == 200
    assert ok_res.json()["ok"] is True

    monkeypatch.setattr(admin_api, "build_model_provider", lambda **_: FailProvider())
    fail_res = clients["admin"].post(f"/admin/model/profiles/{profile['id']}/test")
    assert fail_res.status_code == 200
    assert fail_res.json()["ok"] is False
    assert fail_res.json()["error_code"] == "authentication_failed"
    assert "sk-upstream-leak" not in fail_res.text


def test_admin_overview_and_model_health_aggregation(clients):
    from app.observability.model_monitor import record_model_service_event
    from app.workspace import use_workspace, workspace_root_for

    created = publish(clients["admin"])
    profile = created["profiles"][0]
    version = clients["admin"].get("/admin/model/catalog").json()["purpose_version"]
    clients["admin"].post("/admin/model/defaults/chat", json={"profile_id": profile["id"], "expected_version": version})

    with use_workspace(2, workspace_root_for(2)):
        record_model_service_event(
            request_kind="chat", status="success", latency_ms=120, model_name="gpt-4.1",
            base_url="https://upstream.example.test/v1", input_tokens=100, output_tokens=50, cost_usd=0.01,
            identity={"profile_id": f"platform:{profile['id']}", "connection_id": f"platform:{created['connections'][0]['id']}"},
        )
        record_model_service_event(
            request_kind="chat", status="error", error_code="rate_limited", latency_ms=80, model_name="gpt-4.1",
            base_url="https://upstream.example.test/v1",
            identity={"profile_id": f"platform:{profile['id']}", "connection_id": f"platform:{created['connections'][0]['id']}"},
        )
        record_model_service_event(
            request_kind="transport_attempt", status="error", error_code="rate_limited", latency_ms=10, model_name="gpt-4.1",
            base_url="https://upstream.example.test/v1",
            identity={"profile_id": f"platform:{profile['id']}", "connection_id": f"platform:{created['connections'][0]['id']}"},
        )

    overview = clients["admin"].get("/admin/overview")
    assert overview.status_code == 200
    body = overview.json()
    assert body["users"]["total"] == 2
    assert body["users"]["admins"] == 1
    assert body["models"]["profiles_published"] == 1
    assert body["usage_7d"]["calls"] == 2
    assert body["usage_7d"]["errors"] == 1
    assert body["usage_7d"]["success_rate"] == 50.0

    health = clients["admin"].get("/admin/model/health", params={"hours": 24})
    assert health.status_code == 200
    stat = health.json()[profile["id"]]
    assert stat["calls"] == 2
    assert stat["errors"] == 1
    assert stat["avg_latency_ms"] == 120
    assert stat["error_breakdown"][0]["code"] == "rate_limited"


def test_admin_user_management_disable_revoke_unlock_and_last_admin(clients):
    from app.config import get_settings

    admin = clients["admin"]
    user = clients["user"]
    listed = admin.get("/admin/users", params={"q": "user@example.com"})
    assert listed.status_code == 200
    page = listed.json()
    assert page["total"] == 1
    item = page["items"][0]
    assert item["status"] == "active"
    assert item["login_methods"] == ["password"]
    assert item["active_sessions"] >= 1

    # 连续输错密码触发登录锁定，再由管理员解锁。
    anon = TestClient(app)
    for _ in range(get_settings().login_max_attempts):
        anon.post("/auth/login", json={"email": "user@example.com", "password": "wrong-password"})
    assert anon.post("/auth/login", json={"email": "user@example.com", "password": PASSWORD}).status_code == 429
    assert admin.get("/admin/users", params={"q": "user@example.com"}).json()["items"][0]["locked"] is True
    assert admin.post(f"/admin/users/{item['id']}/unlock").json()["cleared"] >= 1
    assert admin.get("/admin/users", params={"q": "user@example.com"}).json()["items"][0]["locked"] is False

    # 不能停用最后一名活跃管理员。
    assert admin.patch("/admin/users/1/status", json={"status": "disabled"}).status_code == 409

    # 停用普通用户会立即撤销会话并阻止已持令牌与密码登录。
    disabled = admin.patch(f"/admin/users/{item['id']}/status", json={"status": "disabled"})
    assert disabled.status_code == 200
    assert disabled.json()["revoked_sessions"] >= 1
    assert user.get("/auth/me").status_code == 403
    assert anon.post("/auth/login", json={"email": "user@example.com", "password": PASSWORD}).status_code == 403

    # 恢复后允许重新登录，并验证主动踢下线。
    assert admin.patch(f"/admin/users/{item['id']}/status", json={"status": "active"}).status_code == 200
    fresh_token = anon.post("/auth/login", json={"email": "user@example.com", "password": PASSWORD}).json()["access_token"]
    assert admin.post(f"/admin/users/{item['id']}/revoke-sessions").json()["revoked"] >= 1
    assert anon.get("/auth/me", headers={"Authorization": f"Bearer {fresh_token}"}).status_code == 401


def test_admin_user_detail_sessions_usage_and_sorting(clients):
    from app import platform_ops
    from app.db import connect
    from app.workspace import auth_db_path

    admin = clients["admin"]
    assert clients["user"].get("/admin/users/2").status_code == 403
    assert admin.get("/admin/users/999").status_code == 404

    platform_ops.record_platform_usage_event(
        user_id=2, profile_id="platform:p1", model_name="gpt-4.1",
        status="success", latency_ms=100, input_tokens=30, output_tokens=12, cost_usd=0.01,
    )
    admin.put("/admin/policy", json={"user_daily_call_limit": 50})
    detail = admin.get("/admin/users/2").json()
    assert detail["email"] == "user@example.com"
    assert "password_hash" not in detail
    assert detail["usage"]["today"] == {"calls": 1, "tokens": 42, "call_limit": 50, "token_limit": None,
                                        "images": 0, "videos": 0, "image_limit": None, "video_limit": None}
    assert detail["usage"]["rows"][0]["model_name"] == "gpt-4.1"
    assert detail["last_active_at"] is not None
    assert all(not item["current"] for item in detail["sessions"])

    # 单独下线一个会话：其余会话保留，并写入审计。
    before = len(detail["sessions"])
    target = detail["sessions"][0]["id"]
    assert admin.delete(f"/admin/users/2/sessions/{target}").json() == {"ok": True}
    assert len(admin.get("/admin/users/2").json()["sessions"]) == before - 1
    assert admin.delete(f"/admin/users/2/sessions/{target}").status_code == 404
    assert admin.get("/admin/audit-logs", params={"action": "user.revoke_session"}).json()["total"] == 1

    # 管理员不能在后台下线自己当前正在使用的会话。
    own = next(item for item in admin.get("/auth/me/sessions").json()["items"] if item["current"])
    assert admin.delete(f"/admin/users/1/sessions/{own['id']}").status_code == 400

    # 按最近活跃排序：把普通用户的会话时间调到更晚。
    with connect(auth_db_path()) as conn:
        conn.execute("UPDATE auth_sessions SET last_used_at = last_used_at + 3600 WHERE user_id = 2")
    by_active = admin.get("/admin/users", params={"sort": "last_active"}).json()["items"]
    assert [item["id"] for item in by_active] == [2, 1]
    assert [item["id"] for item in admin.get("/admin/users").json()["items"]] == [2, 1]
    assert admin.get("/admin/users", params={"sort": "bad"}).status_code == 422


def test_admin_user_list_filters_locked_accounts(clients):
    from app.config import get_settings

    admin = clients["admin"]
    assert admin.get("/admin/users", params={"locked": True}).json()["total"] == 0
    anon = TestClient(app)
    for _ in range(get_settings().login_max_attempts):
        anon.post("/auth/login", json={"email": "user@example.com", "password": "wrong-password"})
    page = admin.get("/admin/users", params={"locked": True}).json()
    assert page["total"] == 1
    assert page["items"][0]["email"] == "user@example.com"


def test_admin_audit_logs_and_system_rebuild_guard(clients):
    publish(clients["admin"])
    logs = clients["admin"].get("/admin/audit-logs", params={"action": "connection.create"})
    assert logs.status_code == 200
    body = logs.json()
    assert body["total"] >= 1
    assert body["items"][0]["actor_email"] == "admin@example.com"
    assert "sk-platform-secret" not in logs.text

    assert clients["user"].post("/system/database-rebuild", json={"confirmation": "确认重建团团数据库"}).status_code == 403
    assert clients["admin"].post("/system/database-rebuild", json={"confirmation": "wrong"}).status_code == 422


def test_platform_usage_daily_retains_90_days_and_exports_csv(clients):
    from datetime import datetime, timedelta, timezone
    from app import platform_ops
    from app.db import connect
    from app.observability.model_monitor import record_model_service_event
    from app.workspace import use_workspace, workspace_db_path, workspace_root_for

    created = publish(clients["admin"])
    profile = created["profiles"][0]
    old_day = (datetime.now(timezone.utc) - timedelta(days=75)).strftime("%Y-%m-%d")

    # 直接写入 75 天前的汇总行 + 一条实时事件，验证工作区被清理后平台 90 天汇总仍完整保留。
    platform_ops.record_platform_usage_event(
        user_id=2, profile_id=f"platform:{profile['id']}", model_name="gpt-4.1",
        status="success", latency_ms=200, input_tokens=500, output_tokens=100, cost_usd=0.05, day=old_day,
    )
    with use_workspace(2, workspace_root_for(2)):
        record_model_service_event(
            request_kind="chat", status="success", latency_ms=100, model_name="gpt-4.1",
            base_url="https://upstream.example.test/v1", input_tokens=200, output_tokens=50, cost_usd=0.02,
            identity={"profile_id": f"platform:{profile['id']}", "connection_id": f"platform:{created['connections'][0]['id']}"},
        )
    # 模拟清理工作区明细事件，平台汇总表不应受影响。
    with connect(workspace_db_path(workspace_root_for(2))) as conn:
        conn.execute("DELETE FROM model_service_events")

    report_90 = clients["admin"].get("/admin/usage/report", params={"days": 90})
    assert report_90.status_code == 200
    data = report_90.json()
    assert len(data["daily"]) == 90
    assert data["summary"]["calls"] == 2
    assert data["summary"]["input_tokens"] == 700
    assert data["rows"][0]["email"] == "user@example.com"

    custom = clients["admin"].get("/admin/usage/report", params={"start": old_day, "end": old_day})
    assert custom.status_code == 200
    assert custom.json()["summary"]["calls"] == 1

    exported = clients["admin"].get("/admin/usage/export", params={"days": 90})
    assert exported.status_code == 200
    assert "text/csv" in exported.headers["content-type"]
    assert "user@example.com" in exported.text
    assert "gpt-4.1" in exported.text


def test_platform_policy_registration_quota_and_announcement(clients):
    from app import platform_ops
    from app.agent.model_catalog import get_profile_connection
    from app.workspace import use_workspace, workspace_root_for

    publish(clients["admin"])
    profile_id = next(p for p in clients["user"].get("/agent/model-connections").json()["profiles"] if p.get("scope") == "platform")["id"]

    # 关闭开放注册与发布公告。
    updated = clients["admin"].put("/admin/policy", json={
        "registration_open": False,
        "user_daily_call_limit": 1,
        "announcement_enabled": True,
        "announcement_title": "系统维护",
        "announcement_body": "今晚 23:00 维护升级",
        "announcement_level": "warning",
    })
    assert updated.status_code == 200
    assert updated.json()["registration_open"] is False

    anon = TestClient(app)
    assert anon.get("/auth/config").json()["registration_open"] is False
    assert anon.post("/auth/register", json={"email": "new@example.com", "password": PASSWORD}).status_code == 403
    ann = anon.get("/system/announcement")
    assert ann.status_code == 200
    assert ann.json() == {"enabled": True, "title": "系统维护", "body": "今晚 23:00 维护升级", "level": "warning"}

    # 记录 1 次调用达到单用户每日上限后，普通用户解析平台模型应被配额拦截。
    platform_ops.record_platform_usage_event(
        user_id=2, profile_id=profile_id, model_name="gpt-4.1",
        status="success", latency_ms=100, input_tokens=10, output_tokens=10, cost_usd=None,
    )
    with use_workspace(2, workspace_root_for(2)):
        with pytest.raises(platform_ops.PlatformQuotaExceeded):
            get_profile_connection(profile_id)

    # 关闭普通用户使用平台模型开关后，同样拒绝普通用户。
    assert clients["admin"].put("/admin/policy", json={"user_daily_call_limit": None, "allow_platform_models_for_users": False}).status_code == 200
    with use_workspace(2, workspace_root_for(2)):
        with pytest.raises(platform_ops.PlatformQuotaExceeded):
            get_profile_connection(profile_id)


def test_platform_fallback_policy_api_is_retired(clients):
    admin = clients["admin"]
    assert admin.get("/admin/model/fallbacks").status_code == 404
    assert admin.put("/admin/model/fallbacks", json={"enabled": True}).status_code in {404, 405}


def test_platform_error_rate_alert_webhook_and_qq_cooldown(clients, monkeypatch):
    from app import platform_ops

    sent: list[tuple[str, dict]] = []
    monkeypatch.setattr(platform_ops, "_send_webhook", lambda url, payload: sent.append((url, payload)))
    monkeypatch.setattr(platform_ops, "_send_qq_group", lambda app_id, secret, group, text: sent.append(("qq", {"app_id": app_id, "secret": secret, "group": group, "text": text})))

    saved = clients["admin"].put("/admin/policy", json={
        "alert_enabled": True,
        "alert_error_rate_threshold": 50.0,
        "alert_min_calls": 4,
        "alert_window_minutes": 15,
        "alert_cooldown_minutes": 30,
        "alert_channel": "webhook",
        "alert_webhook_url": "https://hooks.example.test/services/secret-token?key=abc",
    })
    assert saved.status_code == 200
    assert saved.json()["alert_webhook_configured"] is True
    assert "secret-token" not in saved.text
    assert "key=abc" not in saved.text

    # SSRF 防护：拦截内网、本机和云元数据 Webhook 地址。
    for bad_url in ("http://127.0.0.1/hook", "http://169.254.169.254/latest", "http://localhost:8080/hook"):
        assert clients["admin"].put("/admin/policy", json={"alert_webhook_url": bad_url}).status_code == 400

    for status in ("success", "error", "error", "error"):
        platform_ops.record_platform_usage_event(
            user_id=2, profile_id="platform:p1", model_name="gpt-4.1",
            status=status, latency_ms=100, input_tokens=1, output_tokens=1, cost_usd=None, error_code="rate_limited",
        )
    test_res = clients["admin"].post("/admin/alerts/test")
    assert test_res.status_code == 200
    assert test_res.json()["status"] == "sent"

    # 测试 QQ 群通道，密钥走 secret_store 且不回显明文。
    qq_saved = clients["admin"].put("/admin/policy", json={
        "alert_channel": "qq_group",
        "alert_qq_app_id": "10001",
        "alert_qq_group_openid": "group-openid",
        "alert_qq_app_secret": "qq-top-secret",
    })
    assert qq_saved.status_code == 200
    assert qq_saved.json()["alert_qq_secret_configured"] is True
    assert "qq-top-secret" not in qq_saved.text
    assert platform_ops._get_alert_qq_secret() == "qq-top-secret"
    assert clients["admin"].post("/admin/alerts/test").json()["status"] == "sent"
    assert any(kind == "qq" and data["secret"] == "qq-top-secret" for kind, data in sent)
    assert len(clients["admin"].get("/admin/alerts/history").json()) >= 2


def test_quota_and_disabled_sharing_keep_capabilities_safe_and_return_429(clients):
    from app import platform_ops

    created = publish(clients["admin"])
    profile = created["profiles"][0]
    version = clients["admin"].get("/admin/model/catalog").json()["purpose_version"]
    clients["admin"].post("/admin/model/defaults/chat", json={"profile_id": profile["id"], "expected_version": version})

    # 用户配额打满后，/agent/capabilities 不应 500，而是降级返回 configured=False 提示。
    clients["admin"].put("/admin/policy", json={"user_daily_call_limit": 1})
    platform_ops.record_platform_usage_event(
        user_id=2, profile_id=f"platform:{profile['id']}", model_name="gpt-4.1",
        status="success", latency_ms=100, input_tokens=10, output_tokens=10, cost_usd=None,
    )
    caps = clients["user"].get("/agent/capabilities")
    assert caps.status_code == 200
    assert caps.json()["configured"] is False
    assert "上限" in caps.json()["setup_message"]

    # 关闭普通用户共享模型后，用户模型目录隐藏平台模型，且 /agent/capabilities 仍安全返回 200。
    clients["admin"].put("/admin/policy", json={"user_daily_call_limit": None, "allow_platform_models_for_users": False})
    user_profiles = [p for p in clients["user"].get("/agent/model-connections").json()["profiles"] if p.get("scope") == "platform"]
    assert user_profiles == []
    assert clients["user"].get("/agent/capabilities").status_code == 200


def test_csv_escaping_hourly_health_persistence_and_locked_cleanup(clients, monkeypatch):
    import sqlite3
    from app import platform_ops
    from app.db import connect
    from app.observability.model_monitor import record_model_service_event
    from app.workspace import use_workspace, workspace_db_path, workspace_root_for

    created = publish(clients["admin"])
    profile = created["profiles"][0]

    with use_workspace(2, workspace_root_for(2)):
        record_model_service_event(
            request_kind="chat", status="error", error_code="rate_limited", latency_ms=90, model_name="gpt-4.1",
            base_url="https://upstream.example.test/v1",
            identity={"profile_id": f"platform:{profile['id']}", "connection_id": f"platform:{created['connections'][0]['id']}"},
        )
    # 清空工作区明细后，平台小时健康表仍保留 24h 健康数据（且无需扫工作区）。
    with connect(workspace_db_path(workspace_root_for(2))) as conn:
        conn.execute("DELETE FROM model_service_events")

    health = clients["admin"].get("/admin/model/health", params={"hours": 24})
    assert health.status_code == 200
    assert health.json()[profile["id"]]["errors"] == 1
    assert health.json()[profile["id"]]["error_breakdown"][0]["code"] == "rate_limited"

    # CSV 公式注入防护。
    assert platform_ops.csv_safe_cell("=cmd|'/C calc'!A0") == "'=cmd|'/C calc'!A0"
    assert platform_ops.csv_safe_cell("+1+1") == "'+1+1"
    clients["admin"].post("/admin/model/connections", json={
        "name": "=1+1", "model_base_url": "https://upstream.example.test/v1", "model_protocol": "openai",
    })
    csv_res = clients["admin"].get("/admin/audit-logs/export", params={"action": "connection.create"})
    assert csv_res.status_code == 200
    assert "'=1+1" in csv_res.text

    # 模拟 VACUUM 锁忙时安全跳过而不抛 500。
    orig_connect = sqlite3.connect
    monkeypatch.setattr(
        platform_ops.sqlite3,
        "connect",
        lambda *args, **kwargs: (_ for _ in ()).throw(sqlite3.OperationalError("database is locked"))
        if "isolation_level" in kwargs and kwargs["isolation_level"] is None
        else orig_connect(*args, **kwargs),
    )
    cleaned = clients["admin"].post("/admin/storage/cleanup", json={"prune_model_events": False, "prune_expired_sessions": True, "vacuum_dbs": True})
    assert cleaned.status_code == 200
    assert cleaned.json()["skipped_locked_dbs"] >= 1


def test_admin_storage_stats_safe_cleanup_and_audit_export(clients):
    from app.db import connect
    from app.workspace import workspace_db_path, workspace_root_for

    publish(clients["admin"])
    ws_root = workspace_root_for(2)
    att_dir = ws_root / "attachments"
    att_dir.mkdir(parents=True, exist_ok=True)
    preserved = att_dir / "keep-me.txt"
    preserved.write_text("important user file", encoding="utf-8")

    with connect(workspace_db_path(ws_root)) as conn:
        conn.execute(
            """INSERT INTO model_service_events (request_kind, status, latency_ms, total_tokens, model_name, base_url, created_at)
               VALUES ('chat', 'success', 50, 10, 'gpt-4.1', '', datetime('now', '-45 days'))"""
        )

    stats = clients["admin"].get("/admin/storage")
    assert stats.status_code == 200
    assert stats.json()["total_bytes"] > 0
    assert any(ws["email"] == "user@example.com" and ws["attachments_bytes"] > 0 for ws in stats.json()["workspaces"])

    cleaned = clients["admin"].post("/admin/storage/cleanup", json={
        "prune_model_events": True,
        "older_than_days": 30,
        "prune_expired_sessions": True,
        "vacuum_dbs": True,
    })
    assert cleaned.status_code == 200
    assert cleaned.json()["deleted_model_events"] >= 1
    assert preserved.exists() and preserved.read_text(encoding="utf-8") == "important user file"

    audit_csv = clients["admin"].get("/admin/audit-logs/export", params={"q": "workspaces"})
    assert audit_csv.status_code == 200
    assert "text/csv" in audit_csv.headers["content-type"]
    assert "storage.cleanup" in audit_csv.text

def _publish_media(admin, model_name, base_url, protocol="auto"):
    created = admin.post("/admin/model/connections", json={
        "name": model_name, "model_base_url": base_url, "model_protocol": protocol,
        "api_key": "synthetic-key", "model_name": model_name})
    assert created.status_code == 200, created.text
    return next(p for p in created.json()["profiles"] if p["model_name"] == model_name)


def _exhaust_user_quota(admin):
    from app import platform_ops

    assert admin.put("/admin/policy", json={"user_daily_call_limit": 1}).status_code == 200
    platform_ops.record_platform_usage_event(
        user_id=2, profile_id="platform:used", model_name="used",
        status="success", latency_ms=1, input_tokens=1, output_tokens=1, cost_usd=None,
    )


def test_exhausted_quota_still_queries_and_cancels_submitted_videos(clients, monkeypatch):
    import time
    from uuid import uuid4

    import httpx

    from app.video_studio import service as video_service

    profile = _publish_media(clients["admin"], "sora-2", "https://video.example.test/v1")
    upstream = {"created": 0, "complete": False, "deleted": []}

    def handler(request):
        if request.method == "POST":
            upstream["created"] += 1
            return httpx.Response(200, json={"id": f"up-{upstream['created']}", "status": "in_progress"})
        if request.method == "DELETE":
            upstream["deleted"].append(request.url.path.rsplit("/", 1)[-1])
            return httpx.Response(200)
        if not upstream["complete"]:
            return httpx.Response(502, json={"error": {"message": "bad gateway"}})
        return httpx.Response(200, json={"id": "up-1", "status": "failed", "error": {"message": "上游生成失败"}})

    build = video_service.build_video_provider
    monkeypatch.setattr(video_service, "build_video_provider", lambda c: build(c, transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(video_service, "POLL_INTERVAL_SECONDS", 0.02)

    with clients["user"] as user:
        tasks = []
        for prompt in ("查询", "取消"):
            task = str(uuid4())
            assert user.post("/video-studio/generate", json={
                "request_id": task, "mode": "text_to_video", "prompt": prompt,
                "profile_id": f"platform:{profile['id']}"}).status_code == 202
            deadline = time.monotonic() + 3
            while user.get(f"/video-studio/tasks/{task}").json()["status"] != "uncertain":
                assert time.monotonic() < deadline
                time.sleep(0.03)
            tasks.append(task)

        _exhaust_user_quota(clients["admin"])
        upstream["complete"] = True
        assert user.get(f"/video-studio/tasks/{tasks[0]}").json()["status"] == "failed"
        assert user.post(f"/video-studio/tasks/{tasks[1]}/cancel").json()["status"] == "cancelled"
        assert upstream["deleted"] == ["up-2"]


def test_exhausted_quota_is_written_back_to_chat_image_reply(clients, monkeypatch):
    import asyncio
    import json
    from unittest.mock import AsyncMock

    import app.chat.execution as execution
    from app.chat.studio_generate import resume_chat_proposal
    from app.db import connect
    from app.domain import AgentRunResult, AgentStreamEvent
    from app.workspace import use_workspace, workspace_root_for

    _publish_media(clients["admin"], "gpt-image-2", "https://images.example.test/v1", "images")

    class TextRuntime:
        async def run_stream(self, text, **kwargs):
            yield AgentStreamEvent(type="completed", result=AgentRunResult(
                content="保留这句文案", provider="test", platform="test", rounds=1))

    monkeypatch.setattr(execution, "get_agent_runtime", lambda *a, **k: TextRuntime())
    user = clients["user"]
    cid = user.post("/conversations", json={"title": "超额生图"}).json()["id"]

    def send(run_id):
        response = user.post("/ag-ui", json={
            "threadId": str(cid), "runId": run_id, "state": {}, "tools": [], "context": [], "forwardedProps": {},
            "messages": [{"id": f"in-{run_id}", "role": "user", "content": "写一句文案，再生成一张猫咪海报"}]})
        assert response.status_code == 200
        assert "RUN_FINISHED" in response.text and "RUN_ERROR" not in response.text

    def latest():
        with use_workspace(2, workspace_root_for(2)), connect() as conn:
            return conn.execute(
                "SELECT p.assistant_message_id,p.request_id,m.content,m.payload_json,t.status,t.error "
                "FROM chat_image_proposals p JOIN chat_messages m ON m.id=p.assistant_message_id "
                "JOIN image_studio_tasks t ON t.id=p.request_id ORDER BY p.user_message_id DESC LIMIT 1").fetchone()

    def assert_written_back(row):
        assert row["status"] == "failed" and "上限" in row["error"]
        assert "图片未生成：" in row["content"] and "上限" in row["content"]
        assert "image_proposal" not in json.loads(row["payload_json"])

    # 回复落库时尚未提交，额度随后用完：重放同一运行会走恢复路径。
    with monkeypatch.context() as patch:
        patch.setattr(execution, "submit_chat_proposal", AsyncMock())
        send("queued-run")
    queued = latest()
    assert queued["status"] == "running"
    _exhaust_user_quota(clients["admin"])
    with use_workspace(2, workspace_root_for(2)):
        assert asyncio.run(resume_chat_proposal(queued["assistant_message_id"], queued["request_id"]))
    row = latest()
    assert row["status"] == "failed" and "上限" in row["error"] and "图片未生成：" in row["content"]

    send("over-quota-run")
    assert_written_back(latest())


def _ledger():
    from app.db import connect
    from app.platform_models import platform_db_path

    with connect(platform_db_path()) as conn:
        return [tuple(row) for row in conn.execute(
            "SELECT user_id, kind, quantity, cost_usd FROM platform_media_charges ORDER BY rowid")]


def _set_price(admin, profile, kind, price):
    response = admin.put(f"/admin/model/media-prices/{profile['id']}", json={"kind": kind, "unit_price_usd": price})
    assert response.status_code == 200, response.text


def test_media_charge_reserves_once_and_only_releases_definite_rejections(clients):
    from concurrent.futures import ThreadPoolExecutor
    from contextvars import copy_context

    import httpx
    from openai import APIStatusError

    from app import platform_ops
    from app.models import ModelProviderError
    from app.models.image_errors import ImageRequestError
    from app.models.video_providers import VideoRequestError
    from app.workspace import use_workspace, workspace_root_for

    connection = {"profile_id": "platform:p1", "model_name": "image-model"}

    def charge(operation_id, error=None, kind="image", quantity=1, model=connection):
        with platform_ops.media_charge(model, operation_id, kind, quantity):
            if error:
                raise error

    def wrapped(status):
        upstream = APIStatusError("boom", response=httpx.Response(status, request=httpx.Request("POST", "https://x.test")), body=None)
        error = ModelProviderError("provider_error", "boom")
        error.__cause__ = upstream
        return error

    assert clients["admin"].put("/admin/policy", json={"user_daily_image_limit": 10}).status_code == 200
    with use_workspace(2, workspace_root_for(2)):
        charge("own", model={"profile_id": "mine", "model_name": "own"})
        assert _ledger() == []
        for operation_id, error in (
            ("a", ImageRequestError("image_request_rejected", definitely_rejected=True)),
            ("b", wrapped(400)),
            ("c", VideoRequestError("rejected", "no", definitely_rejected=True)),
        ):
            with pytest.raises(type(error)):
                charge(operation_id, error)
        assert _ledger() == []
        for operation_id, error in (
            ("d", ImageRequestError("service_unavailable", definitely_rejected=False)),
            ("e", wrapped(502)),
            ("f", TimeoutError()),
        ):
            with pytest.raises(type(error)):
                charge(operation_id, error)
        # 未定价：计次数、费用为空。
        assert _ledger() == [(2, "image", 1, None)] * 3
        # 同一编号沿用原行，重试被拒也不删掉此前可能已执行的记录。
        with pytest.raises(VideoRequestError):
            charge("d", VideoRequestError("rejected", "no", definitely_rejected=True))
        assert len(_ledger()) == 3

    assert clients["admin"].put("/admin/policy", json={"global_daily_image_limit": 4}).status_code == 200

    def attempt(operation_id):
        try:
            charge(operation_id)
        except platform_ops.PlatformQuotaExceeded:
            return False
        return True

    with use_workspace(2, workspace_root_for(2)), ThreadPoolExecutor(2) as pool:
        results = [pool.submit(copy_context().run, attempt, name) for name in ("g", "h")]
        assert sorted(item.result() for item in results) == [False, True]


def test_media_cost_shares_the_daily_budget_and_counts_no_calls(clients):
    from app import platform_ops
    from app.workspace import use_workspace, workspace_root_for

    admin = clients["admin"]
    profile = _publish_media(admin, "gpt-image-2", "https://images.example.test/v1", "images")
    assert clients["user"].put(f"/admin/model/media-prices/{profile['id']}", json={"kind": "image", "unit_price_usd": 1}).status_code == 403
    assert admin.put("/admin/model/media-prices/missing", json={"kind": "image", "unit_price_usd": 1}).status_code == 404
    assert admin.put(f"/admin/model/media-prices/{profile['id']}", json={"kind": "image", "unit_price_usd": -1}).status_code == 422
    _set_price(admin, profile, "image", 0.6)
    assert admin.get("/admin/model/media-prices").json() == [{"profile_id": profile["id"], "kind": "image", "unit_price_usd": 0.6}]
    assert admin.get("/admin/audit-logs", params={"action": "media_price.update"}).json()["total"] == 1
    assert admin.put("/admin/policy", json={"global_daily_cost_limit_usd": 1.2}).status_code == 200
    connection = {"profile_id": f"platform:{profile['id']}", "model_name": "gpt-image-2"}

    with use_workspace(2, workspace_root_for(2)):
        platform_ops.record_platform_usage_event(
            user_id=2, profile_id=connection["profile_id"], model_name="gpt-image-2",
            status="success", latency_ms=10, input_tokens=0, output_tokens=0, cost_usd=None)
        with platform_ops.media_charge(connection, "one", "image", 1):
            pass
        platform_ops.check_platform_quota(2)
        with platform_ops.media_charge(connection, "two", "image", 1):
            pass
        with pytest.raises(platform_ops.PlatformQuotaExceeded, match="费用预算"):
            with platform_ops.media_charge(connection, "three", "image", 1):
                pytest.fail("超过费用上限后不应调用上游")
        # 图片费用与对话共用同一上限。
        with pytest.raises(platform_ops.PlatformQuotaExceeded, match="费用预算"):
            platform_ops.check_platform_quota(2)

    report = admin.get("/admin/usage/report").json()
    assert report["summary"]["calls"] == 1 and report["summary"]["cost_usd"] == 1.2
    assert [(row["calls"], row["cost_usd"]) for row in report["rows"]] == [(1, 1.2)]
    assert "1.200000" in admin.get("/admin/usage/export").text
    usage = admin.get("/admin/users/2").json()["usage"]
    assert usage["today"]["images"] == 2 and usage["today"]["videos"] == 0
    assert usage["rows"][0]["cost_usd"] == 1.2


def test_platform_image_call_sites_charge_and_enforce_limits(clients, monkeypatch):
    import base64
    import time
    from io import BytesIO
    from uuid import uuid4

    import httpx
    from openai import AsyncOpenAI
    from PIL import Image

    import app.chat.execution as execution
    from app.domain import AgentRunResult, AgentStreamEvent

    admin = clients["admin"]
    profile = _publish_media(admin, "gpt-image-2", "https://images.example.test/v1", "images")
    _set_price(admin, profile, "image", 0.5)
    picture = BytesIO()
    Image.new("RGB", (64, 64), "blue").save(picture, "PNG")
    upstream = {"status": 200, "calls": 0}

    def handler(request):
        upstream["calls"] += 1
        if upstream["status"] != 200:
            return httpx.Response(upstream["status"], json={"error": {"message": "nope"}})
        return httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(picture.getvalue()).decode()}]})

    monkeypatch.setattr("app.models.openai_compatible.AsyncOpenAI", lambda **kwargs: AsyncOpenAI(
        api_key=kwargs["api_key"], base_url=kwargs["base_url"], max_retries=0,
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler))))

    class TextRuntime:
        async def run_stream(self, text, **kwargs):
            yield AgentStreamEvent(type="completed", result=AgentRunResult(
                content="保留这句文案", provider="test", platform="test", rounds=1))

    monkeypatch.setattr(execution, "get_agent_runtime", lambda *a, **k: TextRuntime())

    def limit(value):
        assert admin.put("/admin/policy", json={"user_daily_image_limit": value}).status_code == 200

    with clients["user"] as user:
        def settled(task_id):
            deadline = time.monotonic() + 5
            while (task := user.get(f"/image-studio/tasks/{task_id}").json())["status"] == "running":
                assert time.monotonic() < deadline
                time.sleep(0.02)
            return task

        def studio():
            task_id = str(uuid4())
            response = user.post("/image-studio/generate", json={
                "request_id": task_id, "prompt": "日落", "profile_id": f"platform:{profile['id']}"})
            assert response.status_code == 202, response.text
            return settled(task_id)

        cid = user.post("/conversations", json={"title": "生图计费"}).json()["id"]

        def chat():
            run_id = str(uuid4())
            assert user.post("/ag-ui", json={
                "threadId": str(cid), "runId": run_id, "state": {}, "tools": [], "context": [], "forwardedProps": {},
                "messages": [{"id": f"in-{run_id}", "role": "user", "content": "写一句文案，再生成一张猫咪海报"}],
            }).status_code == 200
            messages = user.get("/chat/messages", params={"conversation_id": cid}).json()
            proposal = [m for m in messages if m["role"] == "assistant"][-1]["payload"]["image_proposal"]
            return settled(proposal["request_id"])

        def edit(asset_id):
            return user.post(f"/chat-assets/{asset_id}/edits", json={
                "mode": "edit", "operation_id": str(uuid4()), "prompt": "变橙色", "confirm_data_boundary": True})

        first = studio()
        assert first["status"] == "done", first
        asset_id = first["assets"][0]["id"]
        assert chat()["status"] == "done"
        assert edit(asset_id).status_code == 200
        charged = [(2, "image", 1, 0.5)] * 3
        assert _ledger() == charged

        upstream["status"] = 400
        assert studio()["status"] == "failed"
        assert chat()["status"] == "failed"
        assert edit(asset_id).status_code == 502
        assert _ledger() == charged

        limit(3)
        calls = upstream["calls"]
        for task in (studio(), chat()):
            assert task["status"] == "failed" and "生图次数已达上限" in task["error"]
        rejected = edit(asset_id)
        assert rejected.status_code == 429 and "生图次数已达上限" in rejected.json()["detail"]
        assert upstream["calls"] == calls and _ledger() == charged

        limit(None)
        upstream["status"] = 500
        assert studio()["status"] == "uncertain"
        assert _ledger() == [*charged, (2, "image", 1, 0.5)]


def test_platform_video_call_site_charges_seconds_and_enforces_limit(clients, monkeypatch):
    import time
    from uuid import uuid4

    import httpx

    from app.video_studio import service as video_service

    admin = clients["admin"]
    profile = _publish_media(admin, "sora-2", "https://video.example.test/v1")
    _set_price(admin, profile, "video", 0.1)
    upstream = {"status": 400, "posts": 0}

    def handler(request):
        if request.method == "POST":
            upstream["posts"] += 1
            if upstream["status"] != 200:
                return httpx.Response(upstream["status"], json={"error": {"message": "nope"}})
            return httpx.Response(200, json={"id": "up-1", "status": "in_progress"})
        return httpx.Response(200, json={"id": "up-1", "status": "failed", "error": {"message": "上游生成失败"}})

    build = video_service.build_video_provider
    monkeypatch.setattr(video_service, "build_video_provider", lambda c: build(c, transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(video_service, "POLL_INTERVAL_SECONDS", 0.02)

    with clients["user"] as user:
        def run():
            task_id = str(uuid4())
            assert user.post("/video-studio/generate", json={
                "request_id": task_id, "mode": "text_to_video", "prompt": "湖面",
                "profile_id": f"platform:{profile['id']}"}).status_code == 202
            deadline = time.monotonic() + 3
            while (task := user.get(f"/video-studio/tasks/{task_id}").json())["status"] in {"queued", "running"}:
                assert time.monotonic() < deadline
                time.sleep(0.02)
            return task

        assert run()["status"] == "failed"
        assert _ledger() == []
        upstream["status"] = 200
        # 上游受理后生成失败仍记费。
        assert run()["status"] == "failed"
        assert _ledger() == [(2, "video", 5, 0.5)]
        assert admin.put("/admin/policy", json={"user_daily_video_limit": 1}).status_code == 200
        blocked = run()
        assert blocked["status"] == "failed" and "视频生成次数已达上限" in blocked["error"]
        assert upstream["posts"] == 2 and len(_ledger()) == 1
