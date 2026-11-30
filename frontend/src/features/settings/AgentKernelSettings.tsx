import { Bot, CircleAlert } from "lucide-react";
import "./agent-kernel-settings.css";

export type KernelChoice = {
  id: "tuantuan" | "dsh";
  name: string;
  available: boolean;
  reason: string;
};

type Props = {
  choices: KernelChoice[];
  defaultKernel: "tuantuan" | "dsh";
  busy: boolean;
  onChange: (kernel: "tuantuan" | "dsh") => void;
};

export function AgentKernelSettings({ choices, defaultKernel, busy, onChange }: Props) {
  const current = choices.find((choice) => choice.id === defaultKernel);
  const displayedKernel = current?.id ?? choices[0]?.id ?? "";

  return (
    <section className="settings-card agent-kernel-settings" aria-labelledby="agent-kernel-settings-title">
      <div className="agent-kernel-settings-heading">
        <span aria-hidden="true"><Bot size={18} /></span>
        <div>
          <h3 id="agent-kernel-settings-title">Agent 内核</h3>
          <p>设置新建对话的默认执行内核；已有对话会保持自己的内核和上下文。</p>
        </div>
      </div>
      <label htmlFor="default-agent-kernel">
        <span id="default-agent-kernel-label">新对话默认内核</span>
        <select
          id="default-agent-kernel"
          aria-labelledby="default-agent-kernel-label"
          value={displayedKernel}
          disabled={busy || choices.length === 0}
          onChange={(event) => onChange(event.target.value as "tuantuan" | "dsh")}
        >
          {choices.length === 0 && <option value="">正在读取可用内核</option>}
          {choices.map((choice) => (
            <option key={choice.id} value={choice.id} disabled={!choice.available}>
              {choice.name}{choice.available ? "" : "（" + choice.reason + "）"}
            </option>
          ))}
        </select>
      </label>
      {current?.available === false && (
        <p className="agent-kernel-settings-warning" role="status"><CircleAlert size={14} />当前默认内核暂不可用；新对话会先使用团团内核。</p>
      )}
    </section>
  );
}
