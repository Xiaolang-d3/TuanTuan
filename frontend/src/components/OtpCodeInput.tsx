import { useState, type RefObject } from "react";
import "./otp-code-input.css";

type OtpCodeInputProps = {
  id: string;
  value: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
  ariaLabel?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  onChange: (nextValue: string) => void;
};

/**
 * 6 格视觉验证码输入框：底层保持单个原生 input，兼容屏幕阅读器、一次性验证码自动填充和整串粘贴。
 */
export function OtpCodeInput({
  id,
  value,
  disabled = false,
  invalid = false,
  describedBy,
  placeholder = "请输入 6 位验证码",
  ariaLabel,
  inputRef,
  onChange,
}: OtpCodeInputProps) {
  const [focused, setFocused] = useState(false);
  const digits = value.replace(/\D+/g, "").slice(0, 6);
  const activeIndex = Math.min(digits.length, 5);

  return (
    <span className="otp-code-field">
      <span className="otp-code-boxes" aria-hidden="true">
        {Array.from({ length: 6 }, (_, index) => {
          const char = digits[index] ?? "";
          const isActive = focused && !disabled && index === activeIndex;
          return (
            <span
              key={index}
              className={`otp-code-slot${char ? " is-filled" : ""}${isActive ? " is-active" : ""}${invalid ? " is-invalid" : ""}`}
            >
              {char || (focused && index === activeIndex ? <span className="otp-code-caret" /> : null)}
            </span>
          );
        })}
      </span>
      <input
        id={id}
        ref={inputRef}
        className="otp-code-native"
        type="text"
        name="code"
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(event) => {
          const raw = event.target.value;
          const cleaned = raw.replace(/\D+/g, "").slice(0, 6);
          onChange(cleaned || (raw.trim() === "" ? "" : raw.slice(0, 6)));
        }}
      />
    </span>
  );
}
