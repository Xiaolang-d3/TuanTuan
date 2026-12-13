"""首个正文片段之前的请求内计时，仅向当前 AG-UI 流提供相对时间。"""
from contextlib import contextmanager
from contextvars import ContextVar
from time import perf_counter
from typing import Iterator, Literal


class FirstTokenTiming:
    """单次请求的计时数据，阶段耗时可重叠，不能累加为首字耗时。"""

    def __init__(self) -> None:
        self.started = perf_counter()
        self.model_request_ms: int | None = None
        self.durations: dict[str, float] = {}
        self.parallel: set[str] = set()
        self.active_retrievals = 0
        self.retrieval_started = 0.0

    def elapsed_ms(self) -> int:
        """返回自进入请求处理函数起的毫秒数。"""
        return round((perf_counter() - self.started) * 1000)

    def snapshot(self, run_id: str, *, has_text: bool) -> dict[str, object]:
        """生成指定运行的计时事件，未输出正文时保留空首字时间。"""
        return {
            "run_id": run_id,
            "received_ms": 0,
            **{key: round(self.durations[key] * 1000) if key in self.durations else None
               for key in ("session_ms", "context_ms", "memory_ms", "retrieval_ms")},
            "model_request_ms": self.model_request_ms,
            "first_token_ms": self.elapsed_ms() if has_text else None,
            "parallel": sorted(self.parallel),
        }


current_timing: ContextVar[FirstTokenTiming | None] = ContextVar("first_token_timing", default=None)


@contextmanager
def measure_stage(key: Literal["session_ms", "context_ms", "memory_ms", "retrieval_ms"], *,
                  parallel: bool = False) -> Iterator[None]:
    """按阶段累计实际耗时，重叠的资料检索只计一次墙钟时间。"""
    timing = current_timing.get()
    if timing is None:
        yield
        return
    if parallel:
        timing.parallel.add(key)
    started = perf_counter()
    if key == "retrieval_ms":
        if timing.active_retrievals:
            timing.parallel.add(key)
        if not timing.active_retrievals:
            timing.retrieval_started = started
        timing.active_retrievals += 1
    try:
        yield
    finally:
        if key == "retrieval_ms":
            timing.active_retrievals -= 1
            started = timing.retrieval_started
        if key != "retrieval_ms" or not timing.active_retrievals:
            timing.durations[key] = timing.durations.get(key, 0) + (perf_counter() - started)
