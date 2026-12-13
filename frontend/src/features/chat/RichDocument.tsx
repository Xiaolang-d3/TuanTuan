import { sourceRange } from "./editChanges";
import { PageMemory } from "../../app/pageMemory";
import { useContext, useRef } from "react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import { Markdown } from "@tiptap/markdown";
import { Bold, Code, Heading1, Heading2, Heading3, Italic, List, ListOrdered, Pilcrow, Quote, Redo2, Strikethrough, Undo2 } from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

type Props = {
  storageKey?: string;
  text: string;
  readOnly: boolean;
  onEdit: (text: string, first: boolean) => void;
  onSave: () => void;
  onRange: (range?: readonly [number, number] | null) => void;
  onSource: () => void;
};

// 这些节点没有对应的无损序列化规则，避免导入时丢掉原始资源和引用。
function needsSource(node: Nodes): boolean {
  if (["html", "image", "imageReference", "definition", "linkReference"].includes(node.type)) return true;
  return "children" in node && node.children.some(needsSource);
}

/** 检查输入格式后加载编辑区，源码始终可用。 */
export default function RichDocument(props: Props) {
  const compatible = useRef<boolean | undefined>(undefined);
  if (compatible.current === undefined) compatible.current = !needsSource(fromMarkdown(props.text));
  if (!compatible.current) return <div className="rich-warning" role="status">
    文档包含图片、HTML 或引用式链接。为保留原始内容，请使用源码编辑。
    <button type="button" onClick={props.onSource}>返回源码</button>
  </div>;
  return <RichEditor {...props} />;
}

function RichEditor({ storageKey, text, readOnly, onEdit, onSave, onRange }: Props) {
  const memory = useContext(PageMemory);
  const key = "desk.rich." + storageKey;
  const firstEdit = useRef(true);
  const editor = useEditor({
    extensions: [
      StarterKit.configure({ link: { openOnClick: false, autolink: false }, underline: false }),
      TableKit, Markdown
    ],
    content: text,
    contentType: "markdown",
    editable: !readOnly,
    editorProps: {
      attributes: { class: "rich-page", role: "textbox", "aria-label": "富文本正文", "aria-multiline": "true" }
    },
    onCreate: ({ editor }) => {
      const range = memory?.get(key) as { from: number; to: number } | undefined;
      if (!readOnly && range && range.to <= editor.state.doc.content.size) editor.commands.setTextSelection(range);
    },
    onSelectionUpdate: ({ editor }) => {
      const { doc, selection } = editor.state;
      if (!readOnly) memory?.set(key, { from: selection.from, to: selection.to });
      if (readOnly || selection.empty) return onRange();
      onRange(sourceRange(text, doc, selection.from, selection.to) ?? null);
    },
    onUpdate: ({ editor }) => {
      onEdit(editor.getMarkdown(), firstEdit.current);
      firstEdit.current = false;
    }
  });
  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      marks: ["bold", "italic", "strike", "code", "bulletList", "orderedList", "blockquote", "paragraph"].filter(name => editor.isActive(name)),
      level: editor.getAttributes("heading").level,
      undo: editor.can().undo(), redo: editor.can().redo()
    })
  });
  const actions = [
    { label: "撤销", icon: Undo2, disabled: !state.undo, run: () => editor.chain().focus().undo().run() },
    { label: "重做", icon: Redo2, disabled: !state.redo, run: () => editor.chain().focus().redo().run() },
    { label: "正文段落", icon: Pilcrow, active: state.marks.includes("paragraph"), run: () => editor.chain().focus().setParagraph().run() },
    ...([1, 2, 3] as const).map(level => ({ label: level + " 级标题", icon: [Heading1, Heading2, Heading3][level - 1],
      active: state.level === level, run: () => editor.chain().focus().toggleHeading({ level }).run() })),
    { label: "加粗", icon: Bold, active: state.marks.includes("bold"), run: () => editor.chain().focus().toggleBold().run() },
    { label: "斜体", icon: Italic, active: state.marks.includes("italic"), run: () => editor.chain().focus().toggleItalic().run() },
    { label: "删除线", icon: Strikethrough, active: state.marks.includes("strike"), run: () => editor.chain().focus().toggleStrike().run() },
    { label: "行内代码", icon: Code, active: state.marks.includes("code"), run: () => editor.chain().focus().toggleCode().run() },
    { label: "无序列表", icon: List, active: state.marks.includes("bulletList"), run: () => editor.chain().focus().toggleBulletList().run() },
    { label: "有序列表", icon: ListOrdered, active: state.marks.includes("orderedList"), run: () => editor.chain().focus().toggleOrderedList().run() },
    { label: "引用段落", icon: Quote, active: state.marks.includes("blockquote"), run: () => editor.chain().focus().toggleBlockquote().run() }
  ];
  return <div className="rich-document" onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && event.key === "s") {
      event.preventDefault();
      if (!readOnly) onSave();
    }
  }}>
    {!readOnly && <div role="group" aria-label="文字格式" className="rich-tools">
      {actions.map(action => <button type="button" key={action.label} title={action.label} aria-label={action.label}
        aria-pressed={"active" in action ? action.active : undefined} disabled={"disabled" in action && action.disabled}
        onMouseDown={event => event.preventDefault()} onClick={action.run}><action.icon size={16} /></button>)}
    </div>}
    <EditorContent editor={editor} />
  </div>;
}
