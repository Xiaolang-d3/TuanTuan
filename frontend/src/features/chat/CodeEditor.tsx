import { PageMemory } from "../../app/pageMemory";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import type { Studio } from "./CodeProject";

function syntax(ext: string) {
  if (["html", "htm", "svg", "xml"].includes(ext)) return html();
  if (ext === "css") return css();
  if (ext === "json") return json();
  if (ext === "py") return python();
  if (/^([cm]?js|jsx|tsx?)$/.test(ext)) return javascript({ typescript: ext.startsWith("ts"), jsx: ext.endsWith("x") });
  return [];
}

/** 由 CodeMirror 管理键入和撤销，切换版本或审阅状态时重新挂载。 */
export default function CodeEditor(props: {
  storageKey?: string; text: string; ext: string; readOnly: boolean; jump: Studio["jump"];
  edit: (value: string) => void; select: (range: readonly [number, number]) => void; save: () => void;
}) {
  const memory = useContext(PageMemory);
  const key = "desk.code." + props.storageKey;
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView>(null);
  const current = useRef(props);
  current.current = props;
  const [position, setPosition] = useState("1:1");
  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      doc: props.text,
      extensions: [
        basicSetup, syntaxHighlighting(classHighlighter), syntax(props.ext), EditorView.lineWrapping,
        EditorState.readOnly.of(props.readOnly), EditorView.editable.of(!props.readOnly),
        EditorView.contentAttributes.of({ "aria-label": "工作台正文", "aria-readonly": String(props.readOnly) }),
        keymap.of([indentWithTab, { key: "Mod-s", run: () => { if (!props.readOnly) current.current.save(); return true; } }]),
        EditorView.updateListener.of(update => {
          if (!update.docChanged && !update.selectionSet) return;
          const { from, to, head } = update.state.selection.main;
          if (!props.readOnly) memory?.set(key, { anchor: update.state.selection.main.anchor, head });
          const line = update.state.doc.lineAt(head);
          setPosition(line.number + ":" + (head - line.from + 1));
          if (update.docChanged) return current.current.edit(update.state.doc.toString());
          if (!props.readOnly) current.current.select([from, to]);
        })
      ]
    });
    editor.current = view;
    const saved = memory?.get(key) as { anchor: number; head: number } | undefined;
    if (!props.readOnly && saved && Math.max(saved.anchor, saved.head) <= props.text.length) view.dispatch({ selection: saved });
    const save = () => memory?.set(key + ".scroll", view.scrollDOM.scrollTop);
    if (!props.readOnly) {
      view.scrollDOM.scrollTop = Number(memory?.get(key + ".scroll") ?? 0);
      view.scrollDOM.addEventListener("scroll", save);
    }
    return () => {
      view.scrollDOM.removeEventListener("scroll", save);
      view.destroy();
    };
  }, []);
  useLayoutEffect(() => {
    if (!props.jump) return;
    const view = editor.current!;
    const line = view.state.doc.line(Math.min(props.jump.line, view.state.doc.lines));
    view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
    view.focus();
  }, [props.jump]);
  return <div className="studio-source">
    <div ref={host} />
    <span title="行 : 列">{position}</span>
  </div>;
}
