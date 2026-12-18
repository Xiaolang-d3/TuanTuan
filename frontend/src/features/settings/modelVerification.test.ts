import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient } from '../../api/client';
import { verifyModel } from './modelVerification';

function setup() {
  const controller = new AbortController();
  const accepted = vi.fn();
  const fetchJson = vi.fn<ReturnType<typeof createApiClient>>();
  const run = (purpose: 'chat' | 'vision' | 'image' | 'video', taskId?: string) =>
    verifyModel(fetchJson as ReturnType<typeof createApiClient>, 'profile', purpose, accepted, controller.signal, taskId);
  return { fetchJson, accepted, controller, run };
}

afterEach(() => vi.useRealTimers());

describe('verifyModel', () => {
  it('试聊只接受非空回复，图片输入只认本次探测结果', async () => {
    const { fetchJson, run } = setup();
    fetchJson.mockResolvedValueOnce({ reply: 'OK' }).mockResolvedValueOnce({ reply: ' ' })
      .mockResolvedValueOnce({ capabilities: { vision: { status: 'supported' } } })
      .mockResolvedValueOnce({ probe_status: 'unsupported' }).mockResolvedValueOnce({ probe_status: 'supported' });
    expect((await run('chat')).status).toBe('verified');
    expect((await run('chat')).status).toBe('failed');
    expect((await run('vision')).status).toBe('uncertain');
    expect((await run('vision')).status).toBe('failed');
    expect((await run('vision')).status).toBe('verified');
    expect(fetchJson.mock.calls[0][0]).toBe('/agent/model-profiles/profile/test-chat');
    expect(fetchJson.mock.calls[2][0]).toBe('/agent/model-profiles/profile/capabilities/probe');
  });

  it.each([
    ['authentication_failed', '权限'], ['model_not_found', '不存在'], ['insufficient_quota', '余额'],
    ['request_timeout', '超时'], ['unsupported_feature', '不兼容'],
  ])('固定提示且不回显 %s 诊断', async (error_code, hint) => {
    const { fetchJson, run } = setup();
    fetchJson.mockResolvedValueOnce({ error_code, message: 'private' });
    const result = await run('chat');
    expect(result.message).toContain(hint);
    expect(result.message).not.toContain('private');
  });

  it('图片先确认档案和尺寸，受理后核对图片资产', async () => {
    const { fetchJson, run, accepted } = setup();
    fetchJson.mockResolvedValueOnce({ eligible: true, comparison_key: 'key', selection: { profile_id: 'profile', sizes: ['512x512'] } })
      .mockResolvedValueOnce({ id: 'img' })
      .mockResolvedValueOnce({ id: 'img', status: 'done', profile_id: 'profile', assets: [{ id: 'a', kind: 'image' }] });
    expect((await run('image')).status).toBe('verified');
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual(['/agent/model-selection/preview', '/image-studio/generate', '/image-studio/tasks/img']);
    expect(JSON.parse(String(fetchJson.mock.calls[1][1]?.body))).toMatchObject({ comparison_key: 'key', profile_id: 'profile', size: '512x512' });
    expect(accepted).toHaveBeenCalledWith('img');
  });

  it('档案变化时不提交图片生成', async () => {
    const { fetchJson, run } = setup();
    fetchJson.mockResolvedValueOnce({ eligible: true, comparison_key: 'key', selection: { profile_id: 'other', sizes: ['auto'] } });
    expect((await run('image')).status).toBe('failed');
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it('生成响应丢失时可用原请求编号查询，不误报受理或失败', async () => {
    const { fetchJson, accepted, controller } = setup();
    const submitting = vi.fn();
    fetchJson.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const result = await verifyModel(fetchJson as ReturnType<typeof createApiClient>, 'profile', 'video', accepted, controller.signal, undefined, submitting);
    expect(result.status).toBe('uncertain');
    expect(submitting).toHaveBeenCalledWith(JSON.parse(String(fetchJson.mock.calls[0][1]?.body)).request_id);
    expect(accepted).not.toHaveBeenCalled();
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it('按视频模型支持的参数验证，不提交通用尺寸', async () => {
    const { fetchJson, accepted, controller } = setup();
    fetchJson.mockRejectedValueOnce(new Error('offline'));
    await verifyModel(fetchJson as ReturnType<typeof createApiClient>, 'profile', 'video', accepted, controller.signal, undefined, undefined,
      { duration_sec: 6, resolution: '768p', aspect_ratio: '9:16' });
    expect(JSON.parse(String(fetchJson.mock.calls[0][1]?.body))).toMatchObject({ duration_sec: 6, resolution: '768p', aspect_ratio: '9:16' });
  });

  it('视频受理即通知，待完成后才验证成功', async () => {
    vi.useFakeTimers();
    const { fetchJson, run, accepted } = setup();
    const task = { id: 'vid', modelId: 'profile' };
    fetchJson.mockResolvedValueOnce({ ...task, status: 'queued' }).mockResolvedValueOnce({ ...task, status: 'running' })
      .mockResolvedValueOnce({ ...task, status: 'done' });
    const result = run('video');
    await vi.advanceTimersByTimeAsync(0);
    expect(accepted).toHaveBeenCalledWith('vid');
    expect(JSON.parse(String(fetchJson.mock.calls[0][1]?.body))).toMatchObject({ profile_id: 'profile', duration_sec: 5, resolution: '720p', with_audio: false });
    await vi.runAllTimersAsync();
    expect((await result).status).toBe('verified');
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual(['/video-studio/generate', '/video-studio/tasks/vid', '/video-studio/tasks/vid']);
  });

  it('恢复只查询原任务，缺少产物或档案不匹配不能证明成功', async () => {
    const { fetchJson, run, accepted } = setup();
    fetchJson.mockResolvedValueOnce({ id: 'img', status: 'done', profile_id: 'profile', assets: [] })
      .mockResolvedValueOnce({ id: 'vid', status: 'done', modelId: 'other' })
      .mockRejectedValueOnce(new ApiError('private', 404));
    expect((await run('image', 'img')).status).toBe('uncertain');
    expect((await run('video', 'vid')).status).toBe('uncertain');
    expect((await run('video', 'missing')).status).toBe('uncertain');
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual(['/image-studio/tasks/img', '/video-studio/tasks/vid', '/video-studio/tasks/missing']);
    expect(accepted).not.toHaveBeenCalled();
  });

  it.each([true, false])('轮询截止或取消后保留待确认状态，取消 %s', async cancel => {
    vi.useFakeTimers();
    const { fetchJson, run, controller } = setup();
    fetchJson.mockResolvedValue({ id: 'vid', modelId: 'profile', status: 'running' });
    const result = run('video', 'vid');
    await vi.advanceTimersByTimeAsync(0);
    if (cancel) controller.abort();
    await vi.runAllTimersAsync();
    expect((await result).status).toBe('uncertain');
    expect(fetchJson).toHaveBeenCalledTimes(cancel ? 1 : 40);
    expect(vi.getTimerCount()).toBe(0);
  });
});
