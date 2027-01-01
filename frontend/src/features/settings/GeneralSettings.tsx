import { ChevronRight, CircleAlert } from "lucide-react";
import { WebSearchSettingsDialog } from "../../components/WebSearchSettingsDialog";
import { appRouteHash } from "../../routing";
import { useTheme } from "../appearance/ThemeProvider";
import { ImageGenerationProgress } from "../chat/ImageGenerationProgress";
import type { WebSearchSettings } from "../chat/types";
import { IMAGE_PROGRESS_STYLES, isImageProgressStyle, setImageProgressStyle, useImageProgressStyle } from "../personalization/imageProgressStyle";
import { SegmentedControl, SettingRow, SettingsGroup } from "./SettingRow";

/** 可选的新对话执行内核，来自 `/agent/kernels`。 */
export type KernelChoice = {
  id: "tuantuan" | "dsh";
  name: string;
  available: boolean;
  reason: string;
};

const themes = [{ value: "light", label: "浅色" }, { value: "dark", label: "深色" }] as const;
const searchModes = [{ value: "off", label: "关闭" }, { value: "auto", label: "智能" }, { value: "required", label: "强制" }] as const;

type Props = {
  webSearch: WebSearchSettings;
  kernel: { choices: KernelChoice[]; value: KernelChoice["id"]; busy: boolean; ready: boolean; onChange: (kernel: KernelChoice["id"]) => void };
  modelName?: string;
  apiKeyConfigured?: boolean;
  memoryEnabled?: boolean;
};

/** 通用分区：集中放置修改后立即生效的常用设置，其余分区只在这里显示状态和入口。 */
export function GeneralSettings({ webSearch, kernel, modelName, apiKeyConfigured, memoryEnabled }: Props) {
  const { preference, setPreference } = useTheme();
  const progressStyle = useImageProgressStyle();
  const searchMode = webSearch.enabled ? webSearch.options?.strategy ?? "auto" : "off";
  const searchDisabled = !webSearch.capabilities?.enabled;
  // 已保存的内核不在可用目录中时，下拉框先显示目录首项，与新对话的实际回退一致。
  const kernelValue = kernel.choices.find((choice) => choice.id === kernel.value)?.id ?? kernel.choices[0]?.id ?? "";
  const kernelUnavailable = kernel.choices.find((choice) => choice.id === kernel.value)?.available === false;
  return (
    <div className="general-settings">
      <SettingsGroup title="外观">
        <SettingRow title="主题" description="统一应用到首页、文件库、AI 工作区和设置，保存在当前设备。">
          <SegmentedControl label="主题" name="app-theme" value={preference} options={themes} onChange={setPreference} />
        </SettingRow>
        <SettingRow title="图片生成动画" description="在对话里生成或编辑图片时，结果出来之前显示的动画。" controlId="image-progress-style">
          <span className="general-progress-preview" aria-hidden="true"><ImageGenerationProgress variant={progressStyle} /></span>
          <select id="image-progress-style" value={progressStyle} onChange={(event) => { if (isImageProgressStyle(event.target.value)) setImageProgressStyle(event.target.value); }}>
            {IMAGE_PROGRESS_STYLES.map((style) => <option key={style.value} value={style.value}>{style.title}</option>)}
          </select>
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup title="对话">
        <SettingRow
          title="联网搜索"
          description={searchDisabled ? "联网搜索服务未启用。" : "首页与新对话的默认方式。当前对话可在输入框里单独调整。"}
        >
          <SegmentedControl
            label="联网搜索"
            name="web-search-mode"
            value={searchMode}
            options={searchModes}
            disabled={searchDisabled}
            onChange={(mode) => webSearch.onChange({
              ...(webSearch.options ?? { version: 1, topic: "auto", source_preference: "none" }),
              enabled: mode !== "off",
              strategy: mode === "required" ? "required" : "auto"
            })}
          />
          <WebSearchSettingsDialog settings={webSearch} />
        </SettingRow>
        <SettingRow
          title="新对话默认内核"
          description={kernelUnavailable
            ? <span className="setting-row-warning" role="status"><CircleAlert size={13} aria-hidden="true" />当前默认内核暂不可用；新对话会先使用团团内核。</span>
            : "已有对话保持自己的内核和上下文。"}
          controlId="default-agent-kernel"
        >
          <select
            id="default-agent-kernel"
            value={kernelValue}
            disabled={!kernel.ready || kernel.busy || kernel.choices.length === 0}
            onChange={(event) => kernel.onChange(event.target.value as KernelChoice["id"])}
          >
            {kernel.choices.length === 0 && <option value="">正在读取可用内核</option>}
            {kernel.choices.map((choice) => (
              <option key={choice.id} value={choice.id} disabled={!choice.available}>
                {choice.name}{choice.available ? "" : `（${choice.reason}）`}
              </option>
            ))}
          </select>
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup title="快捷入口">
        <a className="setting-link-row" href={appRouteHash({ section: "settings", page: "model" })}>
          <span className="setting-row-copy">
            <strong>默认模型</strong>
            <p>{modelName?.trim() || "尚未设置模型"} · {apiKeyConfigured ? "密钥已配置" : "待配置密钥"}</p>
          </span>
          <span className="setting-link-action">管理<ChevronRight size={15} aria-hidden="true" /></span>
        </a>
        <a className="setting-link-row" href={appRouteHash({ section: "settings", page: "memory" })}>
          <span className="setting-row-copy">
            <strong>跨会话记忆</strong>
            <p>{memoryEnabled === undefined ? "正在读取…" : memoryEnabled ? "已开启，仅保存在本机" : "已关闭"}</p>
          </span>
          <span className="setting-link-action">管理<ChevronRight size={15} aria-hidden="true" /></span>
        </a>
      </SettingsGroup>
    </div>
  );
}
