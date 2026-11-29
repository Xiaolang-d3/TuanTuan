import { useEffect, useRef, useState } from "react";
import robot from "./auth-orbit-robot.webp";
import { AuthPedestal } from "./AuthScene";
import "./auth-login-mascot.css";

const faces = {
  idle: ["M -31 10 C -24 -25 20 -25 31 10", "M -27 9 C -21 -22 18 -22 27 9", "M -11 0 Q 0 10 11 0"],
  attentive: ["M 0 -11 C 0 -11 0 0 0 12", "M 0 -10 C 0 -10 0 0 0 11", "M -8 0 Q 0 7 8 0"],
  private: ["M -26 -4 C -15 12 15 12 26 -4", "M -23 -4 C -13 11 13 11 23 -4", "M -9 0 Q 0 5 9 0"],
  concerned: ["M -25 1 C -12 -17 12 -7 25 8", "M -22 8 C -10 -7 10 -17 22 1", "M -9 4 Q 0 -5 9 4"],
  cheerful: ["M -31 12 C -25 -30 20 -30 31 12", "M -27 10 C -22 -27 18 -27 27 10", "M -14 0 Q 0 16 14 0"],
  wink: ["M -30 10 C -24 -26 20 -26 30 10", "M -23 0 C -12 0 12 0 23 0", "M -12 0 Q 0 12 12 0"],
  thinking: ["M 0 -10 C 0 -10 0 -4 0 7", "M 0 -13 C 0 -13 0 -3 0 10", "M -6 1 Q 0 1 6 1"],
} as const;

type Expression = keyof typeof faces;
type SubmitReaction = { expression: "concerned" | "cheerful" };
const focusTarget = "#auth-email, #auth-password, #auth-password-confirm, .auth-show-password";
const clamp = (value: number) => Math.max(-1, Math.min(1, value));

/** 登录页吉祥物。提交反馈来自实际邮箱和密码校验。 */
export function AuthLoginMascot({ reaction }: { reaction: SubmitReaction | null }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const reactToSubmit = useRef<(expression: SubmitReaction["expression"]) => void>(() => {});
  const [expression, setExpression] = useState<Expression>("idle");
  const [leftEye, rightEye, mouth] = faces[expression];

  useEffect(() => {
    const stage = stageRef.current;
    const gate = stage?.closest<HTMLElement>(".auth-gate");
    if (!stage || !gate || typeof window.matchMedia !== "function") return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const tracking = matchMedia("(min-width: 861px) and (hover: hover) and (pointer: fine)");
    let current: Expression = "idle";
    let reactionTimer = 0;
    let blinkTimer = 0;
    let blinkEnd = 0;
    let gazeFrame = 0;
    let focusFrame = 0;

    const setGaze = (x = 0, y = 0, attentive = false) => {
      stage.style.setProperty("--gaze-x", `${attentive ? 8 : x * 10}px`);
      stage.style.setProperty("--gaze-y", `${attentive ? 1 : y * 6}px`);
      stage.style.setProperty("--px", `${x * 12}px`);
      stage.style.setProperty("--py", `${y * 7}px`);
      stage.style.setProperty("--rx", `${x * 1.8}deg`);
    };
    const show = (next: Expression) => {
      cancelAnimationFrame(gazeFrame);
      current = next;
      setExpression(next);
      stage.dataset.blink = "false";
      setGaze(0, 0, next === "attentive" && !reduced.matches);
    };
    const syncFocus = () => {
      if (reactionTimer) return;
      const target = document.activeElement;
      if (target?.matches("#auth-email")) show("attentive");
      else show(target?.matches(focusTarget) ? "private" : "idle");
    };
    const moment = (next: Expression, duration: number, after = syncFocus) => {
      window.clearTimeout(reactionTimer);
      show(next);
      reactionTimer = window.setTimeout(() => {
        reactionTimer = 0;
        after();
      }, duration);
    };
    reactToSubmit.current = next => moment(next, 1800);

    const onFocus = (event: FocusEvent) => {
      if (!(event.target instanceof Element) || !event.target.matches(focusTarget)) return;
      window.clearTimeout(reactionTimer);
      reactionTimer = 0;
      syncFocus();
    };
    const onBlur = (event: FocusEvent) => {
      if (!(event.target instanceof Element) || !event.target.matches(focusTarget)) return;
      cancelAnimationFrame(focusFrame);
      focusFrame = requestAnimationFrame(syncFocus);
    };
    const onClick = (event: MouseEvent) => {
      const button = event.target instanceof Element ? event.target.closest("button") : null;
      if (button?.matches(".tt-mascot-hit")) moment("wink", 650, () => moment("cheerful", 1000));
      else if (button?.closest(".auth-mode-buttons, .auth-mode-switch")) moment("cheerful", 1300);
      else if (button?.matches(".auth-qq-button")) moment("thinking", 1100);
      else if (button?.matches(".auth-theme-toggle")) moment("cheerful", 850);
    };
    const onPointerMove = ({ clientX, clientY }: PointerEvent) => {
      // 密码输入及反馈表情期间保持视线，避免跟随指针。
      if (!tracking.matches || reduced.matches || (current !== "idle" && current !== "attentive" && current !== "thinking")) return;
      cancelAnimationFrame(gazeFrame);
      gazeFrame = requestAnimationFrame(() => {
        const bounds = stage.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return;
        setGaze(
          clamp((clientX - bounds.left - bounds.width * .57) / (bounds.width * .8)),
          clamp((clientY - bounds.top - bounds.height * .36) / (bounds.height * .8)),
        );
      });
    };
    const resetPointer = () => {
      cancelAnimationFrame(gazeFrame);
      if (reactionTimer) setGaze();
      else syncFocus();
    };
    const scheduleBlink = () => {
      window.clearTimeout(blinkTimer);
      if (document.hidden || reduced.matches) return;
      blinkTimer = window.setTimeout(() => {
        if (current !== "private" && current !== "wink" && current !== "concerned") {
          stage.dataset.blink = "true";
          blinkEnd = window.setTimeout(() => { stage.dataset.blink = "false"; }, 145);
        }
        scheduleBlink();
      }, 3600 + Math.random() * 2400);
    };
    const updateMotion = () => {
      stage.dataset.paused = String(document.hidden);
      window.clearTimeout(blinkEnd);
      stage.dataset.blink = "false";
      resetPointer();
      scheduleBlink();
    };

    gate.addEventListener("focusin", onFocus);
    gate.addEventListener("focusout", onBlur);
    gate.addEventListener("click", onClick);
    gate.addEventListener("pointermove", onPointerMove, { passive: true });
    gate.addEventListener("pointerleave", resetPointer);
    document.addEventListener("visibilitychange", updateMotion);
    reduced.addEventListener("change", updateMotion);
    tracking.addEventListener("change", resetPointer);
    updateMotion();
    return () => {
      gate.removeEventListener("focusin", onFocus);
      gate.removeEventListener("focusout", onBlur);
      gate.removeEventListener("click", onClick);
      gate.removeEventListener("pointermove", onPointerMove);
      gate.removeEventListener("pointerleave", resetPointer);
      document.removeEventListener("visibilitychange", updateMotion);
      reduced.removeEventListener("change", updateMotion);
      tracking.removeEventListener("change", resetPointer);
      window.clearTimeout(reactionTimer);
      window.clearTimeout(blinkTimer);
      window.clearTimeout(blinkEnd);
      cancelAnimationFrame(focusFrame);
      cancelAnimationFrame(gazeFrame);
      reactToSubmit.current = () => {};
    };
  }, []);

  useEffect(() => {
    if (reaction) reactToSubmit.current(reaction.expression);
  }, [reaction]);

  return (
    <div className="auth-artwork">
      <div className="tt-stage" ref={stageRef} data-state={expression}>
        <AuthPedestal />
        <div className="tt-robot-track" aria-hidden="true">
          <div className="tt-avatar">
            <img className="tt-robot" src={robot} width="562" height="728" alt="" draggable={false} />
            <svg className="tt-face" viewBox="0 0 562 728" aria-hidden="true">
              <defs>
                <linearGradient id="tt-eye-gradient" gradientUnits="userSpaceOnUse" x1="0" y1="-25" x2="0" y2="20">
                  <stop stopColor="var(--eye-top)" />
                  <stop offset="1" stopColor="var(--eye-bottom)" />
                </linearGradient>
                <filter id="tt-soft-light" filterUnits="userSpaceOnUse" x="-70" y="-65" width="140" height="130">
                  <feGaussianBlur stdDeviation="5" />
                </filter>
              </defs>
              <g className="tt-expression">
                <g transform="translate(265 276) rotate(-9)">
                  <g className="tt-eye-motion">
                    <path className="tt-eye-bloom" d={leftEye} />
                    <path className="tt-eye-stroke" d={leftEye} />
                  </g>
                </g>
                <g transform="translate(381 257) rotate(-9)">
                  <g className="tt-eye-motion tt-eye-right">
                    <path className="tt-eye-bloom" d={rightEye} />
                    <path className="tt-eye-stroke" d={rightEye} />
                  </g>
                </g>
                <g className="tt-mouth" transform="translate(328 316) rotate(-9)"><path d={mouth} /></g>
              </g>
            </svg>
          </div>
        </div>
        <button className="tt-mascot-hit" type="button" aria-label="和团团打招呼" title="和团团打招呼" />
      </div>
    </div>
  );
}
