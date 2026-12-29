"""Bound execution using observed work, independently of the model's plan."""
from __future__ import annotations

import hashlib
from dataclasses import dataclass
from time import monotonic

from ..domain import AgentMessage, AgentPlan, ExecutionBudgetState, ToolEvent, ToolResult
from ..tooling import WEB_EVIDENCE_TOOLS
from .citations import canonical_url
from .web_react import WEB_TOOL, EvidenceDecision


def _review_excerpts(message: AgentMessage) -> set[str]:
    # 摘录按内容去重，避免换调用 ID、来源编号或空白后重复计为进展。
    data = message.payload
    if data["status"] != "done":
        return set()
    inputs = set()
    if data["tool_name"] == WEB_TOOL:
        for source in [*data.get("sources", []), *data.get("evidence", [])]:
            if isinstance(source, dict) and str(source.get("url")).startswith(("http://", "https://")):
                text = source.get("excerpt") or source.get("snippet") or source.get("content") or ""
                inputs.add(" ".join(str(text)[:1200].split()))
        return inputs - {""}
    return {" ".join(card["excerpt"][:800].split()) for card in data.get("evidence", [])[:8]
            if card.get("citation_id") and card.get("excerpt")} - {""}


@dataclass(frozen=True)
class ExecutionLimits:
    max_tool_calls: int = 16
    max_web_search_calls: int = 6
    max_active_seconds: float = 120
    max_searches_without_progress: int = 2


class ExecutionBudget:
    def __init__(self, state: ExecutionBudgetState | None = None, limits: ExecutionLimits | None = None):
        self.state = state.model_copy(deep=True) if state else ExecutionBudgetState()
        self.limits = limits or ExecutionLimits()
        self._last_tick = monotonic()

    def tick(self) -> None:
        now = monotonic()
        self.state.active_seconds += max(0, now - self._last_tick)
        self._last_tick = now

    def stop_reason(self) -> str:
        self.tick()
        if self.state.finalization_reason:
            return self.state.finalization_reason
        if self.state.active_seconds >= self.limits.max_active_seconds:
            return "execution_time_budget"
        if self.state.tool_calls >= self.limits.max_tool_calls:
            return "tool_call_budget"
        if self.state.web_search_calls >= self.limits.max_web_search_calls:
            return "web_search_budget"
        if self.state.searches_without_progress >= self.limits.max_searches_without_progress:
            return "web_search_no_progress"
        return ""

    def record_call(self, name: str) -> None:
        self.state.tool_calls += 1
        if name == "search_public_web":
            self.state.web_search_calls += 1

    def record_result(self, name: str, result: ToolResult) -> None:
        # 搜索与读取网页都按摘录内容判断进展，重复读取同一正文同样计为无进展。
        if name not in WEB_EVIDENCE_TOOLS or result.status != "done":
            return
        # A changed excerpt on an existing URL can fill a real evidence gap.
        # Mere URL counts and successful HTTP responses do not prove progress.
        fresh = False
        for source in [*result.data.get("sources", []), *result.data.get("evidence", [])]:
            if not isinstance(source, dict) or not isinstance(source.get("url"), str):
                continue
            excerpt = str(source.get("excerpt") or source.get("snippet") or source.get("content") or "")
            excerpt = " ".join(excerpt.split())[:2000]
            url = canonical_url(source["url"])
            if not excerpt:
                continue
            digest = hashlib.sha256(excerpt.encode("utf-8")).hexdigest()
            seen = self.state.web_evidence.setdefault(url, [])
            if digest not in seen:
                fresh = True
                seen.append(digest)
        self.state.searches_without_progress = 0 if fresh else self.state.searches_without_progress + 1

    def remaining_revisions(self, plan: AgentPlan) -> int:
        """按当前计划策略返回复核可用的修订次数，升级时保留已耗额度。"""
        return max(0, (2 if plan.strategy == "adaptive" else 1) - self.state.revision_attempts)

    def review_stop(
        self, plan: AgentPlan, decision: EvidenceDecision, observations: list[AgentMessage], previous_checks: list[ToolEvent],
    ) -> str:
        """对最新观察的首次复核记账，返回阻止继续执行的原因，空串表示仍有额度。"""
        state = self.state
        previous = observations[:-1]
        latest = observations[-1]
        data = latest.payload
        supported = {str(key) for check in previous_checks for key in check.data.get("support", {})}
        fresh = _review_excerpts(latest).difference(*(_review_excerpts(message) for message in previous))
        progress = bool(fresh) or any(str(key) not in supported for key in decision.support)
        # 新游标允许按原计划继续翻页，单靠游标不能再次改写同一目标。
        cursor = data.get("next_cursor")
        new_page = (data["status"] == "done" and data["tool_name"] == "read_library_source"
                    and data.get("has_more") and cursor and all(item.payload.get("next_cursor") != cursor for item in previous))
        # 用冻结的条件编号识别缺口，避免模型改写缺口描述后重置计数。
        missing = [f"evidence:{i}" for i in range(1, len(plan.success_criteria) + 1) if i not in decision.support]
        target = next((step for step in plan.steps if step.id == decision.step_id), None)
        criterion = decision.criterion_id or (target.criterion_id if target else "")
        gap = criterion if criterion in missing else ",".join(missing)
        state.stalled_reviews = 0 if progress or new_page else (state.stalled_reviews + 1 if state.last_gap == gap else 1)
        state.last_gap = gap
        if decision.action == "replan" or decision.issue == "invalid_replan":
            if not self.remaining_revisions(plan):
                return "revision_budget"
            state.revision_attempts += 1
            same_gap = state.revision_attempts > 1 and state.revision_gap == gap
            state.revision_gap = gap
            if same_gap and not progress:
                code = (data.get("error") or {}).get("code")
                if data["status"] != "failed" or not code or any(
                    message.payload["tool_name"] == data["tool_name"]
                    and (message.payload.get("error") or {}).get("code") == code for message in previous
                ):
                    return "review_no_progress"
        return "review_no_progress" if state.stalled_reviews >= 2 and decision.action != "deliver" else ""

    @classmethod
    def restore(cls, state: ExecutionBudgetState | None, messages: list[AgentMessage], limits: ExecutionLimits):
        budget = cls(state, limits)
        if state is None:
            # Old checkpoints have no counters; charge their already executed
            # operations rather than granting a fresh budget after resuming.
            for message in messages:
                payload = message.payload
                name = payload.get("tool_name")
                if message.role != "tool" or not name or payload.get("replayed") or payload.get("status") not in {"done", "failed"}:
                    continue
                budget.record_call(name)
                budget.record_result(name, ToolResult(ok=payload["status"] == "done", status=payload["status"], message=message.content, data=payload))
        return budget
