import { ApiError, type createApiClient } from '../../api/client';
import type { StudioPreview, StudioRequest, StudioTask } from '../product/imageStudioApi';
import type { VideoGenerateRequest, VideoTask } from '../product/videoStudioApi';

type Result = { status: 'verified' | 'failed' | 'uncertain'; message: string };
const pending: Result = { status: 'uncertain', message: '暂时无法确认生成结果，请稍后查询原任务。' };

// 上游错误可能包含请求内容和凭据，只用于分类，不直接展示。
function failure(reason: string, status?: number): Result {
  if (status === 408 || status === 504 || /timeout|timed out|超时/i.test(reason)) {
    return { status: 'uncertain', message: '验证超时，暂时无法确认结果。' };
  }
  if (status === 402 || /quota|billing|insufficient[_ ](?:balance|credits)|余额|额度不足/i.test(reason)) {
    return { status: 'failed', message: '余额或额度不足，请检查服务商账户。' };
  }
  if (/model[_ ]not[_ ]found|模型(?:档案)?不存在|找不到.*模型/i.test(reason)) {
    return { status: 'failed', message: '模型不存在，请核对模型名称。' };
  }
  if (status === 401 || status === 403 || /authenticat|permission|forbidden|api[_ ]key|认证|权限|授权/i.test(reason)) {
    return { status: 'failed', message: '请检查连接凭据和模型访问权限。' };
  }
  if (/unsupported|not[_ ]supported|不支持|不兼容|不能探测/i.test(reason)) {
    return { status: 'failed', message: '模型与本次请求不兼容，请检查用途和参数。' };
  }
  return { status: 'failed', message: '验证失败，请检查模型配置和服务状态。' };
}

function waitForPoll(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, 3000);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * 使用 fetchJson 验证指定 profileId 的 purpose，返回验证状态和安全提示，接口错误转为结果。
 * videoParams 使用确认窗口中显示的时长、分辨率与比例。
 * onSubmitting 在发送生成请求前记录工作台任务编号。受理后通知 onAccepted，传入 taskId 时仅查询原任务。signal 取消等待，不撤销已提交任务。
 */
export async function verifyModel(
  fetchJson: ReturnType<typeof createApiClient>, profileId: string, purpose: 'chat' | 'vision' | 'image' | 'video',
  onAccepted: (taskId: string) => void, signal: AbortSignal, taskId?: string,
  onSubmitting?: (requestId: string) => void,
  videoParams: Pick<VideoGenerateRequest, 'duration_sec' | 'resolution' | 'aspect_ratio'> = { duration_sec: 5, resolution: '720p', aspect_ratio: '16:9' },
): Promise<Result> {
  const profile = `/agent/model-profiles/${encodeURIComponent(profileId)}`;
  const post = (data: unknown): RequestInit => ({
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  try {
    signal.throwIfAborted();
    if (purpose === 'chat' || purpose === 'vision') {
      if (taskId !== undefined) return pending;
      if (purpose === 'chat') {
        const chat = await fetchJson<{ reply?: string; error_code?: string; message?: string }>(
          `${profile}/test-chat`, post({ message: '请只回复 OK。' }),
        );
        if (chat.error_code || !chat.reply?.trim()) return failure(`${chat.error_code} ${chat.message}`);
        return { status: 'verified', message: '已收到模型的文字回复。' };
      }
      const probe = await fetchJson<{ probe_status: string; probe_error?: string; probe_error_code?: string }>(
        `${profile}/capabilities/probe`, { method: 'POST', signal },
      );
      if (probe.probe_error || probe.probe_error_code) return failure(`${probe.probe_error_code} ${probe.probe_error}`);
      if (probe.probe_status === 'supported') return { status: 'verified', message: '模型已接受图片输入。' };
      if (probe.probe_status === 'unsupported') return failure('unsupported');
      return { status: 'uncertain', message: '本次检测无法确认图片输入能力。' };
    }

    if (taskId === undefined) {
      const request = { request_id: crypto.randomUUID(), profile_id: profileId };
      if (purpose === 'image') {
        const preview = await fetchJson<StudioPreview>('/agent/model-selection/preview', post({ operation: 'image.generate', profile_id: profileId }));
        if (!preview.eligible || preview.selection?.profile_id !== profileId || !preview.comparison_key || !preview.selection.sizes.length) {
          return failure(`${preview.reason_code} ${preview.reason}`);
        }
        const sizes = preview.selection.sizes;
        const body: StudioRequest = {
          ...request, prompt: '白色背景上的一个蓝色圆形。', comparison_key: preview.comparison_key,
          size: sizes.includes('auto') ? 'auto' : sizes[0],
        };
        onSubmitting?.(request.request_id);
        taskId = (await fetchJson<{ id: string }>('/image-studio/generate', post(body), 330_000)).id;
      }
      if (purpose === 'video') {
        const body: VideoGenerateRequest = {
          ...request, ...videoParams, mode: 'text_to_video', prompt: '蓝天中一朵白云缓慢飘过。', with_audio: false,
        };
        onSubmitting?.(request.request_id);
        taskId = (await fetchJson<VideoTask>('/video-studio/generate', post(body), 330_000)).id;
      }
      if (!taskId) return pending;
      onAccepted(taskId);
    }

    // 受理后仅轮询原任务，查询失败也不重新提交，避免重复计费。
    for (let attempt = 0; attempt < 40; attempt++) {
      signal.throwIfAborted();
      if (attempt) await waitForPoll(signal);
      signal.throwIfAborted();
      const task: StudioTask | VideoTask = await fetchJson(`/${purpose}-studio/tasks/${encodeURIComponent(taskId)}`, { signal, cache: 'no-store' });
      if (task.id !== taskId || ('profile_id' in task ? task.profile_id : task.modelId) !== profileId) return pending;
      if (task.status === 'running' || task.status === 'queued') continue;
      if (task.status === 'failed' || task.status === 'cancelled') return failure(task.error ?? '');
      if (task.status !== 'done') return pending;
      if (purpose === 'image' && !('assets' in task && task.assets.some(asset => asset.kind === 'image' && asset.id))) return pending;
      return { status: 'verified', message: purpose === 'image' ? '图片已生成。' : '视频已生成。' };
    }
    return pending;
  } catch (error) {
    if (signal.aborted) return { status: 'uncertain', message: '已停止等待验证结果。' };
    if (taskId !== undefined) return pending;
    if ((purpose === 'image' || purpose === 'video') && (!(error instanceof ApiError) || error.status >= 500)) return { status: 'uncertain', message: '未收到明确响应，请先在工作台确认任务状态，避免重复计费。' };
    if (error instanceof ApiError) return failure(`${error.details?.code} ${error.message}`, error.status);
    return failure(error instanceof Error ? error.message : '');
  }
}
