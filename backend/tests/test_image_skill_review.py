import asyncio
import base64
import hashlib
import json
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from PIL import Image

from app import db
from app.agent import image_review as review
from app.attachments import service as attachments
from app.chat import chat_image_edit
from app.chat.conversations import create_conversation
from app.chat.image_assets import asset_metadata, begin_generation, persist_images
from app.domain import ModelResponse
from app.domain.agent import ModelImageOutput
from app.models.openai_compatible import OpenAICompatibleProvider


def _png(color):
    buffer = BytesIO()
    Image.new("RGB", (3, 2), color).save(buffer, format="PNG")
    return buffer.getvalue()


def _reply(text_status="pass", text_evidence="图中没有文字"):
    return ModelResponse(content=json.dumps({"images": [{
        "image": 1,
        "subject": {"status": "pass", "evidence": "画面为纯蓝色"},
        "composition": {"status": "pass", "evidence": "蓝色延伸到四条边"},
        "text": {"status": text_status, "evidence": text_evidence},
    }]}, ensure_ascii=False))


@pytest.fixture
def saved_image(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "review.db")
    db.init_db(db.DB_PATH)
    conversation = create_conversation("图片评审")["id"]
    data = _png("blue")
    with db.connect() as conn:
        conn.executemany("""INSERT INTO model_connections
            (id,name,effective_base_url,protocol,secret_ref,data_boundary) VALUES (?,?,?,'openai','environment:fixture',?)""",
                         [("same", "Same", "https://same.invalid/v1", "private"),
                          ("other", "Other", "https://other.invalid/v1", "other")])
        conn.executemany("""INSERT INTO model_profiles (id,connection_id,model_name,name,capabilities_json)
            VALUES (?,?, 'gpt-4o','Vision','{"vision":"supported"}')""", [("same-vision", "same"), ("other-vision", "other")])
        conn.execute("UPDATE model_routing_policy SET payload_json=? WHERE id=1",
                     (json.dumps({"purpose_defaults": {"vision": "other-vision"}}),))
    begin_generation("edit-result", conversation, {"connection_id": "same", "connection_revision": 1})
    output = ModelImageOutput(item_id="result", base64_data=base64.b64encode(data).decode())
    assets = persist_images("edit-result", ModelResponse(images=[output]), "gpt-image-1")["assets"]
    resolve = Mock(return_value={"connection_id": "same", "connection_revision": 1, "data_boundary": "private",
                                 "connection_effective_base_url": "https://same.invalid/v1", "model_protocol": "openai",
                                 "model_base_url": "https://same.invalid/v1", "api_key": "fixture", "model_name": "gpt-4o"})
    generate = AsyncMock(return_value=_reply())
    factory = Mock(return_value=SimpleNamespace(generate=generate))
    monkeypatch.setattr(review, "get_profile_connection", resolve)
    monkeypatch.setattr(review, "build_model_provider", factory)
    return conversation, assets, data, resolve, factory, generate


def test_review_sends_pixels_from_in_flight_result_and_consented_original(saved_image, tmp_path, monkeypatch):
    conversation, assets, data, resolve, factory, generate = saved_image
    assert asset_metadata(assets[0]["id"])["message_id"] is None
    settings = SimpleNamespace(attachment_vision_enabled=True)
    store = attachments.AttachmentStore(local_root=tmp_path / "objects")
    monkeypatch.setattr(attachments, "get_attachment_store", lambda: store)
    monkeypatch.setattr(attachments, "get_settings", lambda: settings)
    monkeypatch.setattr(chat_image_edit, "get_settings", lambda: settings)
    original = _png("red")
    attachment = attachments.create_attachment(conversation, "image", "source.png", original, store=store)
    attachments.parse_attachment(attachment["id"], store=store)
    source = {"kind": "attachment", "id": attachment["id"], "sha256": hashlib.sha256(original).hexdigest()}
    attachments.prepare_attachment_vision_url(attachment["id"], store=store)

    requirements = "背景改为纯蓝色，不加文字"
    result = asyncio.run(review.review_image_assets(conversation, assets, requirements=requirements, source=source))

    assert result["status"] == "pass" and result["source_compared"] is True
    assert {item["criterion"] for item in result["checks"]} == {"subject", "composition", "text"}
    assert {item["asset_id"] for item in result["checks"]} == {assets[0]["id"]}
    assert result["checks"][0]["evidence"] == "画面为纯蓝色"
    resolve.assert_called_once_with("same-vision")
    factory.assert_called_once()
    assert factory.call_args.kwargs["protocol"] == "openai"
    generate.assert_awaited_once()
    request = generate.await_args.args[0]
    assert request.allow_option_fallback is False
    wire = OpenAICompatibleProvider._convert_message(request.messages[-1])
    assert wire["role"] == "user"
    assert json.loads(wire["content"][0]["text"]) == {
        "requirements": requirements, "result_image_count": 1, "last_image_is_original": True,
    }
    pixels = [base64.b64decode(part["image_url"]["url"].split(",", 1)[1]) for part in wire["content"][1:]]
    assert pixels[0] == data
    with Image.open(BytesIO(pixels[1])) as original_on_wire:
        assert original_on_wire.convert("RGB").getpixel((0, 0)) == (255, 0, 0)

    settings.attachment_vision_enabled = False
    generate.reset_mock()
    result = asyncio.run(review.review_image_assets(conversation, assets, requirements=requirements, source=source))
    assert result == {"status": "unverified", "checks": [], "source_compared": False, "reason": "edit_source_unavailable"}
    generate.assert_not_called()


def test_review_never_dispatches_for_another_conversation_or_boundary(saved_image):
    conversation, assets, _, resolve, factory, _ = saved_image
    other_conversation = create_conversation("其他对话")["id"]
    result = asyncio.run(review.review_image_assets(other_conversation, assets, requirements="纯蓝色"))
    assert result["reason"] == "asset_outside_conversation"
    with db.connect() as conn:
        conn.execute("UPDATE model_profiles SET enabled=0 WHERE id='same-vision'")
    result = asyncio.run(review.review_image_assets(conversation, assets, requirements="纯蓝色"))
    assert result["reason"] == "no_vision_model_in_data_boundary"
    assert result["status"] == "unverified"
    resolve.assert_not_called()
    factory.assert_not_called()


@pytest.mark.parametrize(("reply", "status", "reason"), [
    (_reply("needs_revision", "实际文字写成了 WINTR"), "needs_revision", None),
    (_reply("unverified", "右下角字样模糊"), "unverified", None),
    (_reply(text_evidence="  "), "unverified", "invalid_vision_response"),
    (ModelResponse(content="看起来不错"), "unverified", "invalid_vision_response"),
    (TimeoutError(), "unverified", "vision_request_failed"),
])
def test_review_requires_structured_evidence_and_uses_one_attempt(saved_image, reply, status, reason):
    conversation, assets, _, _, _, generate = saved_image
    if isinstance(reply, Exception):
        generate.side_effect = reply
    else:
        generate.return_value = reply
    result = asyncio.run(review.review_image_assets(conversation, assets, requirements="检查海报文字"))
    assert result["status"] == status and result.get("reason") == reason
    assert bool(result["checks"]) == (reason is None)
    generate.assert_awaited_once()


def test_review_propagates_cancellation(saved_image):
    conversation, assets, _, _, _, generate = saved_image
    generate.side_effect = asyncio.CancelledError
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(review.review_image_assets(conversation, assets, requirements="纯蓝色"))
    generate.assert_awaited_once()
