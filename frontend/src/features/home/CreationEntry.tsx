import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useImageMode, type ImageModeProps } from "../extensions/SkillPicker";
import type { WebSearchOptions } from "../chat/types";
import type { HomeDraftStore } from "../../app/homeDraftStore";
import { flushSync } from "react-dom";
import { Bot, GalleryThumbnails, Library, Plug, Presentation, Video } from "lucide-react";
import { useVoiceAnswer } from "../../hooks/useVoiceAnswer";
import { chatAttachmentKind, MAX_CHAT_ATTACHMENTS } from "../chat/attachment-formats";
import { VoiceDraftEditor } from "../chat/voiceDraft";
import type { VoiceInputService } from "../chat/voiceInput";
import mascot from "./tuantuan-wave.svg";
import { CreationInspiration } from "./CreationInspiration";
import { draftFileKey, HomeDraftAttachments } from "./HomeDraftAttachments";
import { MAX_COMPOSER_TEXT_LENGTH, PromptComposer } from "../../components/PromptComposer";
import type { SlashCommand } from "../../components/chat-workspace/ComposerSlashMenu";

export type CreationMode = "chat" | "images";
export type CreationDrafts = Record<CreationMode, string>;

export const MAX_CREATION_DRAFT_LENGTH = MAX_COMPOSER_TEXT_LENGTH;

const PLACEHOLDER = "说说你想做什么，或描述想要的画面…";
const PPT_SHORTCUT_PROMPT = "帮我制作一份演示文稿（PPT），主题是：";

type CreationEntryProps = ImageModeProps & {
  accountKey?: string;
  draft: string;
  files: File[];
  onFiles: (files: File[]) => void;
  onDraft: (text: string) => void;
  onDraftCommit?: () => void;
  onOpen: (text: string, skillId?: string | null) => void;
  webSearchEnabled: boolean;
  webSearchStrategy?: WebSearchOptions["strategy"];
  webSearchAvailable: boolean;
  onWebSearchChange: (enabled: boolean) => void;
  modelPicker?: ReactNode;
  modelIssue?: string;
  chatModelBlocked?: boolean;
  onOpenVideo: () => void;
  onOpenSkills: () => void;
  onOpenWorks?: () => void;
  onOpenLibrary?: () => void;
  voiceInput: VoiceInputService;
  ready: boolean;
  busy: boolean;
};

/**
 * 工作台唯一输入框：复用共用 PromptComposer，对话和生图共用入口，发送后进入对话。
 * @param props 草稿、附件、语音输入与发送回调。
 */
export function StoredCreationEntry({ draftStore, ...props }: Omit<CreationEntryProps, "draft" | "onDraft" | "onDraftCommit"> & { draftStore: HomeDraftStore }) {
  const draft = useSyncExternalStore(draftStore.subscribe, draftStore.getDraft, draftStore.getDraft);
  return <CreationEntry {...props} draft={draft} onDraft={draftStore.setDraft} onDraftCommit={draftStore.flush} />;
}

export function CreationEntry({
  accountKey, draft, files, onFiles, onDraft, onDraftCommit, onOpen, onOpenVideo, onOpenSkills, onOpenWorks, onOpenLibrary, voiceInput, ready, busy,
  webSearchEnabled, webSearchAvailable, webSearchStrategy, onWebSearchChange,
  modelPicker, modelIssue, chatModelBlocked = false, selectedSkillId, onSelectSkill, imageOptions,
}: CreationEntryProps) {
  const imageMode = useImageMode({ selectedSkillId, imageOptions });
  const draftInput = useRef<HTMLTextAreaElement>(null);
  const voiceIconRef = useRef<HTMLSpanElement>(null);
  const [fileIssue, setFileIssue] = useState("");
  const [draftIssue, setDraftIssue] = useState("");
  const [pending, setPendingTemplate] = useState<{
    title: string; prompt: string; image: boolean; accountKey?: string; onUsed?: () => void;
  } | null>(null);
  const pendingTemplate = pending?.accountKey === accountKey ? pending : null;
  const voiceDraft = useRef(new VoiceDraftEditor());

  const updateVoiceLevel = useCallback((level: number) => {
    voiceIconRef.current?.style.setProperty("--voice-level", String(level));
  }, []);

  const voice = useVoiceAnswer(update => {
    const input = draftInput.current;
    if (!input) return;
    const change = voiceDraft.current.apply(input.value, update, {
      start: input.selectionStart,
      end: input.selectionEnd,
    }, MAX_CREATION_DRAFT_LENGTH);
    if (!change) return;
    flushSync(() => onDraft(change.text));
    input.setSelectionRange(change.selection.start, change.selection.end);
  }, voiceInput, updateVoiceLevel);
  const { cancelListening } = voice;
  useLayoutEffect(() => { cancelListening(); }, [ready, busy, voiceInput, cancelListening]);

  // 页面非输入态下按 `/` 键，快速将焦点定位到工作台草稿框。
  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && (active.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName))) return;
      if (document.querySelector('[role="dialog"]')) return;
      const input = draftInput.current;
      if (!input) return;
      event.preventDefault();
      event.stopPropagation();
      input.scrollIntoView?.({ behavior: "smooth", block: "center" });
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    };
    // 捕获阶段优先拦截首页 `/` 快捷键，避免触发全局 App 跳转到对话页。
    window.addEventListener("keydown", onGlobalKeyDown, true);
    return () => window.removeEventListener("keydown", onGlobalKeyDown, true);
  }, []);

  const finishingVoice = voice.status === "finishing";
  const action = busy ? "正在打开…" : "发送";
  const voiceLabel = voice.listening ? "停止语音输入" : "语音输入";
  const controlsDisabled = !ready || busy || finishingVoice;

  const toggleVoice = useCallback(() => {
    if (voice.listening) {
      void voice.finishListening();
      return;
    }
    voiceDraft.current = new VoiceDraftEditor();
    void voice.startListening();
  }, [voice.listening, voice.finishListening, voice.startListening]);

  async function openWorkspace() {
    const input = draftInput.current;
    if (!input || controlsDisabled || imageMode.blocked) return;
    if (!input.value.trim() && files.length === 0) {
      setDraftIssue("请先输入内容");
      return;
    }
    if (voice.listening && !await voice.finishListening()) return;
    if (draftInput.current === input) onOpen(input.value);
  }

  function addFiles(selectedFiles: File[]) {
    const supported = selectedFiles.filter(file => chatAttachmentKind(file.name));
    const seen = new Set(files.map(draftFileKey));
    const unique = supported.filter(file => {
      const key = draftFileKey(file);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const room = Math.max(0, MAX_CHAT_ATTACHMENTS - files.length);
    setFileIssue([
      supported.length < selectedFiles.length ? "不支持的文件未添加。" : "",
      unique.length < supported.length ? "重复文件未添加。" : "",
      unique.length > room ? `最多添加 ${MAX_CHAT_ATTACHMENTS} 个文件，多出的未添加。` : "",
    ].filter(Boolean).join(" "));
    const accepted = unique.slice(0, room);
    if (accepted.length) onFiles([...files, ...accepted]);
  }

  const focusEnd = useCallback((text: string) => {
    requestAnimationFrame(() => {
      const input = draftInput.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(text.length, text.length);
    });
  }, []);

  const getCurrentDraft = useCallback(() => draftInput.current?.value ?? "", []);
  const hasDraft = /\S/.test(draft);
  // 模板需要替换已有草稿时，在用户确认后才切换技能。
  const applyTemplate = useCallback((prompt: string, image: boolean, onUsed?: () => void) => {
    setPendingTemplate(null);
    cancelListening();
    onDraft(prompt);
    if (image || selectedSkillId === "imagegen") onSelectSkill?.(image ? "imagegen" : null);
    onUsed?.();
    focusEnd(prompt);
  }, [cancelListening, onDraft, selectedSkillId, onSelectSkill, focusEnd]);
  const useInspiration = useCallback((prompt: string, title = "创作模板", onUsed?: () => void, image = false) => {
    const draft = getCurrentDraft();
    if (finishingVoice) return;
    if (draft.trim() && draft.trim() !== prompt.trim()) {
      setPendingTemplate({ title, prompt, accountKey, onUsed, image });
      return;
    }
    applyTemplate(prompt, image, onUsed);
  }, [accountKey, finishingVoice, getCurrentDraft, applyTemplate]);
  const quickSend = useCallback((prompt: string, image: boolean) => {
    if (controlsDisabled) return;
    if (image && imageMode.blocked) return;
    if (!image && chatModelBlocked) return;
    cancelListening();
    setPendingTemplate(null);
    if (image || selectedSkillId === "imagegen") return onOpen(prompt, image ? "imagegen" : null);
    onOpen(prompt);
  }, [controlsDisabled, imageMode.blocked, chatModelBlocked, cancelListening, onOpen, selectedSkillId]);
  const isQuickSendDisabled = useCallback(
    (image: boolean) => controlsDisabled || (image ? imageMode.blocked : chatModelBlocked),
    [controlsDisabled, imageMode.blocked, chatModelBlocked],
  );
  const removeFile = useCallback((file: File) => {
    setFileIssue("");
    onFiles(files.filter(item => item !== file));
  }, [files, onFiles]);
  const filesHeader = useMemo(() => <HomeDraftAttachments files={files} disabled={controlsDisabled} onRemove={removeFile} />, [files, controlsDisabled, removeFile]);
  const inspiration = useMemo(() => <CreationInspiration key={accountKey} accountKey={accountKey} hasDraft={hasDraft} getCurrentDraft={getCurrentDraft} onChoose={useInspiration} onQuickSend={quickSend} quickSendDisabled={controlsDisabled} isQuickSendDisabled={isQuickSendDisabled} />, [accountKey, hasDraft, getCurrentDraft, useInspiration, quickSend, controlsDisabled, isQuickSendDisabled]);
  const webSearch = useMemo(() => ({
    enabled: webSearchEnabled, available: webSearchAvailable, disabled: controlsDisabled,
    title: webSearchAvailable ? "允许新对话按需联网搜索" : "联网搜索服务未启用",
    strategy: webSearchStrategy,
    onChange: onWebSearchChange,
  }), [webSearchEnabled, webSearchAvailable, webSearchStrategy, controlsDisabled, onWebSearchChange]);
  const voiceControls = useMemo(() => ({
    listening: voice.listening, disabled: controlsDisabled, title: voiceLabel,
    iconRef: voiceIconRef, onToggle: toggleVoice,
  }), [voice.listening, controlsDisabled, voiceLabel, toggleVoice]);
  const submit = useMemo(() => ({ mode: "send" as const, disabled: controlsDisabled || imageMode.blocked, label: action, title: action }), [controlsDisabled, imageMode.blocked, action]);
  const homeSlashCommands = useMemo<SlashCommand[]>(() => [
    {
      id: "tool:extensions",
      group: "tool",
      command: "/外部连接",
      label: "外部连接",
      aliases: ["extensions", "mcp", "plugins", "plugin", "waibulianjie", "lianjie", "chajian", "技能管理", "管理技能", "插件", "连接"],
      description: "管理技能、插件与 MCP 外部连接",
      icon: Plug,
      onExecute: () => {
        window.location.hash = "#/settings/extensions";
      },
    },
  ], []);

  return (
    <section className="creation-entry" aria-label="工作台">
      <header className="creation-hero">
        <h1>让想法成为现实<img src={mascot} alt="" width={128} height={112} /></h1>
        <p>理解你的想法，帮你把事情做好。</p>
      </header>
      <PromptComposer
        value={draft}
        onChange={text => {
          if (draftIssue) setDraftIssue("");
          if (pendingTemplate) setPendingTemplate(null);
          onDraft(text);
        }}
        onSubmit={() => { void openWorkspace(); }}
        inputRef={draftInput}
        onInputBlur={onDraftCommit}
        ariaLabel="工作台草稿"
        placeholder={PLACEHOLDER}
        slashEnabled={!controlsDisabled}
        slashPlacement="bottom"
        onSelectFiles={addFiles}
        dropDisabled={controlsDisabled}
        attachmentDisabled={controlsDisabled}
        fileInputAriaLabel="选择对话附件"
        inputHeader={filesHeader}
        webSearch={webSearch}
        selectedSkillId={selectedSkillId}
        onSelectSkill={onSelectSkill}
        skillDisabled={controlsDisabled}
        extraSlashCommands={homeSlashCommands}
        modelPicker={!imageMode.active && modelPicker}
        voice={voiceControls}
        submit={submit}
      >
        {imageMode.issue}
        {!imageMode.active && modelIssue && <p role="alert">{modelIssue}</p>}
        {draftIssue && <p role="alert">{draftIssue}</p>}
        {fileIssue && <p role="alert">{fileIssue}</p>}
        {voice.error && <p role="alert">{voice.error}</p>}
        {finishingVoice && <p role="status">正在完成转写…</p>}
        {pendingTemplate && (
          <div className="creation-draft-confirm" role="status">
            <span>已有草稿，是否使用「{pendingTemplate.title}」？</span>
            <div className="creation-draft-confirm-actions">
              <button
                type="button"
                className="is-primary"
                onClick={() => {
                  const next = pendingTemplate.prompt;
                  applyTemplate(next, pendingTemplate.image, pendingTemplate.onUsed);
                }}
              >
                替换草稿
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = `${draft.trimEnd()}\n\n${pendingTemplate.prompt}`;
                  applyTemplate(next, pendingTemplate.image, pendingTemplate.onUsed);
                }}
              >
                追加到末尾
              </button>
              <button type="button" onClick={() => setPendingTemplate(null)}>取消</button>
            </div>
          </div>
        )}
      </PromptComposer>
      <div className="creation-entry-modes">
        <div className="creation-mode-shortcuts" role="group" aria-label="创作快捷入口">
          <button type="button" onClick={() => useInspiration(PPT_SHORTCUT_PROMPT, "做 PPT")}><Presentation size={15} aria-hidden="true" />做 PPT</button>
          <button type="button" aria-label="查看视频工作区" onClick={onOpenVideo}><Video size={15} aria-hidden="true" />视频</button>
          <button type="button" onClick={onOpenSkills}><Bot size={15} aria-hidden="true" />智能体</button>
          {onOpenWorks && <button type="button" onClick={onOpenWorks}><GalleryThumbnails size={15} aria-hidden="true" />我的作品</button>}
          {onOpenLibrary && <button type="button" onClick={onOpenLibrary}><Library size={15} aria-hidden="true" />资料库</button>}
        </div>
      </div>
      {inspiration}
    </section>
  );
}
