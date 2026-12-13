/** 仅在手动运行的独立沙箱中执行，无宿主引用或凭据。 */
export const previewRelay = String.raw`<script>
(() => {
  const report = data => parent.postMessage(data, "*");
  const format = value => {
    try { return (typeof value === "object" ? JSON.stringify(value) : String(value))?.slice(0, 500) ?? ""; }
    catch { return "[无法序列化]"; }
  };
  for (const level of ["log","info","warn","error"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      report({kind:"studio-log", level, message:args.slice(0, 8).map(format).join(" ")});
    };
  }
  addEventListener("error", e => report({kind:"studio-error", message:e.message, line:e.lineno, file:e.filename}));
  addEventListener("unhandledrejection", e => report({kind:"studio-log",level:"error",message:format(e.reason)}));
  let picking = false;
  const marker = document.createElement("div");
  marker.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #3984ff;background:#438aff1f;box-sizing:border-box;border-radius:4px";
  addEventListener("message", e => {
    if (e.source !== parent || e.data?.kind !== "studio-pick") return;
    picking = e.data.enabled;
    marker.remove();
  });
  addEventListener("pointermove", e => {
    if (!picking) return;
    const r = e.target.getBoundingClientRect();
    Object.assign(marker.style,{left:r.left+"px",top:r.top+"px",width:r.width+"px",height:r.height+"px"});
    document.body.append(marker);
  }, true);
  addEventListener("click", e => {
    if (!picking) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    picking = false;
    marker.remove();
    const node = e.target;
    const tag = node.localName;
    const selector = tag + (node.id ? "#" + CSS.escape(node.id) : Array.from(node.classList).map(s => "." + CSS.escape(s)).join(""));
    report({kind:"studio-element", selector:selector.slice(0,120), text:node.textContent.trim().slice(0,80), tag, index:Array.from(document.getElementsByTagName(tag)).indexOf(node)});
  }, true);
})();
</script>`;
