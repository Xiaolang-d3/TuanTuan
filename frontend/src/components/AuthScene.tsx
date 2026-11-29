/** 登录页的主题场景和地面倒影。 */
export function AuthScene() {
  return (
    <svg className="final-scene" viewBox="0 0 1648 928" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="scene-bg" x1="0" y1="0" x2="1" y2=".82">
          <stop stopColor="var(--scene-a)" />
          <stop offset=".55" stopColor="var(--scene-b)" />
          <stop offset="1" stopColor="var(--scene-c)" />
        </linearGradient>
        <linearGradient id="scene-main" x1=".15" y1=".05" x2=".75" y2="1">
          <stop stopColor="var(--curve-a)" />
          <stop offset=".55" stopColor="var(--curve-b)" />
          <stop offset="1" stopColor="var(--curve-c)" />
        </linearGradient>
        <linearGradient id="scene-top" x1="0" y1="0" x2=".9" y2="1">
          <stop stopColor="var(--top-a)" />
          <stop offset="1" stopColor="var(--top-b)" />
        </linearGradient>
        <linearGradient id="scene-floor" x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="var(--floor-a)" />
          <stop offset="1" stopColor="var(--floor-b)" />
        </linearGradient>
        <linearGradient id="scene-line" x1="0" y1="1" x2="1" y2="0">
          <stop stopColor="var(--line-a)" stopOpacity=".35" />
          <stop offset=".28" stopColor="var(--line-b)" stopOpacity=".95" />
          <stop offset=".66" stopColor="var(--line-a)" stopOpacity=".5" />
          <stop offset="1" stopColor="var(--line-b)" stopOpacity=".15" />
        </linearGradient>
        <radialGradient id="scene-reflect" cx=".5" cy=".5" r=".5">
          <stop stopColor="var(--reflect)" stopOpacity=".37" />
          <stop offset="1" stopColor="var(--reflect)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="scene-halo">
          <stop stopColor="var(--halo)" stopOpacity=".28" />
          <stop offset="1" stopColor="var(--halo)" stopOpacity="0" />
        </radialGradient>
        <filter id="scene-soft" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="9" />
        </filter>
        <linearGradient id="rim-reflection" x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="var(--base-glow)" stopOpacity=".29" />
          <stop offset="1" stopColor="var(--base-glow)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="card-reflection" x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="var(--line-b)" stopOpacity=".15" />
          <stop offset="1" stopColor="var(--line-b)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width="1648" height="928" fill="url(#scene-bg)" />
      <path d="M607 0H1648V383C1332 573 958 723 579 724C303 727 30 621 25 409C21 254 304 115 607 0Z" fill="url(#scene-main)" />
      <path d="M0 0H607C372 94 132 207 0 309Z" fill="url(#scene-top)" />
      <path className="scene-glow" d="M0 309C147 194 375 94 607 0M607 0C298 115 21 254 25 409C30 621 303 727 579 724C958 723 1332 573 1648 383M0 659C234 729 591 743 855 682" fill="none" stroke="var(--line-b)" strokeWidth="7" filter="url(#scene-soft)" opacity="var(--glow-opacity)" />
      <path d="M0 309C147 194 375 94 607 0M607 0C298 115 21 254 25 409C30 621 303 727 579 724C958 723 1332 573 1648 383M0 659C234 729 591 743 855 682" fill="none" stroke="url(#scene-line)" strokeWidth="2.3" />
      <ellipse cx="495" cy="430" rx="420" ry="360" fill="url(#scene-halo)" />
      <path d="M0 744C360 721 628 731 851 731C1157 731 1390 735 1648 753V928H0Z" fill="url(#scene-floor)" />
      <ellipse cx="500" cy="845" rx="375" ry="170" fill="url(#scene-reflect)" />
      <ellipse cx="1190" cy="850" rx="405" ry="135" fill="url(#scene-reflect)" opacity=".6" />
      <path className="final-floor-reflection" d="M264 825Q500 855 751 825L770 928H246Z" fill="url(#rim-reflection)" filter="url(#scene-soft)" />
      <path className="final-floor-reflection" d="M900 815Q1190 824 1480 815L1521 928H860Z" fill="url(#card-reflection)" filter="url(#scene-soft)" />
    </svg>
  );
}

/** 登录页标志。 */
export function AuthBrandIcon() {
  return (
    <svg className="final-brand-icon" viewBox="0 0 52 52" aria-hidden="true">
      <defs>
        <linearGradient id="brand-blue" x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#57cfff" />
          <stop offset="1" stopColor="#0866f7" />
        </linearGradient>
      </defs>
      <circle cx="26" cy="5.8" r="4.2" fill="url(#brand-blue)" />
      <rect x="2" y="13" width="48" height="37" rx="20" fill="url(#brand-blue)" />
      <rect x="10" y="21" width="32" height="21" rx="11" fill="#effaff" />
      <circle cx="20" cy="31.5" r="3.3" fill="#0879fb" />
      <circle cx="32" cy="31.5" r="3.3" fill="#0879fb" />
    </svg>
  );
}

/** 吉祥物下方的玻璃底座。 */
export function AuthPedestal() {
  return (
    <svg className="tt-pedestal" viewBox="0 0 562 728" aria-hidden="true">
      <defs>
        <linearGradient id="tt-base-metal" x1="0" x2="1" y1="0" y2="0">
          <stop stopColor="var(--base-metal-edge)" />
          <stop offset=".13" stopColor="var(--base-metal-bright)" />
          <stop offset=".43" stopColor="var(--base-metal-mid)" />
          <stop offset=".74" stopColor="var(--base-metal-bright)" />
          <stop offset="1" stopColor="var(--base-metal-edge)" />
        </linearGradient>
        <linearGradient id="tt-base-top" x1="0" x2=".78" y1="0" y2="1">
          <stop stopColor="var(--base-top-light)" />
          <stop offset=".48" stopColor="var(--base-top-mid)" />
          <stop offset="1" stopColor="var(--base-top-dark)" />
        </linearGradient>
        <radialGradient id="tt-base-shadow">
          <stop stopColor="var(--base-contact)" stopOpacity=".42" />
          <stop offset="1" stopColor="var(--base-contact)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="tt-base-reflection" cx=".37" cy=".25" r=".76">
          <stop stopColor="#fff" stopOpacity=".18" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="281" cy="689" rx="226" ry="25" fill="url(#tt-base-shadow)" />
      <path d="M68 649 C68 680 494 680 494 649 L494 671 C494 704 68 704 68 671 Z" fill="url(#tt-base-metal)" stroke="var(--base-edge)" strokeWidth=".9" />
      <ellipse cx="281" cy="649" rx="213" ry="28" fill="url(#tt-base-top)" stroke="var(--base-rim)" strokeWidth="1.1" />
      <ellipse cx="281" cy="647" rx="198" ry="23" fill="url(#tt-base-reflection)" stroke="var(--base-inset)" strokeWidth=".7" />
      <path d="M69 671 C82 702 480 702 493 671" fill="none" stroke="var(--base-edge)" strokeWidth=".7" opacity=".55" />
      <ellipse className="final-base-halo" cx="281" cy="652" rx="91" ry="11" />
      <path className="final-base-light" d="M69 673 C82 704 480 704 493 673" fill="none" />
    </svg>
  );
}
