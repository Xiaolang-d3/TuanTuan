import { useAui } from "@assistant-ui/store";
import { flushTapSync } from "@assistant-ui/tap";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { quoteForComposer } from "../../features/chat/conversationActions";
import type { ChatWorkspaceProps } from "../../features/chat/types";
import { VoiceDraftEditor } from "../../features/chat/voiceDraft";
import type { VoiceTranscript } from "../../features/chat/voiceInput";
import { useVoiceAnswer } from "../../hooks/useVoiceAnswer";

type ComposerOptions = Pick<ChatWorkspaceProps,
  "chatBusy" | "chatInputRef" | "composerDraft" | "composerDrafts" | "currentConversationId"
  | "messages" | "onComposerDraftConsumed" | "onPersistComposerDrafts" | "voiceInput"
>;

/** 在会话间恢复和保存输入，协调草稿导入、引用插入及语音输入。 */
export function useConversationComposer(props: ComposerOptions) {
  const aui = useAui();
  const localDrafts = useRef(new Map<number, string>());
  const drafts = props.composerDrafts ?? localDrafts.current;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const auiRef = useRef(aui);
  auiRef.current = aui;
  const currentConversationIdRef = useRef(props.currentConversationId);
  currentConversationIdRef.current = props.currentConversationId;

  const voiceDraftRef = useRef(new VoiceDraftEditor());
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = aui.subscribe(() => {
      const text = auiRef.current.composer().getState().text;
      voiceDraftRef.current.observe(text);
      const id = currentConversationIdRef.current;
      if (!id || loadedDraftConversation.current !== id) return;
      if (timer !== undefined) window.clearTimeout(timer);
      if (!text) {
        if (draftsRef.current.delete(id)) persistDraftsRef.current?.();
        return;
      }
      if (draftsRef.current.get(id) === text) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (currentConversationIdRef.current !== id) return;
        const latest = auiRef.current.composer().getState().text;
        draftsRef.current.delete(id);
        if (latest) draftsRef.current.set(id, latest);
        persistDraftsRef.current?.();
      }, 300);
    });
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      unsubscribe();
    };
  }, [aui]);
  const appendVoiceTranscript = useCallback((update: VoiceTranscript) => {
    const current = auiRef.current.composer().getState().text;
    const input = props.chatInputRef.current;
    const selection = { start: input?.selectionStart ?? current.length, end: input?.selectionEnd ?? current.length };
    const change = voiceDraftRef.current.apply(current, update, selection);
    if (!change) return;
    flushTapSync(() => { auiRef.current.composer().setText(change.text); });
    input?.setSelectionRange(change.selection.start, change.selection.end);
    const id = props.currentConversationId;
    if (id) draftsRef.current.set(id, change.text);
    props.onPersistComposerDrafts?.();
  }, [props.currentConversationId, props.onPersistComposerDrafts, props.chatInputRef]);
  const voiceIconRef = useRef<HTMLSpanElement>(null);
  const updateVoiceLevel = useCallback((level: number) => {
    // 仅更新图标，避免随音频采样重渲染对话。
    voiceIconRef.current?.style.setProperty("--voice-level", String(level));
  }, []);
  const voice = useVoiceAnswer(appendVoiceTranscript, props.voiceInput, updateVoiceLevel);
  const stopVoiceRef = useRef(voice.cancelListening);
  stopVoiceRef.current = voice.cancelListening;
  useLayoutEffect(() => { stopVoiceRef.current(); }, [props.chatBusy, props.currentConversationId, props.voiceInput]);

  const toggleVoice = useCallback(() => {
    if (voice.listening) voice.stopListening();
    else {
      voiceDraftRef.current = new VoiceDraftEditor();
      void voice.startListening();
    }
  }, [voice.listening, voice.stopListening, voice.startListening]);

  const persistDraftsRef = useRef(props.onPersistComposerDrafts);
  persistDraftsRef.current = props.onPersistComposerDrafts;
  const loadedDraftConversation = useRef<number | null | undefined>(undefined);
  useEffect(() => () => {
    const id = loadedDraftConversation.current;
    if (!id) return;
    const text = auiRef.current.composer().getState().text;
    if (text) draftsRef.current.set(id, text);
    else draftsRef.current.delete(id);
    persistDraftsRef.current?.();
  }, []);
  useLayoutEffect(() => {
    const id = props.currentConversationId;
    if (loadedDraftConversation.current === id) return;
    const previous = loadedDraftConversation.current;
    if (previous) {
      const previousText = auiRef.current.composer().getState().text;
      draftsRef.current.delete(previous);
      if (previousText) draftsRef.current.set(previous, previousText);
      persistDraftsRef.current?.();
    }
    loadedDraftConversation.current = id;
    // 仅在切换对话时载入草稿，避免 setText 引起的 aui 变化覆盖刚插入的引用。
    flushTapSync(() => {
      auiRef.current.composer().setText(id ? draftsRef.current.get(id) ?? "" : "");
    });
  }, [props.currentConversationId]);

  useEffect(() => {
    const flush = () => {
      const id = props.currentConversationId;
      if (id) {
        const text = aui.composer().getState().text;
        if (text) drafts.set(id, text);
        else drafts.delete(id);
      }
      props.onPersistComposerDrafts?.();
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [aui, drafts, props.currentConversationId, props.onPersistComposerDrafts]);

  const appliedDraftId = useRef<string | null>(null);
  const focusFrameRef = useRef<number | null>(null);
  const scheduleFocusFrame = useCallback((task: () => void) => {
    if (focusFrameRef.current !== null) window.cancelAnimationFrame(focusFrameRef.current);
    focusFrameRef.current = window.requestAnimationFrame(() => {
      focusFrameRef.current = null;
      task();
    });
  }, []);
  useEffect(() => () => {
    if (focusFrameRef.current !== null) window.cancelAnimationFrame(focusFrameRef.current);
  }, []);
  const incomingDraft = props.composerDraft?.conversationId === props.currentConversationId
    ? props.composerDraft
    : null;

  const importIncomingDraft = useCallback(() => {
    if (!incomingDraft || props.chatBusy) return;
    const draft = incomingDraft.content;
    auiRef.current.composer().setText(draft);
    scheduleFocusFrame(() => {
      const input = props.chatInputRef.current;
      input?.focus();
      const cursor = draft.length;
      input?.setSelectionRange(cursor, cursor);
    });
    appliedDraftId.current = incomingDraft.id;
    props.onComposerDraftConsumed?.();
  }, [incomingDraft, props.chatBusy, props.chatInputRef, props.onComposerDraftConsumed, scheduleFocusFrame]);

  useEffect(() => {
    if (!incomingDraft || props.chatBusy || appliedDraftId.current === incomingDraft.id) return;
    // 已有文字保留可编辑，覆盖需用户主动选择。
    if (aui.composer().getState().text.trim()) return;
    aui.composer().setText(incomingDraft.content);
    appliedDraftId.current = incomingDraft.id;
    props.onComposerDraftConsumed?.();
    scheduleFocusFrame(() => props.chatInputRef.current?.focus());
  }, [aui, incomingDraft, props.chatBusy, props.chatInputRef, props.onComposerDraftConsumed, scheduleFocusFrame]);

  useEffect(() => {
    if (props.messages.length > 0 || props.chatBusy || !props.currentConversationId) return;
    const timer = window.setTimeout(() => props.chatInputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [props.chatBusy, props.chatInputRef, props.currentConversationId, props.messages.length]);

  const applyQuote = useCallback((selected: string, action?: string) => {
    const next = quoteForComposer(selected, auiRef.current.composer().getState().text)
      + (action ? "请" + action + "选中内容，保留原文并对照展示。" : "");
    flushTapSync(() => {
      auiRef.current.composer().setText(next);
    });
    const id = currentConversationIdRef.current;
    if (id) {
      if (next) draftsRef.current.set(id, next);
      else draftsRef.current.delete(id);
    }
    persistDraftsRef.current?.();
    scheduleFocusFrame(() => props.chatInputRef.current?.focus());
  }, [props.chatInputRef, scheduleFocusFrame]);

  const getText = useCallback(() => {
    return auiRef.current.composer().getState().text;
  }, []);

  const setText = useCallback((text: string) => {
    flushTapSync(() => {
      auiRef.current.composer().setText(text);
    });
    const id = currentConversationIdRef.current;
    if (id) {
      if (text) draftsRef.current.set(id, text);
      else draftsRef.current.delete(id);
    }
    persistDraftsRef.current?.();
  }, []);

  const clearDraft = useCallback((conversationId: number) => {
    auiRef.current.composer().setText("");
    draftsRef.current.delete(conversationId);
    persistDraftsRef.current?.();
  }, []);

  const hasIncomingDraft = !!incomingDraft && appliedDraftId.current !== incomingDraft.id;
  return useMemo(() => ({
    voiceListening: voice.listening, voiceError: voice.error, voiceIconRef, toggleVoice,
    hasIncomingDraft,
    importIncomingDraft, applyQuote, getText, setText, clearDraft,
  }), [voice.listening, voice.error, toggleVoice, hasIncomingDraft, importIncomingDraft, applyQuote, getText, setText, clearDraft]);
}
