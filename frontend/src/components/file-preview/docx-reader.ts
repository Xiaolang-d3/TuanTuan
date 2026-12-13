/** Read only the subset of OOXML needed for a safe, lightweight document view.
 * No HTML injection, external relationships, macros, or embedded objects. */
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const MAX_FILE = 32 * 1024 * 1024;
const MAX_XML = 4 * 1024 * 1024;
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_TOTAL = 24 * 1024 * 1024;
const fail = () => new Error("无法安全读取此 Word 文档，可下载原件查看。");
function check(condition: unknown): asserts condition { if (!condition) throw fail(); }
function alive(signal: AbortSignal) { if (signal.aborted) throw new DOMException("Aborted", "AbortError"); }

type ZipEntry = { method: number; flags: number; packed: number; size: number; offset: number };
async function openZip(file: Blob, signal: AbortSignal) {
  check(file.size <= MAX_FILE && file.size >= 22);
  const bytes = new Uint8Array(await file.arrayBuffer());
  alive(signal);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65557)) {
    if (view.getUint32(end, true) === 0x06054b50 && end + 22 + view.getUint16(end + 20, true) === bytes.length) break;
    end--;
  }
  check(end >= Math.max(0, bytes.length - 65557));
  check(view.getUint16(end + 4, true) === 0 && view.getUint16(end + 6, true) === 0);
  const count = view.getUint16(end + 10, true), directorySize = view.getUint32(end + 12, true), start = view.getUint32(end + 16, true);
  check(count > 0 && count <= 2048 && count === view.getUint16(end + 8, true) && start + directorySize <= end);
  const entries = new Map<string, ZipEntry>();
  let pos = start;
  for (let i = 0; i < count; i++) {
    check(pos + 46 <= start + directorySize && view.getUint32(pos, true) === 0x02014b50);
    const flags = view.getUint16(pos + 8, true), method = view.getUint16(pos + 10, true);
    const packed = view.getUint32(pos + 20, true), size = view.getUint32(pos + 24, true);
    const n = view.getUint16(pos + 28, true), extra = view.getUint16(pos + 30, true), comment = view.getUint16(pos + 32, true);
    const offset = view.getUint32(pos + 42, true);
    check(pos + 46 + n + extra + comment <= end && view.getUint16(pos + 34, true) === 0);
    const name = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(pos + 46, pos + 46 + n));
    check(!entries.has(name) && !name.startsWith("/") && !name.includes("\\") && !name.split("/").includes(".."));
    entries.set(name, { flags, method, packed, size, offset });
    pos += 46 + n + extra + comment;
  }
  check(pos === start + directorySize);
  let total = 0;
  return {
    has: (name: string) => entries.has(name),
    async read(name: string, limit: number): Promise<Uint8Array<ArrayBuffer>> {
      alive(signal);
      const e = entries.get(name);
      check(e && !(e.flags & 1) && e.size <= limit && total + e.size <= MAX_TOTAL && e.offset + 30 <= start);
      check(view.getUint32(e.offset, true) === 0x04034b50 && view.getUint16(e.offset + 8, true) === e.method && !(view.getUint16(e.offset + 6, true) & 1));
      const n = view.getUint16(e.offset + 26, true), extra = view.getUint16(e.offset + 28, true);
      const data = e.offset + 30 + n + extra;
      check(data <= start && data + e.packed <= start && new TextDecoder().decode(bytes.subarray(e.offset + 30, e.offset + 30 + n)) === name);
      const input = bytes.slice(data, data + e.packed);
      total += e.size;
      if (e.method === 0) { check(input.length === e.size); return input; }
      check(e.method === 8 && typeof DecompressionStream === "function");
      const reader = new Blob([input]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
      const out = new Uint8Array(e.size);
      let written = 0;
      try {
        while (true) {
          alive(signal);
          const { done, value } = await reader.read();
          if (done) break;
          check(written + value.length <= out.length);
          out.set(value, written);
          written += value.length;
        }
        check(written === out.length);
        return out;
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
  };
}
function xml(bytes: Uint8Array) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  check(!/<!\s*(?:DOCTYPE|ENTITY)/i.test(text));
  const parsed = new DOMParser().parseFromString(text, "application/xml");
  check(!parsed.getElementsByTagName("parsererror").length && parsed.getElementsByTagName("*").length <= 60000);
  return parsed;
}
const direct = (el: Element, name: string) => Array.from(el.children).filter(child => child.namespaceURI === W && child.localName === name);
const first = (el: Element | undefined, name: string) => el && direct(el, name)[0];
const val = (el: Element | undefined) => el?.getAttributeNS(W, "val") ?? "";
const on = (el: Element | undefined) => !!el && !["0", "false", "off", "none"].includes(val(el));
export type WordRun = { text?: string; bold?: boolean; italic?: boolean; underline?: boolean; image?: string };
export type WordParagraph = { kind: "paragraph"; runs: WordRun[]; heading?: number; title?: boolean; align?: "center" | "right"; list?: boolean };
export type WordBlock = WordParagraph | { kind: "table"; rows: WordParagraph[][][] };
export type WordDocument = { blocks: WordBlock[]; images: Map<string, Blob> };

export async function readWordDocument(file: Blob, signal: AbortSignal): Promise<WordDocument> {
  const zip = await openZip(file, signal);
  const doc = xml(await zip.read("word/document.xml", MAX_XML));
  check(doc.documentElement.namespaceURI === W);
  const body = doc.getElementsByTagNameNS(W, "body")[0];
  check(body);
  const relationships = new Map<string, string>();
  if (zip.has("word/_rels/document.xml.rels")) {
    const rels = xml(await zip.read("word/_rels/document.xml.rels", MAX_XML));
    for (const item of Array.from(rels.documentElement.children)) {
      const id = item.getAttribute("Id"), target = item.getAttribute("Target") ?? "";
      if (id && item.getAttribute("Type")?.endsWith("/image") && item.getAttribute("TargetMode") !== "External" && /^media\/[a-zA-Z0-9_.-]+\.(?:png|jpe?g|webp|gif)$/i.test(target)) relationships.set(id, `word/${target}`);
    }
  }
  const styles = new Map<string, number>();
  const titles = new Set<string>(["Title"]);
  if (zip.has("word/styles.xml")) {
    const styleDoc = xml(await zip.read("word/styles.xml", MAX_XML));
    for (const style of Array.from(styleDoc.getElementsByTagNameNS(W, "style"))) {
      const id = style.getAttributeNS(W, "styleId");
      const outline = val(first(first(style, "pPr"), "outlineLvl"));
      const name = val(first(style, "name"));
      const named = name.match(/^(?:heading|标题)\s*([1-6])$/i);
      if (id && /^(?:title|标题)$/i.test(name)) titles.add(id);
      if (id && (/^[0-5]$/.test(outline) || named)) styles.set(id, /^[0-5]$/.test(outline) ? Number(outline) + 1 : Number(named![1]));
    }
  }
  const imageIds = new Set<string>();
  function paragraph(el: Element): WordParagraph {
    const props = first(el, "pPr"), style = val(first(props, "pStyle"));
    const named = style.match(/^Heading([1-6])$/i), heading = styles.get(style) ?? (named ? Number(named[1]) : undefined);
    const jc = val(first(props, "jc"));
    const runs: WordRun[] = [];
    // Only runs in this paragraph (not nested shapes or text boxes).
    const runNodes = Array.from(el.children).flatMap(child => child.namespaceURI !== W ? [] : child.localName === "r" ? [child] : ["hyperlink", "ins"].includes(child.localName) ? direct(child, "r") : []);
    for (const run of runNodes) {
      const rPr = first(run, "rPr");
      const text = Array.from(run.children).map(child => child.namespaceURI !== W ? "" : child.localName === "t" ? child.textContent ?? "" : child.localName === "tab" ? "\t" : child.localName === "br" || child.localName === "cr" ? "\n" : "").join("");
      if (text) runs.push({ text, bold: on(first(rPr, "b")), italic: on(first(rPr, "i")), underline: on(first(rPr, "u")) });
      for (const drawing of direct(run, "drawing")) for (const blip of Array.from(drawing.getElementsByTagNameNS(A, "blip"))) {
        const id = blip.getAttributeNS(R, "embed");
        if (id && relationships.has(id) && (imageIds.has(id) || imageIds.size < 24)) { imageIds.add(id); runs.push({ image: id }); }
      }
    }
    return { kind: "paragraph", runs, heading, title: titles.has(style), align: jc === "center" || jc === "right" ? jc : undefined, list: Boolean(first(props, "numPr")) };
  }
  const blocks: WordBlock[] = [];
  for (const child of Array.from(body.children)) {
    alive(signal);
    if (child.namespaceURI !== W) continue;
    if (child.localName === "p") blocks.push(paragraph(child));
    if (child.localName === "tbl") blocks.push({ kind: "table", rows: direct(child, "tr").map(row => direct(row, "tc").map(cell => direct(cell, "p").map(paragraph))) });
  }
  const images = new Map<string, Blob>();
  const cached = new Map<string, Blob>();
  for (const id of imageIds) {
    const path = relationships.get(id)!;
    if (!zip.has(path)) continue;
    if (!cached.has(path)) {
      const data = await zip.read(path, MAX_IMAGE);
      const ext = path.split(".").at(-1)!.toLowerCase();
      cached.set(path, new Blob([data], { type: `image/${ext === "jpg" ? "jpeg" : ext}` }));
    }
    images.set(id, cached.get(path)!);
  }
  alive(signal);
  return { blocks, images };
}
