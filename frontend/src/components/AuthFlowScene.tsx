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
            (index === 0 ? 16 : 22) * Math.sin((coordinate + 2) / 22 * Math.PI)));
          groups[index].children[0].setAttribute("d", path + closure);
          groups[index].children[1].setAttribute("d", path);
          groups[index].children[2].setAttribute("d", path);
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
        <radialGradient id="auth-orb-primary" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="var(--auth-orb-primary)" stopOpacity=".55" />
          <stop offset="65%" stopColor="var(--auth-orb-primary)" stopOpacity=".16" />
          <stop offset="100%" stopColor="var(--auth-orb-primary)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="auth-orb-secondary" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="var(--auth-orb-secondary)" stopOpacity=".42" />
          <stop offset="65%" stopColor="var(--auth-orb-secondary)" stopOpacity=".12" />
          <stop offset="100%" stopColor="var(--auth-orb-secondary)" stopOpacity="0" />
        </radialGradient>
        <filter id="auth-wave-glow" x="-20%" y="-80%" width="140%" height="260%"><feGaussianBlur stdDeviation="12" /></filter>
      </defs>
      <ellipse className="auth-ambient-orb auth-ambient-orb-primary" cx="460" cy="340" rx="540" ry="420" fill="url(#auth-orb-primary)" />
      <ellipse className="auth-ambient-orb auth-ambient-orb-secondary" cx="1480" cy="240" rx="480" ry="380" fill="url(#auth-orb-secondary)" />
      {surfaces.map((surface, index) => {
        const path = curve(surface);
        return <g className="auth-wave" key={index}>
          <path d={path + closure} fill={`url(#auth-wave-${index})`} />
          <path d={path} className="auth-wave-glow" fill="none" strokeWidth="13" filter="url(#auth-wave-glow)" />
          <path d={path} className="auth-wave-line" fill="none" strokeWidth="1.7" />
        </g>;
      })}
      <g className="auth-particles">
        {Array.from({ length: 22 }, (_, index) => (
          <circle key={index} cx={1920 * ((index * .618034 + .13) % 1)} cy={1080 * (.43 + ((index * .381966 + .17) % 1) * .5)}
            r={.6 + (index % 5) * .24} style={{ animationDelay: `${index * -1.7}s` }} />
        ))}
      </g>
    </svg>
  );
}
