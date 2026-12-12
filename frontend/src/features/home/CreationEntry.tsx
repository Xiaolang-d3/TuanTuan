import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Bot, FileText, GalleryThumbnails, ImagePlus, Library, Presentation, Video, X } from "lucide-react";
import { useVoiceAnswer } from "../../hooks/useVoiceAnswer";
import { chatAttachmentKind, MAX_CHAT_ATTACHMENTS } from "../chat/attachment-formats";
import { VoiceDraftEditor } from "../chat/voiceDraft";
import type { VoiceInputService } from "../chat/voiceInput";
import mascot from "./tuantuan-wave.svg";
import { CreationInspiration } from "./CreationInspiration";
import { MAX_COMPOSER_TEXT_LENGTH, PromptComposer } from "../../components/PromptComposer";

export type CreationMode = "chat" | "images";
export type CreationDrafts = Record<CreationMode, string>;

export const MAX_CREATION_DRAFT_LENGTH = MAX_COMPOSER_TEXT_LENGTH;

const PLACEHOLDER = "说说你想做什么，或描述想要的画面…";
const PPT_SHORTCUT_PROMPT = "帮我制作一份演示文稿（PPT），主题是：";

type CreationEntryProps = {
  workspace?: ReactNode;
  accountKey?: string;
  draft: string;
  files: File[];
  onFiles: (files: File[]) => void;
  onDraft: (text: string) => void;
  onOpen: (text: string) => void;
  webSearchEnabled: boolean;
  webSearchAvailable: boolean;
  onWebSearchChange: (enabled: boolean) => void;
  skillPicker?: ReactNode;
  modelPicker?: ReactNode;
  modelIssue?: string;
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
export function CreationEntry({
  workspace, accountKey, draft, files, onFiles, onDraft, onOpen, onOpenVideo, onOpenSkills, onOpenWorks, onOpenLibrary, voiceInput, ready, busy,
  webSearchEnabled, webSearchAvailable, onWebSearchChange,
  skillPicker, modelPicker, modelIssue,
}: CreationEntryProps) {
  const draftInput = useRef<HTMLTextAreaElement>(null);
  const voiceIconRef = useRef<HTMLSpanElement>(null);
  const [fileIssue, setFileIssue] = useState("");
  const [draftIssue, setDraftIssue] = useState("");
  const [pendingTemplate, setPendingTemplate] = useState<{ title: string; prompt: string } | null>(null);
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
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

  useEffect(() => {
    if (!files.length || typeof URL.createObjectURL !== "function") {
      setPreviewUrls([]);
      return;
    }
    const created: string[] = [];
    const next = files.map(file => {
      if (chatAttachmentKind(file.name) !== "image") return "";
      const url = URL.createObjectURL(file);
      created.push(url);
      return url;
    });
    setPreviewUrls(next);
    return () => {
      for (const url of created) URL.revokeObjectURL?.(url);
    };
  }, [files]);

  const finishingVoice = voice.status === "finishing";
  const action = busy ? "正在打开…" : "发送";
  const voiceLabel = voice.listening ? "停止语音输入" : "语音输入";
  const controlsDisabled = !ready || busy || finishingVoice;

  function toggleVoice() {
    if (voice.listening) {
      void voice.finishListening();
      return;
    }
    voiceDraft.current = new VoiceDraftEditor();
    void voice.startListening();
  }

  async function openWorkspace() {
    const input = draftInput.current;
    if (!input || controlsDisabled) return;
    if (!input.value.trim() && files.length === 0) {
      setDraftIssue("请先输入内容");
      return;
    }
    if (voice.listening && !await voice.finishListening()) return;
    if (draftInput.current === input) onOpen(input.value);
  }

  function addFiles(selectedFiles: File[]) {
    const supported = selectedFiles.filter(file => chatAttachmentKind(file.name));
    const room = Math.max(0, MAX_CHAT_ATTACHMENTS - files.length);
    setFileIssue([
      supported.length < selectedFiles.length ? "不支持的文件未添加。" : "",
      supported.length > room ? `最多添加 ${MAX_CHAT_ATTACHMENTS} 个文件，多出的未添加。` : "",
    ].filter(Boolean).join(" "));
    const accepted = supported.slice(0, room);
    if (accepted.length) onFiles([...files, ...accepted]);
  }

  function focusEnd(text: string) {
    requestAnimationFrame(() => {
      const input = draftInput.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(text.length, text.length);
    });
  }

  function useInspiration(prompt: string, title = "创作模板") {
    if (finishingVoice) return;
    if (draft.trim() && draft.trim() !== prompt.trim()) {
      setPendingTemplate({ title, prompt });
      return;
    }
    setPendingTemplate(null);
    cancelListening();
    onDraft(prompt);
    focusEnd(prompt);
  }

  const filesHeader = files.length > 0 ? (
    <div className="composer-attachments" aria-label="对话草稿附件">
      {files.map((file, index) => {
        const kind = chatAttachmentKind(file.name);
        const previewUrl = kind === "image" ? previewUrls[index] : "";
        return (
          <article key={`${file.name}:${file.size}:${index}`} className={previewUrl ? "composer-image-attachment" : "composer-file-attachment"}>
            {previewUrl ? (
              <img className="composer-attachment-preview" src={previewUrl} alt={`${file.name} 预览`} />
            ) : (
              <>
                <span className="composer-attachment-icon" aria-hidden="true">
                  {kind === "document" ? <FileText size={15} /> : <ImagePlus size={15} />}
                </span>
                <span>
                  <strong title={file.name}>{file.name}</strong>
                  <small>随首条消息准备</small>
                </span>
              </>
            )}
            <button
              className="composer-attachment-remove"
              type="button"
              disabled={busy}
              onClick={() => { setFileIssue(""); onFiles(files.filter((_, itemIndex) => itemIndex !== index)); }}
              aria-label={`移除 ${file.name}`}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </article>
        );
      })}
    </div>
  ) : null;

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
        ariaLabel="工作台草稿"
        placeholder={PLACEHOLDER}
        slashEnabled={!controlsDisabled}
        slashPlacement="bottom"
        onSelectFiles={addFiles}
        dropDisabled={controlsDisabled}
        attachmentDisabled={controlsDisabled}
        fileInputAriaLabel="选择对话附件"
        header={filesHeader}
        webSearch={{
          enabled: webSearchEnabled,
          available: webSearchAvailable,
          disabled: controlsDisabled,
          title: webSearchAvailable ? "允许新对话按需联网搜索" : "联网搜索服务未启用",
          onChange: onWebSearchChange,
        }}
        extraTools={skillPicker}
        modelPicker={modelPicker}
        voice={{
          listening: voice.listening,
          disabled: controlsDisabled,
          title: voiceLabel,
          iconRef: voiceIconRef,
          onToggle: toggleVoice,
        }}
        submit={{
          mode: "send",
          disabled: controlsDisabled,
          label: action,
          title: action,
        }}
      >
        {modelIssue && <p role="alert">{modelIssue}</p>}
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
                  setPendingTemplate(null);
                  cancelListening();
                  onDraft(next);
                  focusEnd(next);
                }}
              >
                替换草稿
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = `${draft.trimEnd()}\n\n${pendingTemplate.prompt}`;
                  setPendingTemplate(null);
                  cancelListening();
                  onDraft(next);
                  focusEnd(next);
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
      {workspace}
      <CreationInspiration
        accountKey={accountKey}
        currentDraft={draft}
        onChoose={useInspiration}
        onQuickSend={prompt => {
          if (controlsDisabled) return;
          cancelListening();
          setPendingTemplate(null);
          onOpen(prompt);
        }}
        quickSendDisabled={controlsDisabled}
      />
    </section>
  );
}
