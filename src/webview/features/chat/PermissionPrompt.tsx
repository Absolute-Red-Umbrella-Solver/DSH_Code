import { Check, ShieldAlert, X } from "lucide-react";
import type { ChatState } from "../../../shared/protocol/chat.ts";

interface PermissionPromptProps {
  readonly authorization: NonNullable<ChatState["authorization"]>;
  readonly decide: (allow: boolean) => void;
  readonly sendToModel: boolean;
}

/**
 * 展示宿主为本次提交冻结的文件清单，并收集一次授权决定。
 * @param props 请求所绑定的文件、是否随消息发送给模型，以及授权回调。
 */
export function PermissionPrompt({ authorization, decide, sendToModel }: PermissionPromptProps) {
  return (
    <section aria-label="确认文件授权" className="permission-prompt">
      <h2 className="permission-prompt__heading">
        <ShieldAlert aria-hidden="true" size={15} />
        {sendToModel ? "允许本次读取并向所选模型发送以下文件的文本？" : "允许本次读取以下文件？"}
      </h2>
      <ul className="permission-prompt__files">
        {authorization.files.map((file) => (
          <li key={file.id}>
            {file.detail ?? file.path}
            {file.unsaved && <span>（未保存的编辑器内容）</span>}
          </li>
        ))}
      </ul>
      <div className="permission-prompt__actions">
        <button className="permission-prompt__button" onClick={() => decide(false)} type="button">
          <X aria-hidden="true" size={13} />
          拒绝
        </button>
        <button className="permission-prompt__button permission-prompt__button--primary" onClick={() => decide(true)} type="button">
          <Check aria-hidden="true" size={13} />
          允许本次
        </button>
      </div>
    </section>
  );
}
