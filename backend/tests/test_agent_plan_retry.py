import asyncio

import pytest

from app.agent.execution_budget import ExecutionLimits
from app.agent.run_cancellation import RunCancellationRequested
from app.domain import ModelResponse, ToolCall
from app.models.base import ModelProviderError
from test_agent_runtime import CountingTool, ScriptedModel, runtime_for


def timeout_error():
    return ModelProviderError('request_timeout', '模型服务响应超时', retryable=True)


def test_retry_transient_planning_failure_before_dispatch():
    model = ScriptedModel([
        timeout_error(),
        ModelResponse(content='{"goal":"读取资料","steps":[{"tool_name":"get_library_context","title":"读取知识库"}]}'),
        ModelResponse(tool_calls=[ToolCall(id='read-1', name='get_library_context', arguments={})]),
        ModelResponse(content='{"action":"partial","gap":"没有可引用的资料"}'),
    ])
    tool = CountingTool('get_library_context')
    result = asyncio.run(runtime_for(model, tool).run('根据我的知识库回答'))
    assert tool.calls == 1
    assert model.requests[0] == model.requests[1]
    assert result.stop_reason == 'partial_result'


def test_router_managed_retries_are_not_repeated_by_planner():
    model = ScriptedModel([timeout_error(), timeout_error()])
    model.manages_retries = True
    tool = CountingTool('get_library_context')
    result = asyncio.run(runtime_for(model, tool).run('根据我的知识库回答'))
    assert result.status == 'failed' and not tool.calls
    assert len(model.requests) == 1


@pytest.mark.parametrize('error, retries, seconds, calls, status', [
    (timeout_error(), 3, 120, 2, 'failed'),
    (timeout_error(), 0, 120, 1, 'failed'),
    (timeout_error(), 1, 0.1, 1, 'failed'),
    (ModelProviderError('authentication_failed', '认证失败'), 1, 120, 1, 'failed'),
    (RunCancellationRequested(), 1, 120, 1, 'cancelled'),
])
def test_plan_retry_respects_limits_and_cancel(error, retries, seconds, calls, status):
    model = ScriptedModel([error, error])
    tool = CountingTool('get_library_context')
    runtime = runtime_for(model, tool)
    runtime._max_model_retries = retries
    runtime._execution_limits = ExecutionLimits(max_active_seconds=seconds)
    result = asyncio.run(runtime.run('根据我的知识库回答'))
    assert len(model.requests) == calls
    assert result.status == status and result.rounds == 0 and not tool.calls
    if status == 'failed':
        assert result.error.code == error.code
