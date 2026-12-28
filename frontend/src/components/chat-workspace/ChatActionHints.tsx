import { Tooltip } from "@base-ui/react/tooltip";
import { useEffect, useState, type RefObject } from "react";

/** 为对话根节点内的操作共用一个提示浮层，避免每条历史消息挂载多个定位器。 */
export function ChatActionHints({ root }: { root: RefObject<HTMLElement | null> }) {
  const [hint, setHint] = useState<{ anchor: HTMLElement; text: string } | null>(null);
  useEffect(() => {
    const workspace = root.current!;
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let anchor: HTMLElement | null = null;
    let title = "";
    let timer: number | undefined;
    function close() {
      if (!anchor) return;
      window.clearTimeout(timer);
      // 操作结果可能已更新标题，不能用旧文案覆盖它。
      if (title && !anchor.hasAttribute("title")) anchor.title = title;
      anchor = null;
      setHint(null);
    }
    function show(event: PointerEvent | FocusEvent) {
      if (!(event.target instanceof Element) || ("pointerType" in event && event.pointerType === "touch")) return;
      const button = event.target.closest<HTMLElement>("button, a[aria-label]");
      if (!button || button === anchor || button.matches(":disabled, [aria-expanded=true]")) return;
      const keyboard = event.type === "focusin";
      if (keyboard && !button.matches(":focus-visible")) return;
      const text = button.title || (!button.textContent?.trim() && button.getAttribute("aria-label"));
      if (!text || (button.title && !button.hasAttribute("aria-label") && !button.textContent?.trim())) return;
      close();
      anchor = button;
      title = button.title;
      // 鼠标停留时避免原生提示和浮层重叠，保留按钮的无障碍名称。
      if (title) button.removeAttribute("title");
      timer = window.setTimeout(() => {
        if (button.isConnected) setHint({ anchor: button, text });
      }, keyboard ? 0 : 360);
    }
    workspace.addEventListener("pointerover", show, options);
    workspace.addEventListener("focusin", show, options);
    workspace.addEventListener("pointerout", event => {
      if (event.relatedTarget instanceof Node && anchor?.contains(event.relatedTarget)) return;
      close();
    }, options);
    workspace.addEventListener("focusout", close, options);
    workspace.addEventListener("pointerdown", close, options);
    workspace.addEventListener("click", close, options);
    workspace.addEventListener("scroll", close, { ...options, capture: true });
    document.addEventListener("keydown", event => { if (event.key === "Escape") close(); }, options);
    return () => { listeners.abort(); close(); };
  }, [root]);
  if (!hint) return null;
  return <Tooltip.Root open>
    <Tooltip.Portal>
      <Tooltip.Positioner anchor={hint.anchor} sideOffset={6} className="chat-hint-positioner">
        <Tooltip.Popup role="tooltip" className="chat-action-hint">{hint.text}</Tooltip.Popup>
      </Tooltip.Positioner>
    </Tooltip.Portal>
  </Tooltip.Root>;
}
