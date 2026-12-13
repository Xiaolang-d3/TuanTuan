import { usePageState } from "../../app/pageMemory";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ProjectTree } from "./ProjectTree";
import { FolderTree, Archive, FilePlus2, Pencil, Trash2, Check, X, FileCode2 } from "lucide-react";
import { readStorageItem, writeStorageItem, removeStorageItem } from "../../storage";
import { loadDraft } from "./workbench";
import { downloadBlob } from "./result-files";
import "./codeStudio.css";

type Entry = { id: string; name: string; folders?: string[] };
/** 项目内存中的文件，正文单独存入现有版本草稿。 */
export type SourceFile = Entry & { text: string };
/** 代码副本与预览共享的项目状态。 */
export type Studio = {
  files: SourceFile[];
  file: SourceFile;
  active: boolean;
  mode: string;
  setMode: (mode: string) => void;
  update: (text: string) => void;
  jump?: { line: number; error: string; element?: boolean };
  locate: (id: string, line: number, error: string, element?: boolean) => void;
};

/** 校验单个文件名，避免 ZIP 路径越界。 */
export function validFilename(name: string) {
  return /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,110}\.[a-z0-9]+$/iu.test(name);
}

function validFolder(path: string) {
  return path.split("/").every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,60}$/u.test(part) && part === part.trim());
}

/** 允许相对目录，拦截空路径段、绝对路径与目录穿越。 */
export function validProjectPath(path: string) {
  const parts = path.split("/");
  return parts.length <= 12 && validFilename(parts.pop()!) && (!parts.length || validFolder(parts.join("/")));
}

function openProject(storageKey: string, title: string, original: string) {
  const stored = readStorageItem(storageKey + ":files");
  const fallback = [{ id: "", name: validFilename(title) ? title : "main.txt" }];
  function entries(): Entry[] {
    if (!stored) return fallback;
    try {
      const data = JSON.parse(stored);
      if (Array.isArray(data) && data[0]?.id === "" && data.every(f => typeof f?.id === "string" && typeof f.name === "string" && validProjectPath(f.name)) && (data[0].folders === undefined || (Array.isArray(data[0].folders) && data[0].folders.every((p: unknown) => typeof p === "string" && validFolder(p))))) return data;
    } catch { /* 损坏的目录不影响原始副本。 */ }
    return fallback;
  }
  return entries().map(f => ({ ...f, text: loadDraft(storageKey + f.id, f.id ? "" : original).text }));
}

/** 使用稳定 ID 挂载各文件，切换时保留编辑器、审阅和版本状态。 */
export function CodeProject({ storageKey, title, original, visible, children }: {
  storageKey: string; title: string; original: string; visible: boolean; children: (studio: Studio) => ReactNode;
}) {
  const [files, setFiles] = useState(() => openProject(storageKey, title, original));
  const [tree, setTree] = useState(false);
  const [fileId, setActive] = usePageState("desk.file." + storageKey, "");
  const active = files.some(file => file.id === fileId) ? fileId : "";
  const [visited, setVisited] = useState(new Set([active]));
  const folders = files[0].folders ?? [];
  const root = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState("edit");
  const [directory, setDirectory] = useState("");
  const [action, setAction] = useState("");
  const [name, setName] = useState("");
  const [warning, setWarning] = useState("");
  const [target, setTarget] = useState<{ id: string; line: number; error: string; element?: boolean }>();
  const file = files.find(f => f.id === active)!;
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    strip.current?.querySelector("button[aria-pressed=true]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active]);
  function select(id: string) {
    setAction("");
    setWarning("");
    setVisited(prev => new Set(prev).add(id));
    setActive(id);
    setTarget(undefined);
  }
  function start(next: string) {
    setAction(next);
    setWarning("");
    setName(next === "add" ? "" : file.name);
  }
  function persist(result: SourceFile[]) {
    const entries = result.map(({ id, name, folders }) => ({ id, name, folders }));
    if (!writeStorageItem(storageKey + ":files", JSON.stringify(entries))) {
      setWarning("无法保存项目目录");
      return false;
    }
    setFiles(result);
    return true;
  }
  function commit() {
    const next = name.trim();
    if (action === "removeFolder") {
      if (persist([{ ...files[0], folders: folders.filter(p => p !== directory) }, ...files.slice(1)])) setAction("");
      return;
    }
    if (action === "folder" || action === "renameFolder") {
      if (!validFolder(next) || next.split("/").length > 11) return setWarning("请输入有效的相对目录名");
      const exists = (p: string) => (p + "/").toLowerCase().startsWith(next.toLowerCase() + "/");
      if (folders.some(exists) || files.some(f => exists(f.name))) return setWarning("目录已存在");
      if (action === "renameFolder" && next.split("/").length !== directory.split("/").length) return setWarning("请保留目录层级");
      const rename = (path: string) => action === "renameFolder" && (path === directory || path.startsWith(directory + "/"))
        ? next + path.slice(directory.length) : path;
      const paths = action === "folder" ? [...folders, next] : folders.map(rename);
      const result = files.map((f, i) => ({ ...f, name: rename(f.name), ...(i ? {} : { folders: paths }) }));
      if (!persist(result)) return;
      setAction("");
      setTree(true);
      return;
    }
    if (action !== "remove" && !validProjectPath(next)) return setWarning("请输入带扩展名的相对路径");
    if (action !== "remove" && files.some(f => (action === "add" || f.id !== active) && f.name.toLowerCase() === next.toLowerCase())) return setWarning("文件名已存在");
    const id = action === "add" ? ":" + crypto.randomUUID() : action === "remove" ? "" : active;
    const result = action === "add" ? [...files, { id, name: next, text: "" }] :
      action === "remove" ? files.filter(f => f.id !== active) : files.map(f => f.id === active ? { ...f, name: next } : f);
    if (!persist(result)) return;
    if (action === "remove") {
      // 等卸载时的草稿写回完成，再清除已确认删除的副本。
      setTimeout(() => removeStorageItem(storageKey + active), 0);
    }
    select(id);
    if (mode === "preview") setMode("edit");
  }
  async function archive() {
    const { strToU8, zipSync } = await import("fflate");
    const zip = zipSync(Object.fromEntries([
      ...folders.map(folder => [folder + "/", new Uint8Array()]),
      ...files.map(f => [f.name, strToU8(f.text)])
    ]));
    downloadBlob(new Blob([new Uint8Array(zip)], { type: "application/zip" }), "项目.zip");
  }
  return <>
    <div className="studio-files">
      <button type="button" aria-label="项目文件树" title="项目文件树" aria-expanded={tree} onClick={() => setTree(!tree)}><FolderTree /></button>
      <div ref={strip} role="group" aria-label="项目文件">
        {files.map(f => <button key={f.id} type="button" aria-pressed={f.id === active} onClick={() => select(f.id)} title={f.name}>
          <FileCode2 data-ext={f.name.split(".").pop()} />{f.name}</button>)}
      </div>
      <button type="button" aria-label="新建文件" title="新建文件" onClick={() => start("add")}><FilePlus2 /></button>
      <button type="button" aria-label="重命名文件" title="重命名文件" onClick={() => start("rename")}><Pencil /></button>
      <button type="button" aria-label="删除文件" title={active ? "删除文件" : "保留原始副本"} disabled={!active} onClick={() => start("remove")}><Trash2 /></button>
      <button type="button" aria-label="下载项目 ZIP" title="下载项目 ZIP" onClick={archive}><Archive /></button>
    </div>
    <div className="studio-layout" ref={root}>
    {tree && <ProjectTree files={files} folders={folders} active={active} close={() => setTree(false)}
      select={(id, rename) => {
        select(id);
        if (rename) { setAction("rename"); setName(files.find(f => f.id === id)!.name); }
        if (root.current!.clientWidth < 760) setTree(false);
      }}
      manage={(path, remove) => {
        setDirectory(path);
        start(remove ? "removeFolder" : "renameFolder");
        setName(path);
        if (root.current!.clientWidth < 760) setTree(false);
      }}
      create={(path, folder) => {
        start(folder ? "folder" : "add");
        setName(path);
        if (root.current!.clientWidth < 760) setTree(false);
      }} />}
    <div className="studio-main">
    {action && <form className="studio-name" onKeyDown={e => {
      if (e.key === "Escape") { e.stopPropagation(); start(""); }
    }} onSubmit={e => { e.preventDefault(); commit(); }}>
      {action === "removeFolder" ? <span>删除空目录 {directory}？</span> : action === "remove" ? <span>删除 {name} 及其版本？</span> :
        <input key={action} autoFocus aria-label={action === "folder" || action === "renameFolder" ? "文件夹名" : "文件名"} placeholder={action === "folder" ? "例如 assets" : "例如 styles/main.css"} value={name} onChange={e => setName(e.target.value)} />}
      <button type="submit"><Check />{action === "remove" || action === "removeFolder" ? "确认删除" : "确定"}</button>
      <button type="button" aria-label="取消" onClick={() => start("")}><X /></button>
      {warning && <small role="alert">{warning}</small>}
    </form>}
    {files.filter(f => visited.has(f.id)).map(f => <div className="studio-file" hidden={active !== f.id} key={f.id}>
      {children({ file: f, files, active: visible && active === f.id, mode, setMode,
        update: text => setFiles(prev => prev.map(entry => entry.id === f.id ? { ...entry, text } : entry)),
        jump: target?.id === f.id ? target : undefined,
        locate: (id, line, error, element) => {
          select(id);
          setMode("split");
          setTarget({ id, line, error, element });
        }
      })}
    </div>)}
    </div></div>
  </>;
}
