import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { ArrowUp, BookOpen, Globe, LoaderCircle, Mic, Plus, Square, X } from "lucide-react";
import { CHAT_ATTACHMENT_ACCEPT } from "../features/chat/attachment-formats";
import { useExtensionPreview } from "../features/extensions/ExtensionPreviewContext";
import { ComposerSlashMenu, SLASH_FORMAT_COMMANDS, filterSlashCommands, matchSlashQuery, type SlashCommand } from "./chat-workspace/ComposerSlashMenu";
import type { WebSearchOptions } from "../features/chat/types";
import { useCoarsePointer } from "../hooks/useKeyboardHints";
import { Feedback } from "./ui/Feedback";
import "./PromptComposer.css";

export const MAX_COMPOSER_TEXT_LENGTH = 200_000;
export const COMPOSER_CHAR_COUNT_THRESHOLD = 180_000;

const CLIPBOARD_FILE_PATTERN = /\.(png|jpe?g|webp|pdf|docx|txt|md)$/;

function extractSupportedClipboardFiles(clipboardFiles: File[], includeUnsupported = false): File[] {
  return clipboardFiles.flatMap((clipboardFile, index) => {
    const filename = clipboardFile.name.toLowerCase();
    const accepted = clipboardFile.type.startsWith("image/") || CLIPBOARD_FILE_PATTERN.test(filename);
    if (!accepted) return includeUnsupported ? [clipboardFile] : [];
    if (clipboardFile.name) return [clipboardFile];
    const extension = clipboardFile.type.split("/")[1] || "png";
    const suffix = clipboardFiles.length > 1 ? `-${index + 1}` : "";
    return [new File([clipboardFile], `粘贴的图片${suffix}.${extension}`, { type: clipboardFile.type })];
  });
}

export type PromptComposerWebSearch = {
  strategy?: WebSearchOptions["strategy"];
  enabled: boolean;
  available: boolean;
  disabled?: boolean;
  title?: string;
  onChange: (enabled: boolean) => void;
};

export type PromptComposerVoice = {
  listening: boolean;
  disabled?: boolean;
  error?: string;
  title?: string;
  iconRef?: Ref<HTMLSpanElement>;
  onToggle: () => void;
};

export type PromptComposerSubmit =
  | {
      mode: "cancel";
      disabled?: boolean;
      label: string;
      title?: string;
      onCancel: () => void;
    }
  | {
      mode: "send";
      disabled?: boolean;
      loading?: boolean;
      label: string;
      title?: string;
    };

export type PromptComposerProps = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  onInputBlur?: () => void;
  ariaLabel: string;
  placeholder: string;
  maxLength?: number;
  hintId?: string;
  slashEnabled?: boolean;
  slashPlacement?: "top" | "bottom";
  onSelectFiles?: (files: File[]) => void;
  dropDisabled?: boolean;
  fileAccept?: string;
  fileInputAriaLabel?: string;
  fileInputRef?: RefObject<HTMLInputElement | null>;
  attachmentDisabled?: boolean;
  /** 放在输入框上方的内容。 */
  header?: ReactNode;
  /** 放在输入框内、文本区之前的内容。 */
  inputHeader?: ReactNode;
  children?: ReactNode;
  leadingTools?: ReactNode;
  selectedSkillId?: string | null;
  onSelectSkill?: (id: string | null) => void;
  skillDisabled?: boolean;
  extraSlashCommands?: SlashCommand[];
  webSearch?: PromptComposerWebSearch;
  modelPicker?: ReactNode;
  expanded?: boolean;
  inputMenu?: ReactNode;
  actionTools?: ReactNode;
  dropHint?: string;
  convertLongPaste?: boolean;
  reportUnsupportedFiles?: boolean;
  onInputKeyDownCapture?: React.KeyboardEventHandler<HTMLTextAreaElement>;
  voice?: PromptComposerVoice;
  submit: PromptComposerSubmit;
};

/** 首页与对话页共用的输入组件：统一处理自适应高度、键盘发送、斜杠指令、拖拽与粘贴上传。 */
export function PromptComposer({
  value,
  onChange,
  onSubmit,
  inputRef,
  onInputBlur,
  ariaLabel,
  placeholder,
  maxLength = MAX_COMPOSER_TEXT_LENGTH,
  hintId,
  slashEnabled = true,
  slashPlacement = "top",
  onSelectFiles,
  dropDisabled = false,
  fileAccept = CHAT_ATTACHMENT_ACCEPT,
  fileInputAriaLabel = "选择对话附件",
  fileInputRef,
  attachmentDisabled = false,
  header,
  inputHeader,
  children,
  leadingTools,
  selectedSkillId,
  onSelectSkill,
  skillDisabled = false,
  extraSlashCommands,
  webSearch,
  modelPicker, expanded, inputMenu, actionTools, dropHint, convertLongPaste, reportUnsupportedFiles, onInputKeyDownCapture,
  voice,
  submit,
}: PromptComposerProps) {
  const internalInputRef = useRef<HTMLTextAreaElement>(null);
  const internalFileInputRef = useRef<HTMLInputElement>(null);
  const resolvedInputRef = inputRef ?? internalInputRef;
  const resolvedFileInputRef = fileInputRef ?? internalFileInputRef;
  const coarsePointer = useCoarsePointer();
  const generatedHintId = useId();
  const resolvedHintId = hintId ?? generatedHintId;
  const preview = useExtensionPreview();
  const feedback = useContext(Feedback);

  const [isDragging, setIsDragging] = useState(false);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);

  const slashQuery = slashEnabled ? matchSlashQuery(value) : null;
  const wasSlashOpenRef = useRef(false);
  const fetchedSkillIdRef = useRef<string | null>(null);

  useEffect(() => {
    const isSlashOpen = slashQuery !== null;
    const justOpened = isSlashOpen && !wasSlashOpenRef.current;
    wasSlashOpenRef.current = isSlashOpen;
    if (justOpened && !preview.isPreview && onSelectSkill && !skillDisabled) {
      void preview.refresh().catch(() => undefined);
    }
  }, [slashQuery, preview, onSelectSkill, skillDisabled]);

  useEffect(() => {
    if (!selectedSkillId || preview.isPreview) {
      fetchedSkillIdRef.current = null;
      return;
    }
    if (preview.items.some((item) => item.id === selectedSkillId) || fetchedSkillIdRef.current === selectedSkillId) return;
    fetchedSkillIdRef.current = selectedSkillId;
    void preview.refresh().catch(() => undefined);
  }, [selectedSkillId, preview]);

  const skills = useMemo(
    () => (preview.isPreview ? [] : preview.items.filter((item) => item.kind === "skill" && item.enabled && item.user_invocable !== false)),
    [preview.isPreview, preview.items]
  );

  const allSlashCommands = useMemo<SlashCommand[]>(() => {
    const skillCommands: SlashCommand[] = onSelectSkill && !skillDisabled
      ? skills.map((item) => {
          const isSelected = selectedSkillId === item.id;
          return {
            id: `skill:${item.id}`,
            group: "skill",
            command: `/${item.name}`,
            label: item.name,
            aliases: [item.id, item.name],
            description: item.description || "使用此技能处理当前任务",
            active: isSelected,
            icon: BookOpen,
            onExecute: () => {
              onSelectSkill(isSelected ? null : item.id);
              feedback?.add({
                id: "skill-choice",
                title: isSelected ? "已取消技能" : `已选择技能 · ${item.name}`,
                timeout: 2600,
              });
            },
          };
        })
      : [];
    return [...skillCommands, ...(extraSlashCommands ?? []), ...SLASH_FORMAT_COMMANDS];
  }, [onSelectSkill, skillDisabled, skills, selectedSkillId, feedback, extraSlashCommands]);

  const matchedSlashCommands = slashQuery !== null ? filterSlashCommands(slashQuery, allSlashCommands) : [];
  const showSlashStatus = slashQuery !== null && !skillDisabled && Boolean(onSelectSkill) && (preview.loading || Boolean(preview.error));
  const slashOpen = slashQuery !== null && slashDismissedFor !== value && (matchedSlashCommands.length > 0 || showSlashStatus);
  const activeSlashIndex = Math.min(slashActiveIndex, Math.max(0, matchedSlashCommands.length - 1));
  const selectedSkill = selectedSkillId ? preview.items.find((item) => item.id === selectedSkillId) : undefined;
  const activeSkillLabel = selectedSkillId
    ? selectedSkill?.name || (selectedSkillId === "ppt-master" ? "PPT 制作" : selectedSkillId === "imagegen" ? "生图与改图" : selectedSkillId)
    : "";
  const showDragging = isDragging && Boolean(onSelectFiles) && !dropDisabled;
  const webSearchActive = webSearch ? webSearch.available && webSearch.enabled : false;

  const heightMotion = useRef<Animation | null>(null);
  const lastHeight = useRef(0);
  const resizeFrame = useRef<number | null>(null);
  const resizeInput = useCallback(() => {
    const input = resolvedInputRef.current;
    if (!input) return;
    const viewportHeight = window.visualViewport?.height;
    if (viewportHeight) input.closest<HTMLElement>(".chat-workspace, .home-page--creation")?.style.setProperty("--composer-viewport-height", `${viewportHeight}px`);
    // 测量时临时移除动画对高度的影响，同一行继续输入时保持原进度。
    const motion = heightMotion.current?.playState === "running" ? heightMotion.current : null;
    const previous = motion ? input.offsetHeight : lastHeight.current;
    const effect = motion?.effect;
    if (motion) motion.effect = null;
    const style = window.getComputedStyle(input);
    const min = Number.parseFloat(style.minHeight) || 36;
    const max = Number.parseFloat(style.maxHeight) || Math.max(min, Math.min(200, window.innerHeight * 0.26));
    const scrollTop = input.scrollTop;
    input.style.height = "0px";
    const height = Math.max(min, input.scrollHeight);
    const next = Math.min(max, height);
    input.style.height = `${next}px`;
    input.style.overflowY = height > max ? "auto" : "hidden";
    if (height > max) input.scrollTop = scrollTop;
    if (motion && effect && next === lastHeight.current) {
      motion.effect = effect;
      return;
    }
    motion?.cancel();
    lastHeight.current = next;
    if (previous && previous !== next && input.animate && window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
      heightMotion.current = input.animate([previous, next].map(size => ({
        height: size + "px", minHeight: size + "px", maxHeight: size + "px"
      })), { duration: 160, easing: "cubic-bezier(.2,.72,.2,1)" });
    }
  }, [resolvedInputRef]);

  const scheduleResize = useCallback(() => {
    if (resizeFrame.current !== null) return;
    resizeFrame.current = window.requestAnimationFrame(() => {
      resizeFrame.current = null;
      resizeInput();
    });
  }, [resizeInput]);

  useLayoutEffect(() => {
    const input = resolvedInputRef.current;
    if (!input) return;
    const workspace = input.closest<HTMLElement>(".chat-workspace, .home-page--creation");
    let width = input.getBoundingClientRect().width;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => {
      const next = entries[0]?.borderBoxSize?.[0]?.inlineSize ?? input.getBoundingClientRect().width;
      if (next !== width) { width = next; scheduleResize(); }
    });
    observer?.observe(input);
    window.addEventListener("resize", scheduleResize);
    window.visualViewport?.addEventListener("resize", scheduleResize);
    return () => {
      heightMotion.current?.cancel();
      workspace?.style.removeProperty("--composer-viewport-height");
      observer?.disconnect();
      window.removeEventListener("resize", scheduleResize);
      window.visualViewport?.removeEventListener("resize", scheduleResize);
      if (resizeFrame.current !== null) window.cancelAnimationFrame(resizeFrame.current);
      resizeFrame.current = null;
    };
  }, [resolvedInputRef, scheduleResize]);

  useLayoutEffect(() => {
    scheduleResize();
  }, [value, expanded, scheduleResize]);

  function applySlashCommand(command: SlashCommand) {
    setSlashDismissedFor(null);
    setSlashActiveIndex(0);
    if (command.onExecute) {
      onChange("");
      command.onExecute();
      if (command.group === "skill") {
        requestAnimationFrame(() => {
          resolvedInputRef.current?.focus();
        });
      }
      return;
    }
    const template = command.template ?? "";
    onChange(template);
    requestAnimationFrame(() => {
      const input = resolvedInputRef.current;
      if (!input) return;
      input.focus();
      const cursor = template.length;
      input.setSelectionRange(cursor, cursor);
    });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // IME selection must take precedence over slash-menu Enter/arrow shortcuts.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (slashOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (!matchedSlashCommands.length) return;
        setSlashActiveIndex((activeSlashIndex + 1) % matchedSlashCommands.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (!matchedSlashCommands.length) return;
        setSlashActiveIndex((activeSlashIndex - 1 + matchedSlashCommands.length) % matchedSlashCommands.length);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashDismissedFor(value);
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault();
        const picked = matchedSlashCommands[activeSlashIndex];
        if (picked) applySlashCommand(picked);
        return;
      }
    }
    if (event.key !== "Enter") return;
    if (
      event.shiftKey
      || event.ctrlKey
      || event.metaKey
      || event.altKey
      || coarsePointer
    ) {
      return;
    }
    event.preventDefault();
    if (submit.mode === "send" && !submit.disabled) onSubmit();
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!onSelectFiles || dropDisabled) return;
    const supported = extractSupportedClipboardFiles(Array.from(event.clipboardData?.files ?? []), reportUnsupportedFiles);
    if (!supported.length && convertLongPaste && !event.clipboardData.files?.length) {
      const text = event.clipboardData.getData?.("text/plain");
      if (text && text.length >= 4000) {
        event.preventDefault();
        onSelectFiles([new File([text], "粘贴文本.txt", { type: "text/plain" })]);
      }
      return;
    }
    if (!supported.length) return;
    event.preventDefault();
    onSelectFiles(supported);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!onSelectFiles || (dropHint && !Array.from(event.dataTransfer?.types ?? []).includes("Files"))) return;
    event.preventDefault();
    if (!dropDisabled) setIsDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setIsDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!onSelectFiles) return;
    event.preventDefault();
    setIsDragging(false);
    if (dropDisabled) return;
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length) onSelectFiles(dropped);
  }

  const hasFileAction = Boolean(onSelectFiles);
  const toolbar = useMemo(() => (
    <div className="creation-entry-footer">
      <div className="creation-entry-tools" role="group" aria-label="输入选项">
        {leadingTools !== undefined ? leadingTools : hasFileAction ? (
          <button
            className="creation-file-button"
            type="button"
            aria-label="添加资料"
            title="添加资料"
            disabled={attachmentDisabled}
            onClick={() => resolvedFileInputRef.current?.click()}
          >
            <Plus size={16} aria-hidden="true" />
          </button>
        ) : null}
        {webSearch ? (
          <button
            className="creation-web-search-button"
            type="button"
            aria-label="联网搜索"
            aria-pressed={webSearchActive}
            disabled={webSearch.disabled || !webSearch.available}
            title={webSearchActive && webSearch.strategy === "required" ? "强制联网搜索" : webSearch.title ?? (webSearch.available ? "允许按需联网搜索" : "联网搜索服务未启用")}
            onClick={() => webSearch.onChange(!webSearchActive)}
          >
            <Globe size={16} aria-hidden="true" />
            <span>{webSearchActive ? webSearch.strategy === "required" ? "强制联网" : "智能联网" : "联网搜索"}</span>
          </button>
        ) : null}
      </div>
      <div className="creation-entry-actions">
        {actionTools}
        {modelPicker && <div className="creation-entry-model">{modelPicker}</div>}
        {voice ? (
          <button
            className="creation-voice-button"
            type="button"
            disabled={voice.disabled}
            aria-pressed={voice.listening}
            aria-label={voice.listening ? "停止语音输入" : "语音输入"}
            title={voice.title}
            aria-description={voice.error || undefined}
            onClick={voice.onToggle}
          >
            <span className="composer-voice-icon" ref={voice.iconRef} aria-hidden="true">
              <Mic size={17} />
              {voice.listening ? (
                <svg className="composer-voice-wave" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round">
                  <line x1="10.5" x2="10.5" y1="6" y2="10" />
                  <line x1="12" x2="12" y1="4.5" y2="11.5" />
                  <line x1="13.5" x2="13.5" y1="5.5" y2="10.5" />
                </svg>
              ) : null}
            </span>
          </button>
        ) : null}
        {submit.mode === "cancel" ? (
          <button
            className="creation-submit"
            type="button"
            disabled={submit.disabled}
            aria-label={submit.label}
            title={submit.title ?? submit.label}
            onClick={submit.onCancel}
          >
            <Square size={14} fill="currentColor" aria-hidden="true" />
          </button>
        ) : (
          <span title={submit.title ?? submit.label}>
            <button
              className="creation-submit"
              type="submit"
              disabled={submit.disabled}
              aria-label={submit.label}
              title={submit.title ?? submit.label}
            >
              {submit.loading
                ? <LoaderCircle className="spinning" size={17} aria-hidden="true" />
                : <ArrowUp size={17} aria-hidden="true" />}
            </button>
          </span>
        )}
      </div>
    </div>
  ), [leadingTools, hasFileAction, attachmentDisabled, resolvedFileInputRef, webSearch, webSearchActive, actionTools, modelPicker, voice, submit]);

  return (
    <div
      className={`composer-dropzone${showDragging ? " is-dragging" : ""}`}
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {onSelectFiles && (
        <input
          ref={resolvedFileInputRef}
          className="composer-file-input"
          type="file"
          hidden
          multiple
          accept={fileAccept}
          aria-label={fileInputAriaLabel}
          onChange={(event) => {
            const selected = Array.from(event.currentTarget.files ?? []);
            if (selected.length) onSelectFiles(selected);
            event.currentTarget.value = "";
          }}
        />
      )}
      {header}
      <div className="composer-slash-anchor" data-slash-placement={slashPlacement}>
        {inputMenu}
        {slashOpen ? (
          <ComposerSlashMenu
            commands={matchedSlashCommands}
            activeIndex={activeSlashIndex}
            loadingSkills={!skillDisabled && Boolean(onSelectSkill) && preview.loading}
            skillsError={!skillDisabled && Boolean(onSelectSkill) ? preview.error : ""}
            onHoverIndex={setSlashActiveIndex}
            onSelect={applySlashCommand}
          />
        ) : null}
        <form
          className="creation-entry-form creation-prompt-surface"
          data-has-text={value.trim().length > 0}
          onSubmit={(event) => {
            event.preventDefault();
            if (submit.mode === "send" && !submit.disabled) onSubmit();
          }}
        >
          {selectedSkillId ? (
            <div className="composer-active-skill" role="status" aria-label={`当前技能：${activeSkillLabel}`}>
              <span className="composer-active-skill-pill">
                <BookOpen size={13} aria-hidden="true" />
                <span>{activeSkillLabel}</span>
                {onSelectSkill ? (
                  <button
                    type="button"
                    className="composer-active-skill-clear"
                    disabled={skillDisabled}
                    aria-label={`取消技能 ${activeSkillLabel}`}
                    title="取消当前技能"
                    onClick={() => {
                      onSelectSkill(null);
                      feedback?.add({ id: "skill-choice", title: "已取消技能", timeout: 2600 });
                      resolvedInputRef.current?.focus();
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </span>
            </div>
          ) : null}
          {inputHeader}
          <textarea
            ref={resolvedInputRef}
            aria-label={ariaLabel}
            aria-describedby={resolvedHintId}
            rows={1}
            maxLength={maxLength}
            value={value}
            placeholder={placeholder}
            onChange={(event) => {
              setSlashDismissedFor(null);
              setSlashActiveIndex(0);
              onChange(event.target.value);
            }}
            onBlur={onInputBlur}
            onKeyDownCapture={onInputKeyDownCapture}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
          />
          {children}
          {toolbar}
          {showDragging && dropHint && <div className="composer-drop-hint" aria-live="polite">{dropHint}</div>}
        </form>
      </div>
      <span id={resolvedHintId} className="sr-only">
        {coarsePointer ? "回车换行，点击发送按钮发送" : "Enter 发送 · Shift + Enter 换行"}
      </span>
      {value.length >= COMPOSER_CHAR_COUNT_THRESHOLD ? (
        <div className="composer-input-hint is-active">
          <span className="composer-character-count" role="status">
            {value.length.toLocaleString()} / {maxLength.toLocaleString()} 字
          </span>
        </div>
      ) : null}
      {showDragging && !dropHint ? <div className="composer-drop-hint" aria-live="polite">松开即可添加图片或文档</div> : null}
    </div>
  );
}
