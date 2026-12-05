import { useSyncExternalStore } from "react";
import { readStorageItem, writeStorageItem } from "../../storage";

/** 图片生成中动画的组成方式；每一项决定显示哪些叠加层。 */
export const IMAGE_PROGRESS_STYLES = [
  { value: "waterfall", title: "瀑布扫描", description: "一条柔和的点阵光带从上往下扫过。" },
  { value: "ridge-glow", title: "山脊 + 柔光", description: "山脊光线起伏，上面叠一层缓慢漂移的紫粉青柔光。" },
  { value: "all", title: "全叠加", description: "山脊光线、柔光、淡网格、扫描光带，上方有呼吸的图标。" },
  { value: "glow", title: "柔光流动", description: "只有紫、粉、青三团柔光缓慢漂移。" },
  { value: "scan", title: "扫描网格", description: "淡网格上一道光带自上而下扫过。" },
  { value: "icon", title: "图标呼吸", description: "只有一个淡淡的图片图标在呼吸，最克制。" }
] as const;

export type ImageProgressStyle = (typeof IMAGE_PROGRESS_STYLES)[number]["value"];
export const IMAGE_PROGRESS_STYLE_KEY = "tuantuan-image-progress-style";
export const DEFAULT_IMAGE_PROGRESS_STYLE: ImageProgressStyle = "waterfall";

const listeners = new Set<() => void>();

/** 判断存储值是否为受支持的动画样式。 */
export function isImageProgressStyle(value: unknown): value is ImageProgressStyle {
  return IMAGE_PROGRESS_STYLES.some(style => style.value === value);
}

function readStyle(): ImageProgressStyle {
  const saved = readStorageItem(IMAGE_PROGRESS_STYLE_KEY);
  return isImageProgressStyle(saved) ? saved : DEFAULT_IMAGE_PROGRESS_STYLE;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // 其他标签页修改偏好时同步当前页面。
  const onStorage = (event: StorageEvent) => { if (event.key === IMAGE_PROGRESS_STYLE_KEY || event.key === null) listener(); };
  window.addEventListener("storage", onStorage);
  return () => { listeners.delete(listener); window.removeEventListener("storage", onStorage); };
}

/** 保存偏好到本设备并通知当前页面所有使用者。 */
export function setImageProgressStyle(style: ImageProgressStyle) {
  writeStorageItem(IMAGE_PROGRESS_STYLE_KEY, style);
  listeners.forEach(listener => listener());
}

/** 读取并订阅图片生成中动画样式；偏好保存在当前设备。 */
export function useImageProgressStyle(): ImageProgressStyle {
  return useSyncExternalStore(subscribe, () => readStyle());
}
