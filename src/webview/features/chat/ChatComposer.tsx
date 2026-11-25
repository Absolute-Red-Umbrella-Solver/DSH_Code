import { useRef, type FormEvent, type KeyboardEvent } from "react";
import { ArrowUp, CircleAlert, Cpu, FileText, LoaderCircle, Paperclip, Shield, Square, X } from "lucide-react";
import {
  MAX_PROMPT_LENGTH,
  PERMISSION_MODES,
  chatModels,
  type ChatAttachment,
  type ChatModelId,
  type PermissionMode,
} from "../../../shared/protocol/chat.ts";
import { ChoiceMenu, type MenuOption } from "./ChoiceMenu.tsx";
import { ContextUsageMeter, formatTokenCount } from "./ContextUsageMeter.tsx";
import type { useChat } from "./useChat.ts";
import "./composer.css";

const PERMISSION_COPY: Record<PermissionMode, Omit<MenuOption<PermissionMode>, "value">> = {
  ask: { label: "先询问", description: "逐次确认是否读取所选文件" },
  allow: { label: "允许引用", description: "允许读取本轮选择的文件" },
  deny: { label: "禁止引用", description: "阻止读取引用文件" },
};

const MODEL_FILE_PERMISSIONS: Record<PermissionMode, string> = {
  ask: "每次向模型发送文件文本前确认",
  allow: "将所选文件的文本随消息发送给模型",
  deny: "阻止发送文件文本",
};

interface ChatComposerProps {
  readonly chat: ReturnType<typeof useChat>;
}

/**
 * 渲染输入、文件引用、上下文用量和提交设置，具体状态由聊天控制器提供。
 * @param props 当前的聊天状态与可用操作。
 */
export function ChatComposer({ chat }: ChatComposerProps) {
  const composing = useRef(false);
  const runtime = chat.runtime;
  const modelOptions: readonly MenuOption<ChatModelId>[] = runtime ? chatModels(runtime).map((model) => ({
    value: model.id,
    label: model.label,
    shortLabel: model.label.replace(/^DeepSeek /i, ""),
    description: "contextLimit" in model ? `演示容量 ${formatTokenCount(model.contextLimit)} tokens` : undefined,
  })) : [];
  const permissionOptions = PERMISSION_MODES.map((mode) => ({
    value: mode,
    ...PERMISSION_COPY[mode],
    description: runtime === "harness" ? MODEL_FILE_PERMISSIONS[mode] : PERMISSION_COPY[mode].description,
  }));
  const pendingSend = chat.isSubmitting && chat.status !== "awaitingPermission";
  const running = chat.status === "running";
  const loadingText =
    chat.status === "initializing" ? "正在读取会话" :
    chat.stopping ? "正在停止" :
    running ? "正在处理消息" :
    pendingSend ? "正在发送" : undefined;
  const sendLabel = chat.stopping ? "正在停止" : running ? "停止生成" : "发送";

  function submitForm(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    chat.submit();
  }

  /** 只有普通回车会发送，输入法确认和 Shift+Enter 由文本框处理。 */
  function handlePromptKey(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === "Escape" && (composing.current || event.nativeEvent.isComposing)) {
      event.stopPropagation();
    }
    if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing) return;
    event.preventDefault();
    chat.submit();
  }

  return (
    <form aria-label="聊天输入" className="chat-composer" onSubmit={submitForm}>
      {chat.error && (
        <p className="chat-composer__error" role="alert"><CircleAlert aria-hidden="true" size={14} />{chat.error}</p>
      )}
      {(loadingText || chat.stopped) && (
        <p className="chat-composer__status" role="status">
          {loadingText
            ? <LoaderCircle aria-hidden="true" className="chat-composer__spinner" size={13} />
            : <Square aria-hidden="true" size={12} />}
          {loadingText ?? "已停止"}
        </p>
      )}
      <div className="chat-composer__context-row">
        <button className="chat-composer__attach" disabled={!chat.canConfigure} onClick={chat.pickFiles} type="button">
          <Paperclip aria-hidden="true" size={14} />
          引用文件
        </button>
        <ContextUsageMeter context={chat.context} />
      </div>
      {chat.attachments.length > 0 && (
        <AttachmentList disabled={!chat.canConfigure} files={chat.attachments} remove={chat.removeFile} />
      )}
      <div className="chat-composer__input">
        <label className="chat__sr-only" htmlFor="chat-prompt">消息</label>
        <textarea
          className="chat-composer__prompt"
          id="chat-prompt"
          maxLength={MAX_PROMPT_LENGTH}
          onChange={(event) => chat.setDraft(event.currentTarget.value)}
          onCompositionEnd={() => { composing.current = false; }}
          onCompositionStart={() => { composing.current = true; }}
          onKeyDown={handlePromptKey}
          placeholder="输入消息…"
          rows={3}
          value={chat.draft}
        />
        <div className="chat-composer__controls">
          <div className="chat-composer__options">
            <ChoiceMenu
              disabled={!chat.canConfigure}
              icon={Cpu}
              label="选择模型"
              onChange={chat.setModel}
              options={modelOptions}
              value={chat.modelId}
            />
            <ChoiceMenu
              align="right"
              disabled={!chat.canConfigure}
              icon={Shield}
              label="文件权限"
              onChange={chat.setPermission}
              options={permissionOptions}
              value={chat.permissionMode}
            />
          </div>
          <button
            aria-keyshortcuts={chat.canStop ? "Escape" : undefined}
            aria-label={sendLabel}
            className="chat-composer__send"
            disabled={running ? !chat.canStop : !chat.canSubmit}
            onClick={running ? chat.stop : undefined}
            title={chat.canStop ? "停止生成 (Esc)" : sendLabel}
            type={running ? "button" : "submit"}
          >
            {running
              ? <Square aria-hidden="true" fill="currentColor" size={12} />
              : <ArrowUp aria-hidden="true" size={17} strokeWidth={2.4} />}
          </button>
        </div>
      </div>
    </form>
  );
}
interface AttachmentListProps {
  readonly files: readonly ChatAttachment[];
  readonly disabled: boolean;
  readonly remove: (fileId: string) => void;
}

/** 文件名用于浏览，悬停查看完整路径，移除由宿主更新快照后生效。 */
function AttachmentList({ files, disabled, remove }: AttachmentListProps) {
  return (
    <ul aria-label="引用的文件" className="chat-composer__files">
      {files.map((file) => (
        <li className="chat-chip" key={file.id} title={file.path}>
          <FileText aria-hidden="true" size={13} />
          <span className="chat-chip__text">{file.name}</span>
          <button
            aria-label={`移除 ${file.name}`}
            className="chat-icon-button chat-chip__remove"
            disabled={disabled}
            onClick={() => remove(file.id)}
            title={`移除 ${file.name}`}
            type="button"
          >
            <X aria-hidden="true" size={12} />
          </button>
        </li>
      ))}
    </ul>
  );
}

