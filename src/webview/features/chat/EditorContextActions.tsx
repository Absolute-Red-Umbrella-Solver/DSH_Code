import { FileSearch, ScanText, Wrench } from "lucide-react";
import type { EditorContextAction } from "../../../shared/protocol/chat.ts";
import "./editorContextActions.css";

const actions = [
  { action: "explainSelection", label: "解释选区", icon: ScanText },
  { action: "reviewFile", label: "审阅当前文件", icon: FileSearch },
  { action: "suggestSelection", label: "修复建议", title: "为选区生成文本修复建议", icon: Wrench },
] as const;

/** 将选区或文件加入草稿，由宿主决定能否引用并生成对应提示词。 */
export function EditorContextActions({
  disabled,
  onSelect,
}: {
  readonly disabled: boolean;
  readonly onSelect: (action: EditorContextAction) => void;
}) {
  return (
    <div aria-label="编辑器上下文操作" className="editor-context-actions">
      {actions.map(({ action, icon: Icon, label, ...metadata }) => (
        <button
          className="editor-context-actions__button"
          disabled={disabled}
          key={action}
          onClick={() => onSelect(action)}
          title={"title" in metadata ? metadata.title : label}
          type="button"
        >
          <Icon aria-hidden="true" size={14} />
          <span>{label}</span>
        </button>
      ))}
    </div>
  );
}
