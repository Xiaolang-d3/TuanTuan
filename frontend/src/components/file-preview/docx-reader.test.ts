import { describe, expect, it } from "vitest";
import { readWordDocument } from "./docx-reader";

// Build a small stored ZIP in memory; no network, native decompressor, or files needed.
function storedZip(parts: Record<string, string>, declaredSize?: number): Blob {
  const encoder = new TextEncoder(), entries: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(parts)) {
    const key = encoder.encode(name), bytes = encoder.encode(value);
    const local = new Uint8Array(30 + key.length + bytes.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint32(18, bytes.length, true); lv.setUint32(22, bytes.length, true); lv.setUint16(26, key.length, true);
    local.set(key, 30); local.set(bytes, 30 + key.length); entries.push(local);
    const dir = new Uint8Array(46 + key.length), dv = new DataView(dir.buffer);
    dv.setUint32(0, 0x02014b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 20, true); dv.setUint32(20, bytes.length, true); dv.setUint32(24, declaredSize ?? bytes.length, true); dv.setUint16(28, key.length, true); dv.setUint32(42, offset, true); dir.set(key, 46); central.push(dir); offset += local.length;
  }
  const dirSize = central.reduce((n, item) => n + item.length, 0), end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, central.length, true); ev.setUint16(10, central.length, true); ev.setUint32(12, dirSize, true); ev.setUint32(16, offset, true);
  const result = new Uint8Array(offset + dirSize + end.length);
  let cursor = 0; for (const item of [...entries, ...central, end]) { result.set(item, cursor); cursor += item.length; }
  return { size: result.length, arrayBuffer: async () => result.buffer } as Blob;
}
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const sample = `<w:document xmlns:w="${word}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>报告标题</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>正文</w:t></w:r><w:r><w:drawing><a:blip r:embed="remote"/></w:drawing></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格内容</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`;

describe("bounded local OOXML reader", () => {
  it("renders title, runs and tables while ignoring remote image relationships", async () => {
    const file = storedZip({ "word/document.xml": sample, "word/_rels/document.xml.rels": '<Relationships><Relationship Id="remote" Type="http://example.test/image" TargetMode="External" Target="https://example.test/track.png"/></Relationships>' });
    const doc = await readWordDocument(file, new AbortController().signal);
    expect(doc.blocks[0]).toMatchObject({ title: true, runs: [{ text: "报告标题" }] });
    expect(doc.blocks[1]).toMatchObject({ runs: [{ text: "正文", bold: true }] });
    expect(doc.blocks[2]).toMatchObject({ kind: "table", rows: [[[ { runs: [{ text: "表格内容" }] } ]]] });
    expect(doc.images.size).toBe(0);
  });
  it("rejects XML entities and excessive declared expansion before rendering", async () => {
    const signal = new AbortController().signal;
    await expect(readWordDocument(storedZip({ "word/document.xml": '<!DOCTYPE x [<!ENTITY y "bad">]>' + sample }), signal)).rejects.toThrow();
    await expect(readWordDocument(storedZip({ "word/document.xml": sample }, 40 * 1024 * 1024), signal)).rejects.toThrow();
  });
  it("ignores an aborted read and rejects a malformed archive", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(readWordDocument(storedZip({ "word/document.xml": sample }), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await expect(readWordDocument({ size: 1 } as Blob, new AbortController().signal)).rejects.toThrow();
  });
});
