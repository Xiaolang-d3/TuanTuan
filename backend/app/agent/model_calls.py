"""带显式超时的模型调用：每次尝试的等待上限（秒），元组长度即最多尝试次数。

意图分类、规划和工具循环主调用不在此表，它们受执行预算约束，重试次数由运行时的 max_model_retries 决定。
表中的复核类调用统一走 _delivery_review_json 的路由阶段；citation_repair 和 final_answer 走执行阶段。
"""
from __future__ import annotations

MODEL_CALL_TIMEOUTS: dict[str, tuple[float, ...]] = {
    # 证据复核失败会让本轮只剩来源摘录，超时或临时故障时重试一次并放宽等待。
    "evidence_review": (15, 30),
    "delivery_review": (15,),
    "citation_patch": (15,),
    "brief_review": (15,),
    "draft_review": (30,),
    # 引用修正失败时保留原始草稿，重试只会拉长等待，因此不重试。
    "citation_repair": (30,),
    "final_answer": (60,),
}
