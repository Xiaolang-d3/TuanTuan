import { ChevronRight, FileCode2, Folder, Pencil, Trash2, FolderPlus, FilePlus2, X } from "lucide-react";
import type { SourceFile } from "./CodeProject";

/** 从项目路径生成目录层级，原生 details 保留每个分支的折叠状态。 */
export function ProjectTree({ files, folders, active, select, create, manage, close }: {
  files: SourceFile[]; folders: string[]; active: string;
  select: (id: string, rename: boolean) => void;
  create: (path: string, folder: boolean) => void;
  manage: (path: string, remove: boolean) => void;
  close: () => void;
}) {
  const children = new Map<string, Set<string>>();
  const leaves = new Map<string, SourceFile[]>();
  for (const path of [...folders, ...files.map(f => f.name.split("/").slice(0, -1).join("/"))]) {
    if (!path) continue;
    path.split("/").reduce((parent, segment) => {
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent)!.add(segment);
      return parent + segment + "/";
    }, "");
  }
  for (const file of files) {
    const parent = file.name.slice(0, file.name.lastIndexOf("/") + 1);
    if (!leaves.has(parent)) leaves.set(parent, []);
    leaves.get(parent)!.push(file);
  }
  function branch(prefix: string) {
    return <>
      {Array.from(children.get(prefix) ?? []).sort().map(name => {
        const path = prefix + name + "/";
        return <details key={path} open>
          <summary><ChevronRight /><Folder />{name}
            <button type="button" title="重命名目录" aria-label={"重命名目录 " + name} onClick={e => { e.preventDefault(); manage(path.slice(0, -1), false); }}><Pencil /></button>
            {!children.has(path) && !leaves.has(path) && <button type="button" title="删除空目录" aria-label={"删除空目录 " + name} onClick={e => { e.preventDefault(); manage(path.slice(0, -1), true); }}><Trash2 /></button>}
            <button type="button" aria-label={"在 " + path + " 新建文件"} onClick={e => { e.preventDefault(); create(path, false); }}><FilePlus2 /></button>
          </summary>
          <div>{branch(path)}</div>
        </details>;
      })}
      {leaves.get(prefix)?.map(f => <button key={f.id} type="button" title={f.name} aria-label={"打开 " + f.name}
        aria-current={f.id === active ? "page" : undefined} onClick={() => select(f.id, false)}
        onContextMenu={e => { e.preventDefault(); select(f.id, true); }}
        onKeyDown={e => { if (e.key === "F2") select(f.id, true); }}>
        <FileCode2 data-ext={f.name.split(".").pop()} /><span>{f.name.slice(prefix.length)}</span></button>)}
    </>;
  }
  return <nav className="project-tree" aria-label="项目目录" onKeyDown={e => {
    if (e.key === "Escape") { e.stopPropagation(); close(); }
  }}>
    <header>文件 <small>{files.length}</small>
      <button type="button" title="新建文件夹" aria-label="新建文件夹" onClick={() => create("", true)}><FolderPlus /></button>
      <button type="button" aria-label="收起目录" onClick={close}><X /></button>
    </header>
    {branch("")}
  </nav>;
}
