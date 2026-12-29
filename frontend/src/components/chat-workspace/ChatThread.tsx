import { ThreadPrimitive } from "@assistant-ui/react";
import { ArrowDown } from "lucide-react";
import { useCallback, useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { DeferHistory } from "../../features/chat/ChatMarkdown";
import { ChatTurn, EditMessageComposer, RunProcess } from "../../features/chat/MessagePresentation";
import type { ChatWorkspaceProps } from "../../features/chat/types";
import type { useConversationScroll } from "../../features/chat/useConversationScroll";
import { FollowUpContext } from "../ChatWorkspaceChoices";
import { VirtualMessages } from "./VirtualMessages";
import { ChatOutlineNav } from "./ChatOutlineNav";
import { ChatThreadSearchBar } from "./ChatThreadSearchBar";

// 与后端问候路由一致，只按整条用户消息判断，兼顾旧回答和模型自带的建议。
const greeting = /^(?:hi|hello|hey|hi there|hello there|你好|您好|早上好|下午好|晚上好|早安|午安|嗨|在吗|哈喽|哈啰|哈罗)[啊呀哇啦哦嘛]?[\s!！?？。，,.~～👋]*$/iu;

type ChatThreadProps = Pick<ChatWorkspaceProps,
  "chatBusy" | "chatEndRef" | "density" | "hiddenMessageCount" | "imageProposals" | "messages" | "onLoadAllHistory" | "onLoadMore" | "taskCancelBusy"
> & {
  onFollowUp: ((text: string) => void) | null;
  conversationId: ChatWorkspaceProps["currentConversationId"];
  scrolling: ReturnType<typeof useConversationScroll>;
  modelFeedback: ReactNode;
  searchOpen: boolean;
  commandsOpen?: boolean;
  onCloseSearch: () => void;
  revealMessageId?: number | null;
  onRevealedMessage?: () => void;
  children: ReactNode;
};

/** 展示会话消息、运行过程和滚动控件，并在消息后的同一滚动区域嵌入扩展内容。 */
export function ChatThread({ scrolling, modelFeedback, children, ...props }: ChatThreadProps) {
  const revealedIdRef = useRef<number | null>(null);
  const scrollingRef = useRef(scrolling);
  scrollingRef.current = scrolling;
  const onRevealedRef = useRef(props.onRevealedMessage);
  onRevealedRef.current = props.onRevealedMessage;
  const hasRevealTarget = Boolean(props.revealMessageId && props.messages.some((message) => message.id === props.revealMessageId));
  useEffect(() => {
    const targetId = props.revealMessageId;
    if (!targetId) {
      revealedIdRef.current = null;
      return;
    }
    if (!hasRevealTarget || revealedIdRef.current === targetId) return;
    const frame = window.requestAnimationFrame(() => {
      revealedIdRef.current = targetId;
      scrollingRef.current.reveal(targetId, (row) => {
        row.scrollIntoView?.({ block: "center" });
        scrollingRef.current.onScroll();
        row.classList.remove("is-search-target");
        void row.offsetWidth;
        row.classList.add("is-search-target");
        window.setTimeout(() => row.classList.remove("is-search-target"), 2400);
      });
      onRevealedRef.current?.();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [props.revealMessageId, hasRevealTarget]);
  // 运行时切换会话时可能仍在展示上一批消息，只允许当前会话末条回答写入草稿。
  const last = props.messages.at(-1);
  const prompt = props.messages.at(-2);
  const greetingOnly = prompt?.role === "user" && !prompt.payload?.attachments?.length && !prompt.payload?.skill_binding &&
    prompt.payload?.web_search_strategy !== "required" && prompt.payload?.web_search_options?.strategy !== "required" &&
    greeting.test(prompt.content.trim());
  const suggestionId = !props.chatBusy && !greetingOnly && last?.role === "assistant" && last.id > 0 &&
    !last.payload?.image_edit_pending && (!last.payload?.agent || last.payload.agent.status === "done")
    ? String(last.id) : null;
  const virtual = props.messages.length > 24;
  const history = props.searchOpen ? "full" : props.commandsOpen ? "headings" : null;
  const renderMessage = useCallback(({ message }: Parameters<Exclude<ComponentProps<typeof ThreadPrimitive.Messages>["children"], undefined>>[0]) => (
    message.composer.isEditing
      ? <EditMessageComposer />
      : <FollowUpContext.Provider value={message.id === suggestionId ? props.onFollowUp : null}>
          <ChatTurn state={message} chatBusy={props.chatBusy} stopping={props.taskCancelBusy} imageProposals={props.imageProposals} />
        </FollowUpContext.Provider>
  ), [props.chatBusy, props.taskCancelBusy, props.imageProposals, props.onFollowUp, suggestionId]);

  return (
    <>
      <div className="chat-thread-surface">
        <ThreadPrimitive.Viewport ref={scrolling.viewportRef} onScroll={scrolling.onScroll} autoScroll={false} scrollToBottomOnInitialize={false} scrollToBottomOnThreadSwitch={false} scrollToBottomOnRunStart={false} className="chat-thread" role="log" aria-live="polite" aria-relevant="additions">
          <div ref={scrolling.contentRef} className="chat-thread-content" data-long={virtual || undefined} data-message-count={props.messages.length}>
            {props.messages.length === 0 && props.density === "dock" ? (
              <div className="chat-welcome"><span className="assistant-welcome-mark" aria-hidden="true">✦</span><h2>有什么可以帮你？</h2><p>提问、整理资料，或一起完成一段创作。</p></div>
            ) : null}
            {props.hiddenMessageCount > 0 ? (
              <button className="load-history-button" onClick={props.onLoadMore}>
                查看更早消息 · 还有 {props.hiddenMessageCount} 条
              </button>
            ) : null}
            {virtual ? (
              <DeferHistory.Provider value={history ?? "defer"}>
                <VirtualMessages key={props.conversationId} messages={props.messages} scrolling={scrolling}>
                  {renderMessage}
                </VirtualMessages>
              </DeferHistory.Provider>
            ) : props.messages.length === 0 ? null : (
              <ThreadPrimitive.Messages key={props.conversationId}>
                {renderMessage}
              </ThreadPrimitive.Messages>
            )}
            {props.chatBusy && (!props.messages.length || props.messages.at(-1)?.role === "user")
              && !props.messages.some((message) => message.role === "assistant" && message.id < 0) ? (
              <div className="message assistant"><div className="message-content"><RunProcess streaming stopping={props.taskCancelBusy} /></div></div>
            ) : null}
            {children}
            <div ref={props.chatEndRef} />
          </div>
        </ThreadPrimitive.Viewport>
        <ChatOutlineNav
          key={props.conversationId}
          onLoadMore={props.hiddenMessageCount > 0 ? props.onLoadMore : undefined}
          viewportRef={scrolling.viewportRef}
          contentRef={scrolling.contentRef}
          messageCount={props.messages.length}
          messages={virtual ? props.messages : undefined}
          reveal={scrolling.reveal}
          busy={props.chatBusy}
          hidden={props.density === "dock" || props.searchOpen}
        />
        <ChatThreadSearchBar
          open={props.searchOpen}
          contentRef={scrolling.contentRef}
          messageCount={props.messages.length}
          messages={virtual ? props.messages : undefined}
          hiddenCount={props.hiddenMessageCount}
          onLoadAll={props.onLoadAllHistory}
          reveal={scrolling.reveal}
          onClose={props.onCloseSearch}
        />
      </div>
      {scrolling.away || modelFeedback ? (
        <div className="chat-thread-overlay">
          {modelFeedback}
          {scrolling.away ? (
            <button
              type="button"
              className="chat-jump-latest"
              data-unread={scrolling.unread || undefined}
              aria-label={scrolling.unread ? "有新内容 · 回到最新" : "回到最新"}
              onClick={scrolling.jumpToLatest}
            >
              <span className="chat-jump-latest-label">{scrolling.unread ? "有新内容 · 回到最新" : "回到最新"}</span>
              <ArrowDown size={16} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
