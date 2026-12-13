import type { WebSource } from "./ChatMarkdown";

// 只识别已知站点的详情路径。搜索页、店铺和短链不代表具体商品。
/** 根据来源网址和标题提供展示分类，不代表对网页内容的核验。 */
export function webSourceLabel(source: WebSource) {
  const url = new URL(source.url);
  if (url.username || url.password) return "网页";
  const { hostname, pathname, searchParams } = url;
  const item = /^\d+$/.test(searchParams.get("id") ?? "");
  if ((hostname === "item.jd.com" && /^\/\d+\.html$/.test(pathname))
    || (hostname === "item.m.jd.com" && /^\/product\/\d+\.html$/.test(pathname))
    || (item && pathname === "/item.htm" && ["item.taobao.com", "detail.tmall.com"].includes(hostname))) return "商品详情";
  if (/评测|测评|实测|横评|\breviews?\b/i.test(source.title)) return "评测";
  // 不能根据标题自称“官网”授予官方标记。
  if (/(^|\.)gov\.cn$/.test(hostname) || /^(?:www\.)?(?:tencent\.com|sketchup\.com|apple\.com|mi\.com|huawei\.com|microsoft\.com|adobe\.com|autodesk\.com|openai\.com|anthropic\.com)$/.test(hostname)) return "官方网站";
  return "网页";
}
