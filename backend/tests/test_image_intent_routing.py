"""图片意图、能力路由、授权、任务契约与交付核验的回归用例。

覆盖：显式生图、隐式画面描述、上下文引用、改图、纯文字分析、服务不可用、授权不足和异步交付。
"""
import asyncio
import json
from unittest.mock import AsyncMock

import pytest

from app import db
from app.agent import image_review, image_routing
from app.agent.completion import contract_criteria, verify_contract
from app.agent.image_delivery import verify_image_delivery
from app.agent.image_routing import ImageIntent, decide_image_route
from app.agent.capability_resolver import TaskRoute
from app.chat import image_assets, image_skill
from app.chat.conversations import create_conversation
from app.chat.image_assets import classify_image_request, declines_image_generation, image_text_signals
from app.chat.image_followup import is_image_repeat, previous_image_operation, resolve_image_followup
from app.chat.image_skill import prepare_image_skill, run_image_skill
from app.domain import AgentMessage, ModelResponse, ToolEvent
from app.domain.agent import TaskContract
from app.models.base import ModelProviderError
from test_agent_runtime import ScriptedModel, runtime_for
from test_chat_image_edit import source  # noqa: F401

# 用户报告的原始失败描述：没有生图动词，也含有未被任何词表收录的对象。
ORIGINAL = (
    "冷灰无缝背景上的3D奇幻道具静物：左侧微开的橡木宝箱，清晰木纹、铁包角与成排金属铆钉；"
    "右侧一盏发光的旧黄铜提灯，玻璃罩内暖黄光；前景散落宝石、铜币、丝带结和玻璃珠。"
    "柔光从左前方打下，突出木纹与铆钉高光，阴影柔软，博物馆陈列风格，写实PBR，浅景深。"
)


# ---------- 意图识别：显式指令 ----------

# 回归：指令之后追加任何画面描述都不应让整句退回文字回答（旧实现以画面词白名单判断）。
@pytest.mark.parametrize("prompt", [
    "帮我生成一张赛博朋克风格的城市夜景海报，霓虹灯，雨天，标题写“夜航”",
    "生成一张图片，主体是一只橘猫坐在窗台上，傍晚暖光，电影感构图，高清细节",
    "生成一张图：一只穿宇航服的柴犬站在月球上，写实风格，4K，细节丰富，光线柔和",
    "画一只在雨中撑伞的小猫，扁平插画风格，暖色调，竖版，不要文字",
    "请生成一张产品海报：保温杯，白底，简洁高级，文案“暖一整天”",
    "请按照下面的描述生成图片：\n" + ORIGINAL,
    "按照下面的描述生成一张图片：" + ORIGINAL,
    "生成一张图片：\n" + ORIGINAL,
    "Generate an image: a brass lantern beside an oak chest, soft light, shallow depth of field, PBR",
])
def test_explicit_request_with_any_visual_description_is_direct(prompt):
    assert classify_image_request(prompt, image_model_selected=True) == "direct"


# 普通聊天不会为没有生图指令的描述付费；这类输入只在显式技能或语义授权流程里处理。
@pytest.mark.parametrize("prompt", [ORIGINAL, "夕阳下的海边灯塔，电影感，高清壁纸"])
def test_rule_gate_does_not_pay_for_a_bare_description(prompt):
    assert classify_image_request(prompt) == "text"
    assert image_text_signals(prompt) == (False, False)


# 描述之后若是提问、另一项任务或安排执行顺序，仍然只是文字请求。
@pytest.mark.parametrize("prompt", [
    "帮我生成一张赛博朋克风格的城市夜景海报，霓虹灯，你觉得蓝色好看还是红色好看？",
    "帮我生成一张猫咪海报，霓虹灯，再用 Python 代码分析配色。",
    "帮我生成一张猫咪海报，霓虹灯，正式出图之前先给我看一版构图草案。",
    "帮我生成一张猫咪海报，霓虹灯，写三句宣传文案。",
])
def test_non_visual_trailing_clause_is_not_a_description(prompt):
    assert classify_image_request(prompt) == "text"


# 画面描述里恰好出现“先进”“分析”这类词，不应整体否决生成（技能内）。
@pytest.mark.parametrize("text", [
    "先进的机器人实验室，玻璃幕墙，冷色灯光",
    "一只猫趴在桌上看报表，暖光，水彩风格",
])
def test_selected_skill_keeps_descriptions_that_contain_ambiguous_words(text):
    request, notice = prepare_image_skill(1, text, [])
    assert notice == "" and request["mode"] == "generate"


# ---------- 技能内：隐式画面描述与拦截 ----------

@pytest.mark.parametrize("text", [
    ORIGINAL,
    "一只橘猫坐在窗台上，傍晚的暖光，水彩风格，竖版构图",
    "夕阳下的海边灯塔，电影感，高清壁纸",
    "帮我生成一张赛博朋克风格的城市夜景海报，霓虹灯，雨天",
])
def test_selected_skill_generates_from_a_description_without_keywords(text):
    request, notice = prepare_image_skill(1, text, [])
    assert notice == "" and request["mode"] == "generate" and request["source"] is None
    assert text in request["prompt"]


@pytest.mark.parametrize("text", [
    "怎么画图？",
    "你会生成图片吗",
    "分析一下这张海报的构图",
    "写三句海报文案",
    "帮我优化这段生图提示词：" + ORIGINAL,
    "取消刚才的生成任务",
    "「一只橘猫」",
])
def test_selected_skill_refuses_questions_text_work_prompt_work_and_cancellation(text):
    assert declines_image_generation(text)
    request, notice = prepare_image_skill(1, text, [])
    assert request is None and notice


@pytest.mark.parametrize("text", [
    "先不要生成图片",
    "不要生成，先帮我优化提示词。" + ORIGINAL,
    "先给我提示词，等我确认再画。" + ORIGINAL,
    "一只橘猫，先给我看草案，通过了再动手",
    "一只橘猫，如果要收费就不要做",
])
def test_selected_skill_never_pays_when_the_user_defers(text):
    deferred, _ = image_text_signals(text)
    assert deferred
    request, notice = prepare_image_skill(1, text, [])
    assert request is None and "先不执行" in notice


@pytest.mark.parametrize("text", [
    "换个风格，等我确认再画",
    "保持构图不变，先不要生成",
    "换个风格，如果要收费就不要做",
])
def test_history_edit_cannot_override_deferral(text, source):
    conversation, attachment, _, _ = source
    request, notice = prepare_image_skill(conversation, text, [
        {"kind": "image", "id": attachment, "vision_status": "consented"},
    ])
    assert request is None and "先不执行" in notice


# ---------- 决策层：意图、能力、授权、执行互相独立 ----------

@pytest.mark.parametrize("intent, service, expected", [
    (ImageIntent("generate", "skill"), True, "execute"),
    (ImageIntent("generate", "rule"), True, "execute"),
    (ImageIntent("generate", "semantic"), True, "require_authorization"),
    (ImageIntent("regenerate", "semantic"), True, "require_authorization"),
    (ImageIntent("generate", "skill"), False, "unavailable"),
    (ImageIntent("generate", "semantic"), False, "unavailable"),
    (ImageIntent("generate", "skill", deferred=True), True, "deferred"),
    (ImageIntent("generate", "skill", text_only=True), True, "text"),
    (ImageIntent("generate", "semantic", text_only=True), True, "text"),
    (ImageIntent(None, "semantic"), True, "text"),
    (ImageIntent("edit", "skill", reference_resolved=False), True, "clarify"),
])
def test_route_decision_separates_intent_capability_and_authorization(intent, service, expected):
    assert decide_image_route(intent, service_available=service).action == expected


def test_only_a_user_issued_command_or_selected_skill_authorizes_paid_generation():
    assert decide_image_route(ImageIntent("generate", "semantic")).code == "image_authorization_required"
    assert decide_image_route(ImageIntent("generate", "rule")).code == ""


# ---------- 改图、参考图与授权 ----------

def test_selected_skill_text_analysis_of_an_attached_image_is_not_generation(source):  # noqa: F811
    conversation, attachment, _, _ = source
    inputs = [{"kind": "image", "id": attachment, "vision_status": "consented"}]
    request, notice = prepare_image_skill(conversation, "描述这张图里有什么", inputs)
    assert request is None and notice


def test_selected_skill_edit_and_reference_generation_stay_distinct(source):  # noqa: F811
    conversation, attachment, _, _ = source
    inputs = [{"kind": "image", "id": attachment, "vision_status": "consented"}]
    edit, _ = prepare_image_skill(conversation, "把提灯改成蓝色", inputs)
    reference, _ = prepare_image_skill(conversation, "参考这张图，一只橘猫坐在窗台上，傍晚暖光", inputs)
    assert (edit["mode"], reference["mode"]) == ("edit", "generate")
    assert edit["source"]["id"] == reference["source"]["id"] == attachment


def test_selected_skill_edit_needs_an_authorized_source(source):  # noqa: F811
    conversation, attachment, _, _ = source
    request, notice = prepare_image_skill(conversation, "把背景换成蓝色", [{"kind": "image", "id": attachment, "vision_status": "declined"}])
    assert request is None and "未授权" in notice
    request, notice = prepare_image_skill(conversation, "把背景换成蓝色", [])
    assert request is None and "原图" in notice


@pytest.mark.parametrize("text, expected", [
    ("换个风格", "edit"),
    ("保持构图不变，换成水彩风格", "edit"),
    ("请保留宝箱，其余换成夜景", "edit"),
    ("生成一个类似版本", "variation"),
    ("来一张类似的", "variation"),
    ("再来一个类似版本", "variation"),
    ("一只橘猫坐在窗台上", None),
    ("类似梵高星空的海报", None),
])
def test_previous_image_operations_are_recognised_from_the_whole_message_start(text, expected):
    assert previous_image_operation(text) == expected


def test_style_change_without_a_previous_image_asks_for_the_source_instead_of_drawing_it(source):  # noqa: F811
    conversation, _, _, _ = source
    request, notice = prepare_image_skill(conversation, "换个风格", [])
    assert request is None and "原图" in notice


# ---------- 上下文引用：续图 ----------

@pytest.fixture
def skill_history(tmp_path):
    path = tmp_path / "skill-followup.db"
    db.init_db(path)
    cid = create_conversation("生图技能续图", path)["id"]
    with db.connect(path) as conn:
        uid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'user',?)",
                           (cid, "一只橘猫坐在窗台上，傍晚暖光")).lastrowid
        aid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','')", (cid,)).lastrowid
        conn.execute("INSERT INTO chat_image_operations(id,conversation_id,status) VALUES ('image',?,'done')", (cid,))
        conn.execute("INSERT INTO chat_image_assets(id,operation_id,conversation_id,message_id,provider_item_id,stored_path,metadata_json) "
                     "VALUES ('asset','image',?,?,'mock','mock.png','{}')", (cid, aid))
        conn.execute("INSERT INTO agent_execution_runs(run_id,conversation_id,user_message_id,assistant_message_id,user_content,status,route_kind) "
                     "VALUES ('skill-run',?,?,?,?,'completed','image_skill')", (cid, uid, aid, "一只橘猫坐在窗台上，傍晚暖光"))
    return path, cid


@pytest.mark.parametrize("text", ["再来一张", "再生成一次", "按刚才的描述生成", "用上一个提示词生成一张", "按照上面的描述再生成一次图片"])
def test_repeat_in_selected_skill_reuses_the_previous_skill_description(skill_history, text):
    path, cid = skill_history
    assert is_image_repeat(text)
    resolved = resolve_image_followup(text, cid, path, image_skill=True)
    assert "一只橘猫坐在窗台上" in resolved
    request, notice = prepare_image_skill(cid, resolved, [])
    assert notice == "" and request["mode"] == "generate" and "一只橘猫坐在窗台上" in request["prompt"]
    # 普通聊天里没有技能授权，同一段历史不能让“再来一张”付费出图。
    assert resolve_image_followup(text, cid, path) == text


@pytest.mark.parametrize("text", ["再来一张猫", "按刚才的描述生成，但改成夜景", "为什么按刚才的描述生成"])
def test_a_repeat_phrase_with_new_content_is_not_a_repeat(skill_history, text):
    path, cid = skill_history
    assert not is_image_repeat(text)
    assert resolve_image_followup(text, cid, path, image_skill=True) == text


@pytest.fixture
def described_history(tmp_path):
    path = tmp_path / "described.db"
    db.init_db(path)
    cid = create_conversation("文字确认", path)["id"]
    with db.connect(path) as conn:
        conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'user',?)", (cid, ORIGINAL))
        conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','要按这段要求生成图片吗？')", (cid,))
    return path, cid


@pytest.mark.parametrize("text", ["就按上面这段生成图片。", "按上面这段生成", "请按照刚才的描述生成一张图片"])
def test_description_reference_in_selected_skill_reuses_the_previous_text(described_history, text):
    path, cid = described_history
    assert is_image_repeat(text)
    resolved = resolve_image_followup(text, cid, path, image_skill=True)
    request, notice = prepare_image_skill(cid, resolved, [])
    assert notice == "" and request["mode"] == "generate" and ORIGINAL in request["prompt"]
    # 未选择技能时，文字确认不能授权付费出图。
    assert resolve_image_followup(text, cid, path) == text


def test_plain_repeat_does_not_reuse_text_without_a_previous_image(described_history):
    path, cid = described_history
    assert resolve_image_followup("再来一张", cid, path, image_skill=True) == "再来一张"


def test_repeat_without_a_reusable_request_is_not_taken_as_a_description(tmp_path):
    path = tmp_path / "empty.db"
    db.init_db(path)
    cid = create_conversation("空对话", path)["id"]
    # 没有可沿用的要求时原样返回，由调用方明确提示，而不是把“再生成一张”当作画面描述提交。
    assert resolve_image_followup("再生成一张", cid, path, image_skill=True) == "再生成一张"


def test_description_kept_by_an_authorization_reply_is_reused_once_the_skill_is_selected(tmp_path):
    path = tmp_path / "pending.db"
    db.init_db(path)
    cid = create_conversation("待授权", path)["id"]
    with db.connect(path) as conn:
        uid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'user',?)", (cid, ORIGINAL)).lastrowid
        aid = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','需要授权')", (cid,)).lastrowid
        conn.execute("INSERT INTO agent_execution_runs(run_id,conversation_id,user_message_id,assistant_message_id,user_content,status,route_kind,stop_reason) "
                     "VALUES ('pending',?,?,?,?,'failed','chat','image_authorization_required')", (cid, uid, aid, ORIGINAL))
    resolved = resolve_image_followup("按刚才的描述生成", cid, path, image_skill=True)
    assert ORIGINAL in resolved
    request, notice = prepare_image_skill(cid, resolved, [])
    assert notice == "" and ORIGINAL in request["prompt"]
    # 未选择技能时不会因为这段历史而授权。
    assert resolve_image_followup("按刚才的描述生成", cid, path) == "按刚才的描述生成"


# ---------- 交付核验：只认服务端回执 ----------

@pytest.fixture
def assets(tmp_path, monkeypatch):
    path = tmp_path / "delivery.db"
    db.init_db(path)
    monkeypatch.setattr(db, "DB_PATH", path)
    first = create_conversation("交付")["id"]
    other = create_conversation("其他")["id"]
    with db.connect() as conn:
        message = conn.execute("INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','')", (first,)).lastrowid
        for operation, conversation in (("op-a", first), ("op-b", first), ("op-c", other)):
            conn.execute("INSERT INTO chat_image_operations(id,conversation_id,status) VALUES (?,?,'done')", (operation, conversation))
        for asset, operation, conversation, bound in (("a", "op-a", first, message), ("b", "op-b", first, None), ("c", "op-c", other, None)):
            conn.execute("INSERT INTO chat_image_assets(id,operation_id,conversation_id,message_id,provider_item_id,stored_path,metadata_json) "
                         "VALUES (?,?,?,?,?,'x.png','{}')", (asset, operation, conversation, bound, asset))
    monkeypatch.setattr(image_assets, "asset_file", lambda asset_id, db_path=None: (None, "x.png", "image/png"))
    return first, other, message


@pytest.mark.parametrize("ids, kwargs, code", [
    (["a"], {}, ""),
    ([], {}, "image_missing"),
    (["missing"], {}, "image_asset_missing"),
    (["c"], {}, "image_asset_foreign"),
    (["a"], {"quantity": 2}, "image_quantity_short"),
    (["b"], {"message_id": "bound"}, "image_unbound"),
    (["a"], {"message_id": "bound"}, ""),
])
def test_delivery_is_verified_from_receipts(assets, ids, kwargs, code):
    conversation, _, message = assets
    if kwargs.get("message_id") == "bound":
        kwargs = {**kwargs, "message_id": message}
    result, failure = verify_image_delivery(conversation, ids, **kwargs)
    assert failure == code
    assert result.status == ("satisfied" if not code else "unsatisfied")
    assert bool(result.reason) == bool(code)


def test_unreadable_asset_file_is_not_a_delivery(assets, monkeypatch):
    conversation, _, _ = assets

    def missing(asset_id, db_path=None):
        raise ValueError("生成图片原文件不可用")

    monkeypatch.setattr(image_assets, "asset_file", missing)
    result, code = verify_image_delivery(conversation, ["a"])
    assert code == "image_file_unavailable" and result.status == "unsatisfied"
    assert not result.references


@pytest.mark.parametrize("invalid,code", [
    ("c", "image_asset_foreign"), ("missing", "image_asset_missing"), ("b", "image_unbound"),
])
def test_invalid_image_references_are_not_exposed(assets, invalid, code):
    conversation, _, message = assets
    result, failure = verify_image_delivery(conversation, [invalid, "a"], message_id=message)
    assert failure == code and result.status == "unsatisfied"
    assert result.references == ("a",)


# ---------- 任务契约：图片是必需交付物 ----------

ROUTE = TaskRoute(kind="conversation", needs_plan=False, allowed_tools=())


def _contract(image):
    criteria = contract_criteria(ROUTE, None, {}, request="生成一张图", offline=False, draft=False, presentation=False, image=image)
    return TaskContract(objective="生成一张图", criteria=criteria)


def test_prompt_only_task_has_no_image_criterion_but_an_image_task_does():
    assert not _contract(0).criteria
    [criterion] = _contract(1).criteria
    assert criterion.kind == "image" and criterion.quantity == 1


def test_prose_cannot_satisfy_an_image_contract(assets):
    conversation, _, _ = assets
    contract = _contract(1)
    text_only = [AgentMessage(role="assistant", content="提示词：" + ORIGINAL)]
    [result] = verify_contract(contract, [], text_only, set(), {}, conversation_id=conversation)
    assert result.status == "unsatisfied" and result.method == "image_receipt"


def test_contract_distinguishes_pending_delivered_and_short_images(assets):
    conversation, _, _ = assets
    contract = _contract(1)
    running = [ToolEvent(round=1, tool_call_id="t", tool_name="image_generation", status="running", message="提交")]
    delivered = [ToolEvent(round=1, tool_call_id="t", tool_name="image_generation", status="done", message="完成", data={"asset_ids": ["a"]})]
    [pending] = verify_contract(contract, running, [], set(), {}, conversation_id=conversation)
    [done] = verify_contract(contract, delivered, [], set(), {}, conversation_id=conversation)
    [short] = verify_contract(_contract(2), delivered, [], set(), {}, conversation_id=conversation)
    assert (pending.status, done.status, short.status) == ("pending", "satisfied", "unsatisfied")
    assert "已提交" not in pending.reason
    assert short.references == ("a",) and "1 张" in short.reason and "2 张" in short.reason


@pytest.mark.parametrize("status,detail", [
    ("failed", "失败"), ("cancelled", "取消"), ("waiting_approval", "授权"), ("blocked", "阻止"),
])
def test_terminal_image_event_supersedes_progress(assets, status, detail):
    conversation, _, _ = assets
    events = [ToolEvent(round=1, tool_call_id="img", tool_name="image_generation", status=stage, message="")
              for stage in ("running", status)]
    [result] = verify_contract(_contract(1), events, [], set(), {}, conversation_id=conversation)
    assert result.status == "unsatisfied" and not result.references
    assert detail in result.reason and "已提交" not in result.reason


def test_image_receipts_count_distinct_assets_and_preserve_independent_progress(assets):
    conversation, _, _ = assets
    first = ToolEvent(round=1, tool_call_id="first", tool_name="image_generation", status="done",
                      message="", data={"asset_ids": ["a", "a"]})
    second = ToolEvent(round=1, tool_call_id="second", tool_name="image_generation", status="running", message="")
    events = [first, second]
    [pending] = verify_contract(_contract(2), events, [], set(), {}, conversation_id=conversation)
    assert pending.status == "pending" and pending.references == ("a",)
    events.append(second.model_copy(update={"status": "failed"}))
    [short] = verify_contract(_contract(2), events, [], set(), {}, conversation_id=conversation)
    assert short.status == "unsatisfied" and short.references == ("a",) and "缺 1 张" in short.reason


# ---------- 异步交付与失败补救（只依据回执，不重复提交） ----------

def _task(status, assets=()):
    return {"id": "task", "status": status, "assets": list(assets), "error": None}


@pytest.fixture
def delivery(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "run.db")
    db.init_db(db.DB_PATH)
    monkeypatch.setattr(image_skill.asyncio, "sleep", AsyncMock())
    review = AsyncMock(return_value={"status": "pass", "checks": []})
    monkeypatch.setattr(image_review, "review_image_assets", review)
    events = []

    async def emit(event: ToolEvent, progress: str) -> None:
        events.append((event.tool_name, event.status, progress))

    request = {"mode": "generate", "source": None, "prompt": "生成一张新图", "requirements": "一只橘猫"}
    return request, review, events, emit


def _states(monkeypatch, states):
    queue = list(states)
    monkeypatch.setattr(image_skill, "history_item", lambda _id: queue.pop(0) if len(queue) > 1 else queue[0])


def _verified(monkeypatch, code=""):
    from app.domain.agent import VerificationResult

    result = VerificationResult(criterion_id="image", status="unsatisfied" if code else "satisfied", method="image_receipt",
                                reason="回执不成立" if code else "")
    monkeypatch.setattr(image_skill, "verify_image_delivery", lambda *args, **kwargs: (result, code))


@pytest.mark.parametrize("mode", ["generate", "edit"])
def test_async_task_is_submitted_once_and_delivered_with_a_verified_receipt(delivery, monkeypatch, mode):
    request, review, events, emit = delivery
    submit = AsyncMock()
    monkeypatch.setattr(image_skill, "submit", submit)
    _verified(monkeypatch)
    _states(monkeypatch, [_task("running"), _task("running"), _task("done", [{"id": "asset-1"}])])
    request["mode"] = mode
    result = asyncio.run(run_image_skill("run-1", 1, request, emit))
    submit.assert_awaited_once()
    review.assert_not_awaited()
    assert result.content == ("图片已生成。" if mode == "generate" else "图片已修改。")
    assert all(name != "image_review" for name, _, _ in events)
    assert result.status == "done" and result.assets == [{"id": "asset-1"}]
    assert {"type": "image", "asset_id": "asset-1"} in result.output_blocks
    generated = next(event for event in result.events if event.tool_name == "image_generation")
    assert generated.status == "done" and generated.data["asset_ids"] == ["asset-1"]
    assert generated.data["verification"][0]["status"] == "satisfied"


def test_done_task_whose_receipt_does_not_hold_is_not_delivered(delivery, monkeypatch):
    request, review, events, emit = delivery
    submit = AsyncMock()
    monkeypatch.setattr(image_skill, "submit", submit)
    _verified(monkeypatch, "image_file_unavailable")
    _states(monkeypatch, [_task("done", [{"id": "asset-1"}])])
    result = asyncio.run(run_image_skill("run-4", 1, request, emit))
    submit.assert_awaited_once()
    review.assert_not_awaited()
    assert result.status == "failed" and result.error.code == "image_file_unavailable"
    assert not any(block.get("type") == "image" for block in result.output_blocks)
    failed = next(event for event in result.events if event.tool_name == "image_generation")
    assert failed.status == "failed" and failed.data["verification"][0]["status"] == "unsatisfied"


@pytest.mark.parametrize("status", ["uncertain", "failed", "unknown"])
def test_unconfirmed_async_task_fails_without_resubmitting_or_claiming_an_image(delivery, monkeypatch, status):
    request, review, _, emit = delivery
    submit = AsyncMock()
    monkeypatch.setattr(image_skill, "submit", submit)
    _states(monkeypatch, [_task("running"), None if status == "unknown" else _task(status)])
    result = asyncio.run(run_image_skill("run-2", 1, request, emit))
    submit.assert_awaited_once()
    review.assert_not_awaited()
    assert result.status == "failed" and not result.assets
    assert result.error.code == f"image_task_{status}"


@pytest.mark.parametrize("error", [ValueError("未配置可用的生图模型"), ModelProviderError("image_generation_unsupported", "当前连接暂不支持生成图片")])
def test_unavailable_image_service_is_reported_as_failure_not_as_text(delivery, monkeypatch, error):
    request, review, events, emit = delivery
    monkeypatch.setattr(image_skill, "submit", AsyncMock(side_effect=error))
    result = asyncio.run(run_image_skill("run-3", 1, request, emit))
    assert result.status == "failed" and not result.assets
    assert result.error.code == "image_submit_failed" and str(error) in result.content
    review.assert_not_awaited()
    assert events[-1][1:] == ("failed", "generation_failed")


# ---------- AgentRuntime：语义识别、授权与失败关闭 ----------

def _classifier(**fields):
    return ModelResponse(content=json.dumps({"kind": "conversation", "sources": [], "needs_planning": False, **fields}))


@pytest.fixture
def service(monkeypatch):
    monkeypatch.setattr(image_routing, "image_service_available", lambda: True)


@pytest.mark.parametrize("operation", ["generate", "regenerate"])
def test_semantic_image_request_without_authorization_keeps_the_contract_unsatisfied(service, operation):
    model = ScriptedModel([_classifier(image_request=operation, goal="生成奇幻道具静物图")])
    result = asyncio.run(runtime_for(model).run(ORIGINAL))
    assert result.status == "failed" and result.error.code == "image_authorization_required"
    assert result.stop_reason == "image_authorization_required" and not result.assets
    assert "生图与改图" in result.content and "按刚才的描述生成" in result.content
    [check] = [event for event in result.events if event.tool_name == "completion_validator"]
    assert check.data["verification"][0]["criterion_id"] == "image" and check.data["verification"][0]["status"] == "unsatisfied"
    assert len(model.requests) == 1  # 没有让文字模型编造“无法生图”，也没有额外的付费调用


def test_semantic_images_keep_independent_draft_without_paid_submission(service, monkeypatch):
    submit = AsyncMock()
    monkeypatch.setattr(image_skill, 'submit', submit)
    model = ScriptedModel([
        _classifier(image_request='generate', image_count=2, expects_draft=True),
        ModelResponse(content='展览介绍：奇幻道具背后的故事。'),
        ModelResponse(content='{"complete":true}'),
    ])
    result = asyncio.run(runtime_for(model).run('给这件展品一段介绍和两幅插画。'))
    submit.assert_not_awaited()
    assert result.stop_reason == 'partial_result' and not result.assets
    assert '奇幻道具背后的故事' in result.content and '2 张' in result.content and '生图与改图' in result.content


def test_context_only_description_after_image_talk_is_understood_with_history(service):
    model = ScriptedModel([_classifier(image_request="generate")])
    history = [AgentMessage(role="user", content="我想做一张奇幻道具的博物馆风格海报"), AgentMessage(role="assistant", content="好的，请描述画面。")]
    result = asyncio.run(runtime_for(model).run(ORIGINAL, history=history))
    assert result.error.code == "image_authorization_required"
    assert "奇幻道具的博物馆风格海报" in model.requests[0].messages[0].content


def test_unconfigured_image_service_is_reported_before_asking_for_authorization(monkeypatch):
    monkeypatch.setattr(image_routing, "image_service_available", lambda: False)
    model = ScriptedModel([_classifier(image_request="generate")])
    result = asyncio.run(runtime_for(model).run(ORIGINAL))
    assert result.error.code == "image_service_unavailable" and "生图模型" in result.content


@pytest.mark.parametrize("prompt", [
    "帮我优化这段生图提示词：" + ORIGINAL,
    "先不要生成图片，" + ORIGINAL,
])
def test_classifier_conflicting_with_text_or_deferral_does_not_block_a_text_answer(service, prompt):
    model = ScriptedModel([_classifier(image_request="generate"), ModelResponse(content="这是优化后的提示词。")])
    result = asyncio.run(runtime_for(model).run(prompt))
    assert result.status == "done" and result.content == "这是优化后的提示词。"


@pytest.mark.parametrize("classifier", [
    _classifier(image_request="none"),
    _classifier(),
    ModelResponse(content="不是 JSON"),
    ModelResponse(content='{"kind":"conversation","image_request":"draw"}'),
])
def test_text_requests_with_legacy_or_invalid_classification_still_get_a_text_answer(service, classifier):
    model = ScriptedModel([classifier, ModelResponse(content="可以这样描述。")])
    result = asyncio.run(runtime_for(model).run("海报提示词应该怎么写好看一点"))
    assert result.status == "done" and result.content == "可以这样描述。"


def test_text_request_stops_on_classifier_provider_error(service):
    error = ModelProviderError("model_error", "分类失败")
    model = ScriptedModel([error, ModelResponse(content="不应调用")])
    with pytest.raises(ModelProviderError) as failure:
        asyncio.run(runtime_for(model).run("海报提示词应该怎么写好看一点"))
    assert failure.value is error
    assert len(model.requests) == 1


def test_selected_skill_end_to_end_delivers_a_verified_image_and_repeats_the_description(tmp_path, monkeypatch):
    import base64
    from io import BytesIO

    from PIL import Image

    from api_client import create_authenticated_client
    from app.chat import studio_generate
    from app.domain.agent import ModelImageOutput
    from app.main import app
    from app.models.openai_images import OpenAIImagesProvider

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "e2e.db")
    db.init_db(db.DB_PATH)
    conversation = create_conversation("生图技能")["id"]
    image = BytesIO()
    Image.new("RGB", (2, 2), "blue").save(image, format="PNG")
    output = ModelImageOutput(item_id="image", base64_data=base64.b64encode(image.getvalue()).decode())
    generate = AsyncMock(return_value=ModelResponse(images=[output]))
    monkeypatch.setattr(OpenAIImagesProvider, "generate", generate)
    connection = {"api_key": "fixture", "model_name": "gpt-image-1", "model_protocol": "images",
                  "model_base_url": "https://model.invalid/v1"}
    monkeypatch.setattr(studio_generate, "bind_image_selection", lambda *args, **kwargs: connection)
    monkeypatch.setattr(image_review, "_review_connection", lambda _: connection)
    vision = AsyncMock(return_value=ModelResponse(content="invalid"))
    monkeypatch.setattr(image_review, "request_image_skill_model", vision)

    def post(client, run_id, text):
        return client.post("/ag-ui", json={
            "threadId": str(conversation), "runId": run_id, "state": {}, "tools": [], "context": [],
            "messages": [{"id": "input", "role": "user", "content": text}], "forwardedProps": {"skillId": "imagegen"},
        })

    with create_authenticated_client(app) as client:
        first = post(client, "verbless-1", ORIGINAL)
        assert first.status_code == 200 and "成品已就绪" in first.text and "请明确要生成的新图" not in first.text
        second = post(client, "verbless-2", "再来一张")
        assert second.status_code == 200 and "成品已就绪" in second.text
        # 同一次运行的重放不会再次提交付费任务。
        assert post(client, "verbless-1", ORIGINAL).status_code == 200
        assert generate.await_count == 2
        prompts = [call.args[0].messages[0].content for call in generate.await_args_list]
        assert all("冷灰无缝背景" in prompt for prompt in prompts)
        with db.connect() as conn:
            assistants = conn.execute("SELECT id FROM chat_messages WHERE role='assistant' ORDER BY id").fetchall()
            asset_rows = conn.execute("SELECT id,message_id FROM chat_image_assets ORDER BY rowid").fetchall()
        assert len(assistants) == len(asset_rows) == 2
        for assistant, asset in zip(assistants, asset_rows):
            result, code = verify_image_delivery(conversation, [asset["id"]], message_id=assistant["id"])
            assert code == "" and result.status == "satisfied"
        vision.assert_not_awaited()
        checked = post(client, "check-last", "检查上一张图有没有错别字")
        assert checked.status_code == 200 and "视觉检查未能完成" in checked.text
        assert "图片已生成" not in checked.text
    vision.assert_awaited_once()
    assert generate.await_count == 2


@pytest.mark.parametrize("prompt", ["画一张夏日海报", "画一张海报，标题为「检查画面文字」", "生成一张海报，不用检查"])
def test_review_is_opt_in(prompt):
    request, notice = prepare_image_skill(1, prompt, [])
    assert not notice and not request["review_requested"]
    assert prompt in request["prompt"]


def test_requested_review_keeps_edit_source_and_respects_deferral(monkeypatch):
    source = {"kind": "generated", "id": "last"}
    monkeypatch.setattr(image_skill, "chat_edit_source", lambda *_: (source, ""))
    request, notice = prepare_image_skill(1, "把背景换成蓝色并检查主体", [])
    assert not notice and request["mode"] == "edit" and request["review_requested"]
    assert request["source"] == source and "检查" not in request["prompt"]
    request, notice = prepare_image_skill(1, "画一张海报，检查文字，先不要生成", [])
    assert request is None and notice


def test_repeat_does_not_repeat_review():
    original = "画一张夏日海报，生成后检查文字"
    request, notice = prepare_image_skill(1, original, [])
    assert not notice and request["review_requested"] and "检查" not in request["prompt"]
    repeated = image_assets.IMAGE_REPEAT_PREFIX + original + image_assets.IMAGE_REPEAT_SUFFIX
    request, notice = prepare_image_skill(1, repeated, [])
    assert not notice and not request["review_requested"] and "检查" not in request["prompt"]


def test_review_only_never_submits_a_generation(delivery, monkeypatch):
    _, review, events, emit = delivery
    submit = AsyncMock()
    monkeypatch.setattr(image_skill, "submit", submit)
    monkeypatch.setattr(image_skill, "chat_edit_source", lambda *_: ({"kind": "generated", "id": "latest"}, ""))
    text = "请检查上一张图有没有错别字"
    request, notice = prepare_image_skill(1, text, [])
    assert not notice and request["mode"] == "review"
    result = asyncio.run(run_image_skill("review-only", 1, request, emit))
    submit.assert_not_awaited()
    review.assert_awaited_once_with(1, [{"id": "latest"}], requirements=text, source=None)
    assert "图片检查已完成" in result.content and not result.assets
    assert all(name == "image_review" for name, _, _ in events)
    monkeypatch.setattr(image_skill, "chat_edit_source", lambda *_: (None, ""))
    request, notice = prepare_image_skill(1, text, [])
    assert request is None and notice


def test_mid_prompt_review_clause_keeps_trailing_style_and_aspect():
    request, notice = prepare_image_skill(1, "请生成海报，顺便检查一下构图，要求 3:4 赛博朋克风格", [])
    assert not notice and request and request["mode"] == "generate"
    assert "3:4" in request["prompt"]
    assert "赛博朋克风格" in request["prompt"]
    assert "检查" not in request["prompt"]

    repeated = (
        image_assets.IMAGE_REPEAT_PREFIX
        + "画一张海报，顺便核对文字，竖版 9:16 电影感"
        + image_assets.IMAGE_REPEAT_SUFFIX
    )
    repeat_req, repeat_notice = prepare_image_skill(1, repeated, [])
    assert not repeat_notice and repeat_req and repeat_req["mode"] == "generate"
    assert "9:16" in repeat_req["prompt"]
    assert "电影感" in repeat_req["prompt"]
    assert "核对" not in repeat_req["prompt"]
