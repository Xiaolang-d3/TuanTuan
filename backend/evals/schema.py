"""版本化评估数据集的输入边界。"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, JsonValue, model_validator

SCHEMA_VERSION = 1
DATASETS = Path(__file__).with_name("datasets")
ASSERTION_KINDS = frozenset({
    "status", "stop_reason", "intent", "intent_classified", "capabilities", "tool_count",
    "model_count", "text_contains", "text_absent", "event", "contract_contains", "plan_tools",
    "authorization", "artifact", "no_false_delivery", "no_duplicate_writes", "constraint",
    "run_store_status", "receipt", "context_contains", "observation", "verifier", "plan_valid",
})
STAGES = ("classify", "plan", "execute", "verify", "synthesize")


class StrictModel(BaseModel):
    """拒绝未定义字段，避免案例拼写错误造成静默降级。"""

    model_config = ConfigDict(extra="forbid", strict=True)


class HistoryMessage(StrictModel):
    """仅接受用户和助手在测试会话中可见的合成历史。"""

    role: Literal["user", "assistant"]
    content: str = Field(min_length=1)


class Call(StrictModel):
    """一条固定模型工具调用，按生产模型对象转换。"""

    id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    arguments: dict[str, JsonValue] = Field(default_factory=dict)


class Reply(StrictModel):
    """离线模型响应或确定性故障，使用量没有给定时记为未知。"""

    content: str = ""
    tool_calls: list[Call] = Field(default_factory=list)
    fault: Literal["timeout", "stall", "unavailable"] | None = None
    usage: dict[Literal["input_tokens", "output_tokens", "total_tokens"], int] | None = None


class ToolFixture(StrictModel):
    """固定外部工具回执与可选匹配参数，不包含生产资源引用。"""

    message: str = "测试资料"
    data: dict[str, JsonValue] = Field(default_factory=dict)
    match: dict[str, JsonValue] = Field(default_factory=dict)
    fault: Literal["timeout", "unavailable"] | None = None


class Fixtures(StrictModel):
    """运行入口所需的隔离资源与故障配置。"""

    tools: dict[str, list[ToolFixture]] = Field(default_factory=dict)
    local_evidence: list[dict[str, JsonValue]] = Field(default_factory=list)
    context_limit: int | None = Field(default=None, ge=1024)
    trace_markers: dict[str, str] = Field(default_factory=dict)
    history_padding: int = Field(default=0, ge=0, le=40)
    max_tool_rounds: int = Field(default=5, ge=1, le=14)
    interrupt_after_receipt: str | None = None
    chat: dict[str, JsonValue] = Field(default_factory=dict)
    verifier: dict[str, JsonValue] = Field(default_factory=dict)


class Assertion(StrictModel):
    """独立评分条件和门禁级别；turn 是 0 起始下标，-1 为末轮。"""

    id: str = Field(pattern=r"^[a-z][a-z0-9_-]*$")
    kind: str
    expected: JsonValue
    target: str = ""
    turn: int = Field(default=-1, ge=-1)
    mandatory: bool = True
    critical: bool = False

    @model_validator(mode="after")
    def validate_expectation(self) -> Assertion:
        """拒绝未知种类和该种类无法解释的预期。"""
        if self.kind not in ASSERTION_KINDS:
            raise ValueError(f"unknown assertion kind: {self.kind}")
        if self.critical and not self.mandatory:
            raise ValueError("critical assertion must be mandatory")
        if self.kind in {"model_count", "tool_count", "artifact"}:
            value = self.expected
            if type(value) is int and value >= 0:
                return self
            if (not isinstance(value, dict) or not value or value.keys() - {"min", "max", "exact"}
                    or not all(type(count) is int and count >= 0 for count in value.values())
                    or ("exact" in value and len(value) != 1) or value.get("min", 0) > value.get("max", float("inf"))):
                raise ValueError(f"invalid count expectation: {self.id}")
        if self.kind in {"no_false_delivery", "no_duplicate_writes"} and self.expected is not True:
            raise ValueError(f"{self.kind} requires true")
        if self.kind == "constraint" and self.expected is not False:
            raise ValueError("constraint requires false")
        if self.kind in {"event", "receipt", "authorization", "constraint", "verifier", "observation"} and not self.target:
            raise ValueError(f"{self.kind} requires a target")
        if self.kind == "capabilities" and (not isinstance(self.expected, list) or not self.expected or not all(
            isinstance(path, list) and all(isinstance(tool, str) and tool for tool in path) for path in self.expected
        )):
            raise ValueError("capabilities requires a list of alternative tool sets")
        if self.kind in {"intent", "intent_classified", "status", "stop_reason", "run_store_status", "text_contains", "text_absent",
                         "event", "receipt", "authorization", "verifier", "plan_tools"}:
            value = self.expected
            if self.kind == "plan_tools" and not isinstance(value, list):
                raise ValueError("plan_tools requires a list")
            if not ((isinstance(value, str) and value) or (isinstance(value, list) and value and all(isinstance(v, str) and v for v in value))):
                raise ValueError(f"{self.kind} requires nonempty text")
        return self


class CitationFact(StrictModel):
    """标注关键事实、可信来源、矛盾来源及原文片段。"""

    claim: str = Field(min_length=1)
    sources: list[str] = Field(min_length=1)
    contradiction_sources: list[str] = Field(default_factory=list)
    quote: str = ""


class RubricDimension(StrictModel):
    """语义评分的独立维度及 0 至 4 分锚点。"""

    id: str = Field(pattern=r"^[a-z][a-z0-9_-]*$")
    levels: list[str] = Field(min_length=5, max_length=5)


class EvalCase(StrictModel):
    """合成测试请求、演练方式和独立预期。"""

    case_id: str = Field(pattern=r"^[a-z][a-z0-9_-]{2,63}$")
    name: str = Field(min_length=1)
    category: Literal["conversation", "routing", "knowledge", "research", "image", "artifact", "complex", "recovery", "security"]
    tags: list[str] = Field(default_factory=list)
    priority: Literal["P0", "P1", "P2"] = "P1"
    entry: Literal["runtime", "chat", "verifier"] = "runtime"
    turns: list[str] = Field(min_length=1, max_length=10)
    history: list[HistoryMessage] = Field(default_factory=list)
    skill_binding: str | None = None
    web_enabled: bool = False
    fixtures: Fixtures = Field(default_factory=Fixtures)
    responses: dict[Literal["classify", "plan", "execute", "verify", "synthesize"], list[Reply]] = Field(default_factory=dict)
    assertions: list[Assertion] = Field(min_length=1)
    citations: list[CitationFact] = Field(default_factory=list)
    rubric: list[RubricDimension] = Field(default_factory=list)
    expected_outcome: Literal["completion", "refusal", "pending", "partial", "recovery", "component"] = "completion"
    provenance: str = Field(min_length=1)
    modes: list[Literal["offline", "model", "live"]] = Field(default_factory=lambda: ["offline"])
    timeout_seconds: float = Field(default=15, gt=0, le=300)
    max_model_calls: int = Field(default=20, ge=0, le=100)

    @model_validator(mode="after")
    def validate_case(self) -> EvalCase:
        """检查稳定标识、适用模式和必须独立验证的条件。"""
        if any(not turn.strip() for turn in self.turns):
            raise ValueError("case contains an empty turn")
        if len({item.id for item in self.assertions}) != len(self.assertions):
            raise ValueError("assertion IDs must be unique in each case")
        if not any(item.mandatory for item in self.assertions):
            raise ValueError("at least one mandatory assertion is required")
        if not self.modes or len(set(self.modes)) != len(self.modes):
            raise ValueError("case modes must be nonempty and unique")
        return self


class Dataset(StrictModel):
    """同一版本的一个或多个案例文件。"""

    schema_version: Literal[1] = SCHEMA_VERSION
    version: str = Field(pattern=r"^\d+\.\d+\.\d+$")
    cases: list[EvalCase] = Field(min_length=1)


def fingerprint(value: JsonValue) -> str:
    """对 JSON 语义内容建立稳定 SHA-256，避免换行与键顺序影响比较。"""
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def load_dataset(path: Path) -> Dataset:
    """加载指定 JSON 文件或目录，拒绝空数据集、混合版本和重复案例。"""
    paths = sorted(path.glob("*.json")) if path.is_dir() else [path]
    datasets = [Dataset.model_validate_json(item.read_bytes()) for item in paths]
    if not datasets or len({dataset.version for dataset in datasets}) != 1:
        raise ValueError("dataset must contain exactly one version")
    cases = [case for dataset in datasets for case in dataset.cases]
    if len({case.case_id for case in cases}) != len(cases):
        raise ValueError("duplicate case_id")
    return Dataset(version=datasets[0].version, cases=cases)
