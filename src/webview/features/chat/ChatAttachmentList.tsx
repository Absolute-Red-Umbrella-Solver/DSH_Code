import { FileText, ScanText, X } from "lucide-react";
import type { ChatAttachment } from "../../../shared/protocol/chat.ts";
import "./chatAttachmentList.css";

type AttachmentAction = (fileId: string) => void;

/** 草稿标签可由宿主定位、移除，历史标签展示该轮提交时的范围。 */
export function ChatAttachmentList({
  files,
  disabled = false,
  remove,
  open,
}: {
  readonly files: readonly ChatAttachment[];
  readonly disabled?: boolean;
  readonly remove?: AttachmentAction;
  readonly open?: AttachmentAction;
}) {
  if (files.length === 0) return null;
  const draft = Boolean(remove || open);
  return (
    <ul
      aria-label={draft ? "引用的文件" : "该消息引用的文件"}
      className={draft ? "chat-composer__files" : "chat__message-files"}
    >
      {files.map((file) => (
        <AttachmentItem disabled={disabled} file={file} key={file.id} open={open} remove={remove} />
      ))}
    </ul>
  );
}

function AttachmentItem({
  file,
  disabled,
  open,
  remove,
}: {
  readonly file: ChatAttachment;
  readonly disabled: boolean;
  readonly open?: AttachmentAction;
  readonly remove?: AttachmentAction;
}) {
  const Icon = file.kind === "selection" ? ScanText : FileText;
  const label = file.detail ?? file.name;
  const title = `${file.detail ?? file.path}${file.unsaved ? "（未保存的编辑器内容）" : ""}`;
  const content = (
    <>
      <Icon aria-hidden="true" size={12} />
      <span className="chat-chip__text">{label}</span>
      {file.unsaved && <span className="chat-chip__unsaved">未保存</span>}
    </>
  );
  return (
    <li className="chat-chip" title={title}>
      {open ? (
        <button className="chat-chip__label chat-chip__open" disabled={disabled} onClick={() => open(file.id)} type="button">
          {content}
        </button>
      ) : <span className="chat-chip__label">{content}</span>}
      {remove && (
        <button
          aria-label={`移除 ${label}`}
          className="chat-icon-button chat-chip__remove"
          disabled={disabled}
          onClick={() => remove(file.id)}
          title={`移除 ${label}`}
          type="button"
        >
          <X aria-hidden="true" size={12} />
        </button>
      )}
    </li>
  );
}
