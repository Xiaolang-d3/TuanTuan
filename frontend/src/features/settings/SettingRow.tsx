import { useId, type ReactNode } from "react";

/**
 * 一组设置行：小标题加一块分隔线面板，所有设置分区共用。
 * @param props.description 小标题下方的一句说明。
 * @param props.actions 小标题右侧的分组级操作。
 */
export function SettingsGroup({ title, description, actions, children }: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="settings-group" aria-labelledby={id}>
      <header className="settings-group-header">
        <div>
          <h2 id={id}>{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {actions}
      </header>
      <div className="settings-group-panel">{children}</div>
    </section>
  );
}

/**
 * 单个设置项：左侧名称与说明，右侧控件。
 * @param props.controlId 传入时把名称作为该控件的 `<label>`，否则名称只作为文本。
 */
export function SettingRow({ title, description, controlId, children }: {
  title: string;
  description?: ReactNode;
  controlId?: string;
  children: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div className="setting-row-copy">
        {controlId ? <label htmlFor={controlId}>{title}</label> : <strong>{title}</strong>}
        {description ? <p>{description}</p> : null}
      </div>
      <div className="setting-row-control">{children}</div>
    </div>
  );
}

/** 分段单选：用原生单选按钮实现，方向键切换、读屏按单选组播报。 */
export function SegmentedControl<Value extends string>({ label, name, value, options, disabled, onChange }: {
  label: string;
  name: string;
  value: Value;
  options: readonly { value: Value; label: string }[];
  disabled?: boolean;
  onChange: (value: Value) => void;
}) {
  return (
    <div className="settings-segmented" role="radiogroup" aria-label={label} aria-disabled={disabled || undefined}>
      {options.map((option) => (
        <label key={option.value}>
          <input type="radio" name={name} value={option.value} checked={value === option.value} disabled={disabled} onChange={() => onChange(option.value)} />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  );
}
