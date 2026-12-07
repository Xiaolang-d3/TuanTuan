import { Fragment } from "react";
import "./public-site-footer.css";

type PublicSiteLink = { href: string; label: string; external?: boolean };

/** 渲染公共页面的辅助链接，可放在页脚或表单卡片中。 */
export function PublicSiteLinks({ links, label }: { links: PublicSiteLink[]; label: string }) {
  return (
    <nav className="public-site-footer-nav" aria-label={label}>
      <ul className="public-site-footer-links" role="list">
        {links.map(({ href, label, external }, index) => (
          <Fragment key={href}>
            {index > 0 && <li aria-hidden="true">·</li>}
            <li>
              <a href={href} target={external ? "_blank" : undefined} rel={external ? "noopener noreferrer" : undefined}>{label}</a>
            </li>
          </Fragment>
        ))}
      </ul>
    </nav>
  );
}

/** 渲染公共页脚，正式域名下包含备案链接。 */
export function PublicSiteFooter({ links = [] }: { links?: PublicSiteLink[] }) {
  const showIcp = window.location.hostname === "xiaocheng.online";
  if (!links.length && !showIcp) return null;
  return (
    <footer className="public-site-footer" role="contentinfo" aria-label="网站页脚">
      {links.length > 0 && <PublicSiteLinks links={links} label="页脚导航" />}
      {showIcp && (
        <a className="public-site-footer-icp" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">
          鄂ICP备2026067631号-1
        </a>
      )}
    </footer>
  );
}
