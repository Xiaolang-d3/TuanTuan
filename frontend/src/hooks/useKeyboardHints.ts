import { useEffect, useState } from "react";

/** 订阅媒体查询字符串，返回当前窗口是否匹配。 */
export function useMediaQuery(query: string) {
  const [media] = useState(() => window.matchMedia?.(query));
  const [matches, setMatches] = useState(media?.matches ?? false);
  useEffect(() => {
    if (!media) return;
    const update = () => setMatches(media.matches);
    media.addEventListener("change", update);
    update();
    return () => media.removeEventListener("change", update);
  }, [media]);
  return matches;
}

/** 返回当前布局是否适合展示桌面快捷键提示，不影响键盘事件。 */
export function useKeyboardHints() {
  return !useMediaQuery("(max-width: 820px), (pointer: coarse)");
}

/** 返回主指针是否为触控等粗略指针，用于决定回车行为及其读屏说明。 */
export function useCoarsePointer() {
  return useMediaQuery("(pointer: coarse)");
}
