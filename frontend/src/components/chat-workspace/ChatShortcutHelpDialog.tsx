import { Keyboard, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

const SHORTCUTS = [
  { keys: ["Ctrl / ⌘", "Shift", "O"], description: "新建对话" },
  { keys: ["Ctrl / ⌘", "F"], description: "在当前对话中查找" },
  { keys: ["/"], description: "输入框内输入 / 调用技能、工具与格式指令（非输入态聚焦输入框）" },
  { keys: ["↑"], description: "输入框为空时，调回上一条提问的文字" },
  { keys: ["Enter"], description: "发送消息" },
  { keys: ["Shift", "Enter"], description: "换行" },
  { keys: ["Esc"], description: "停止当前生成或关闭浮层" },
  { keys: ["Shift", "?"], description: "打开 / 关闭键盘快捷键速查" }
];

/** 对话区键盘快捷键速查弹窗。 */
export function ChatShortcutHelpDialog({ onClose }: { onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return createPortal(
    <div
      className="chat-shortcut-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="键盘快捷键"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="chat-shortcut-dialog">
        <header className="chat-shortcut-header">
          <div>
            <Keyboard size={16} aria-hidden="true" />
            <strong>键盘快捷键</strong>
          </div>
          <button ref={closeRef} type="button" aria-label="关闭快捷键说明" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <dl className="chat-shortcut-list">
          {SHORTCUTS.map((item) => (
            <div className="chat-shortcut-row" key={item.description}>
              <dt>{item.description}</dt>
              <dd>
                {item.keys.map((key, index) => (
                  <span key={`${key}-${index}`}>
                    {index > 0 ? <span className="chat-shortcut-plus">+</span> : null}
                    <kbd>{key}</kbd>
                  </span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </div>,
    document.body
  );
}
