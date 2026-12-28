import { useEffect, useRef, useState } from "react";
import { Activity, ArrowRight, CircleAlert, CircleCheck, Copy, MessageCircle } from "lucide-react";
import { ApiError, type createApiClient } from "../../api/client";
import { ActionButton } from "../../components/ui";
import type { ModelConnection, ModelProfile } from "../../types";

type Props = {
  profile?: ModelProfile;
  connection?: ModelConnection;
  unavailable: boolean;
  busy: boolean;
  fetchJson: ReturnType<typeof createApiClient>;
  onStartChat?: () => void;
  onSelect: (trigger: HTMLButtonElement, keyboard: boolean) => void;
  onInspect: () => void;
};
type Result = {
  model: string;
  connection_id: string;
  stage: string;
} & ({ reply: string } | { error_code: string; message: string });

/**
 * 展示当前聊天档案并执行一次独立的短消息测试。请求失败在原处提供诊断。
 * @param props 当前配置、请求客户端与导航动作。
 * @returns 聊天入口和可取消的测试表单。
 */
export function ModelWelcome({ profile, connection, unavailable, busy, fetchJson, onStartChat, onSelect, onInspect }: Props) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("你好，请用一句话介绍自己。");
  const [result, setResult] = useState<Result>();
  const [pending, setPending] = useState(false);
  const [copyNotice, setCopyNotice] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const failed = result && "error_code" in result;
  const diagnostic = failed ? [
    ["模型", result.model], ["连接", result.connection_id], ["阶段", result.stage], ["原始错误码", result.error_code]
  ] : [];

  async function send() {
    if (!profile || !connection || pending || !message.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setResult(undefined);
    setCopyNotice("");
    try {
      const response = await fetchJson<Result>(`/agent/model-profiles/${encodeURIComponent(profile.id)}/test-chat`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: message.trim() }), signal: controller.signal
      });
      if (!controller.signal.aborted) setResult(response);
    } catch (error) {
      if (!controller.signal.aborted) setResult({
        model: profile.model_name, connection_id: connection.id, stage: "测试请求",
        error_code: error instanceof ApiError ? String(error.details?.code ?? error.status) : "network_error",
        message: error instanceof Error ? error.message : "无法完成测试，请检查连接。"
      });
    } finally {
      if (request.current === controller) setPending(false);
    }
  }

  return <section className="model-welcome" aria-label="当前聊天模型">
    <div className="model-landscape">
      <div className="model-intro">
        {unavailable || failed ? <span className="model-problem"><CircleAlert size={16} />{unavailable ? "当前模型不可用" : "测试失败，未切换模型"}</span>
          : profile ? <span><CircleCheck size={16} />{result ? "测试通过" : "已设置聊天模型"}</span>
          : <span><MessageCircle size={16} />欢迎使用团团</span>}
        <h3>{profile?.discovery?.display_name || profile?.model_name || (unavailable ? "原模型已不可用" : "选择聊天模型")}</h3>
        <p>{connection ? [connection.name || connection.model_base_url, connection.scope === "platform" ? "平台提供" : "日常对话"].join(" · ") : "可从已启用的模型中选择，也可以添加服务。"}</p>
      </div>
      <div className="unified-actions">
        {profile && !unavailable && <>
          <ActionButton disabled={busy || pending} variant="primary" onClick={onStartChat}>开始聊天 <ArrowRight size={15} /></ActionButton>
          <ActionButton disabled={busy || pending} aria-expanded={open} icon={<Activity size={16} />} onClick={() => setOpen(!open)}>{open ? "收起测试" : "测试一下"}</ActionButton>
        </>}
        <ActionButton disabled={busy || pending} variant={profile && !unavailable ? "ghost" : "primary"} onClick={event => onSelect(event.currentTarget, event.detail === 0)}>{profile || unavailable ? "更换模型" : "选择聊天模型"}</ActionButton>
      </div>
    </div>
    {open && <form className="model-test" onSubmit={event => { event.preventDefault(); void send(); }}>
      <label>试发一条消息<input maxLength={300} value={message} disabled={pending} onChange={e => setMessage(e.target.value)} /></label>
      <div className="unified-actions">
        <ActionButton type="submit" variant="primary" disabled={busy || pending || !message.trim()}>{pending ? "正在等待回复…" : failed ? "重新测试" : "发送测试"}</ActionButton>
        {pending && <ActionButton onClick={() => { request.current?.abort(); setPending(false); }}>停止等待</ActionButton>}
        <small>仅发送上面的消息，不写入对话。服务商可能计费。</small>
      </div>
      {result && ("reply" in result ? <p role="status">{result.reply}</p> : <div role="alert">
        <p className="model-problem">{result.message}</p>
        <details open><summary>错误详情</summary>
          {diagnostic.map(([label, value]) => <p key={label}>{label}　<code>{value}</code></p>)}
          <div className="unified-actions">
            <ActionButton onClick={onInspect}>检查配置</ActionButton>
            <ActionButton icon={<Copy size={14} />} onClick={async () => {
              try {
                await navigator.clipboard.writeText(diagnostic.map(pair => pair.join("　")).join("\n"));
                setCopyNotice("诊断信息已复制");
              } catch { setCopyNotice("请手动选择上方诊断信息复制"); }
            }}>复制诊断信息</ActionButton>
            <small role="status">{copyNotice}</small>
          </div>
        </details>
      </div>)}
    </form>}
  </section>;
}
