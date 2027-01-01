import { useEffect, useRef } from "react";

const surfaces = [
  [-80, 500, 260, 445, 420, 565, 640, 675, 870, 790, 1040, 580, 1260, 640, 1490, 702, 1660, 830, 2000, 600],
  [-80, 545, 240, 465, 410, 660, 650, 755, 880, 850, 1130, 780, 1380, 940, 1610, 1065, 1830, 820, 2000, 735],
  [-80, 860, 180, 925, 360, 735, 620, 820, 860, 890, 1080, 1040, 1370, 1010, 1610, 990, 1830, 920, 2000, 710],
];
const palettes = [
  [["a", .42], ["b", .56], ["c", .14]],
  [["a", .68], ["c", .28], ["b", .38]],
  [["c", .66], ["a", .52], ["b", .36]],
] as const;
const offsets = [0, .55, 1];
const closure = " L 2000 1160 L -80 1160 Z";

function curve(points: number[]) {
  return `M ${points.slice(0, 2).join(" ")} C ${points.slice(2, 8).join(" ")} C ${points.slice(8, 14).join(" ")} C ${points.slice(14).join(" ")}`;
}

/** 绘制登录页的装饰性全屏流体背景，随页面主题变化。 */
export function AuthFlowScene() {
  const artwork = useRef<SVGSVGElement>(null);

  const fixed = new URLSearchParams(window.location.search).get("motion") === "off";

  useEffect(() => {
    if (fixed || !window.matchMedia) return;
    const groups = artwork.current!.querySelectorAll(".auth-wave");
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let previous = 0;
    let elapsed = 0;
    let lastDraw = 0;

    function tick(now: number) {
      elapsed += previous ? Math.min((now - previous) / 1000, .1) : 0;
      previous = now;
      if (now - lastDraw >= 33) {
        surfaces.forEach((surface, index) => {
          const path = curve(surface.map((value, coordinate) => coordinate % 2 === 0 ? value : value +
            Math.sin(elapsed * (.105 + index * .014) + coordinate * .47 + index * 1.8) *
            (index === 0 ? 9 : 13) * Math.sin((coordinate + 2) / 22 * Math.PI)));
          groups[index].children[0].setAttribute("d", path + closure);
        });
        lastDraw = now;
      }
      frame = requestAnimationFrame(tick);
    }

    function syncMotion() {
      cancelAnimationFrame(frame);
      previous = 0;
      if (!fixed && !motion.matches && !document.hidden) frame = requestAnimationFrame(tick);
    }

    syncMotion();
    motion.addEventListener("change", syncMotion);
    document.addEventListener("visibilitychange", syncMotion);
    return () => {
      cancelAnimationFrame(frame);
      motion.removeEventListener("change", syncMotion);
      document.removeEventListener("visibilitychange", syncMotion);
    };
  }, []);

  return (
    <svg ref={artwork} className="auth-artwork" data-motion={fixed ? "off" : undefined} viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      <defs>
        {palettes.map((palette, index) => (
          <linearGradient key={index} id={`auth-wave-${index}`} x2={index === 2 ? 1 : index === 1 ? .8 : .65} y2={index === 2 ? .9 : 1}>
            {palette.map(([tone, opacity], stop) => (
              <stop key={tone} offset={offsets[stop]} stopColor={`var(--auth-wave-${tone})`} stopOpacity={opacity} />
            ))}
          </linearGradient>
        ))}
      </defs>
      {surfaces.map((surface, index) => {
        const path = curve(surface);
        return <g className="auth-wave" key={index}>
          <path d={path + closure} fill={`url(#auth-wave-${index})`} />
        </g>;
      })}
    </svg>
  );
}
