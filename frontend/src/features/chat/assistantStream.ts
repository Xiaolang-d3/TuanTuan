import { useSyncExternalStore } from "react";
import type { AgentRunResult, ChatMessage } from "./types";

function channel<T>(initial: T) {
  const listeners = new Set<() => void>();
  let value = initial;
  return {
    get: () => value,
    publish(next: T) {
      if (value === next) return;
      value = next;
      listeners.forEach(notify => notify());
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}

const streams = new WeakMap<ChatMessage, ReturnType<typeof createAssistantStream>>();
const idle = () => () => {};

/** 为本轮临时消息创建独立的正文和执行状态；通过消息对象隔离同 ID 的不同请求。 */
export function createAssistantStream(id: number, created_at: string) {
  const text = channel("");
  const agent = channel<AgentRunResult>({ provider: "openai", platform: "manual", rounds: 0, status: "done", events: [] });
  const activity = channel(agent.get());
  // 导出对话等命令直接读取当前值，历史数组和临时消息引用均保持稳定。
  const message: ChatMessage = {
    id, created_at, role: "assistant",
    get content() { return text.get(); },
    get payload() { return { agent: agent.get() }; },
  };
  const stream = { message, text, agent, activity };
  streams.set(message, stream);
  return stream;
}

/** 订阅指定临时消息的正文变更并返回取消函数，历史消息无需订阅。 */
export function subscribeAssistantText(message: ChatMessage | undefined, notify: () => void) {
  return message && streams.get(message)?.text.subscribe(notify);
}

/** 仅在对应回答内订阅正文和执行状态，已保存的消息直接使用原对象。 */
export function useAssistantMessage(message: ChatMessage | undefined): ChatMessage | undefined {
  const stream = message && streams.get(message);
  const content = useSyncExternalStore(stream?.text.subscribe ?? idle, stream?.text.get ?? (() => ""));
  const agent = useSyncExternalStore(stream?.agent.subscribe ?? idle, stream?.agent.get ?? (() => undefined));
  return stream ? { ...stream.message, content, payload: { agent } } : message;
}

/** 外层仅关注工具状态变更，正文和逐帧思考无需刷新输入区。 */
export function useAssistantActivity(message: ChatMessage | undefined) {
  const activity = message && streams.get(message)?.activity;
  return useSyncExternalStore(activity?.subscribe ?? idle, activity?.get ?? (() => message?.payload?.agent));
}
