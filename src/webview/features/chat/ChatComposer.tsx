import { useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { ArrowUp, CircleAlert, LoaderCircle, Paperclip, RotateCcw, Shield, Square } from "lucide-react";
import {
  HARNESS_CHAT_MODELS,
  MAX_PROMPT_LENGTH,
  PERMISSION_MODES,
  type PermissionMode,
} from "../../../shared/protocol/chat.ts";
import { ChatAttachmentList } from "./ChatAttachmentList.tsx";
import { ChatImageDraftList, ChatImagePicker } from "./ChatImages.tsx";
import { ChatModelControls } from "./ChatModelControls.tsx";
import { ChatOperationApproval } from "./ChatOperationApproval.tsx";
import { ChoiceMenu, type MenuOption } from "./ChoiceMenu.tsx";
import { ContextUsageMeter } from "./ContextUsageMeter.tsx";
import type { useChat } from "./useChat.ts";
import "./composer.css";

const PERMISSION_COPY: Record<PermissionMode, Omit<MenuOption<PermissionMode>, "value">> = {
  ask: { label: "先询问", description: "逐次确认是否读取所选文件" },
  allow: { label: "允许引用", description: "允许读取本轮选择的文件" },
  deny: { label: "禁止引用", description: "阻止读取引用文件" },
};

const MODEL_FILE_PERMISSIONS: Record<PermissionMode, string> = {
  ask: "每次向模型发送所选文件的文本前确认",
  allow: "将所选文件的文本随消息发送给模型",
  deny: "阻止发送所选文件的文本",
};

interface ChatComposerProps {
  readonly chat: ReturnType<typeof useChat>;
  readonly approvalTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly showToolApproval: () => void;
}

/**
 * 渲染输入、文件引用、上下文用量和提交设置，具体状态由聊天控制器提供。
 * @param props 当前的聊天状态与可用操作。
 */
export function ChatComposer({ chat, approvalTriggerRef, showToolApproval }: ChatComposerProps) {
  const composing = useRef(false);
  const [draggingImages, setDraggingImages] = useState(false);
  const runtime = chat.runtime;
  const imageDraft = chat.imageDraft;
  const canAddImages = chat.canConfigure && !imageDraft.loading;
  const showImageHint = runtime === "harness" && !imageDraft.supported;
  const imageError = showImageHint ? undefined : imageDraft.error;
  const catalogLimit = runtime === "harness"
    ? HARNESS_CHAT_MODELS.find((model) => model.id === chat.modelId)?.contextLimit
    : undefined;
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
    running && !chat.toolApproval ? "正在处理消息" :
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

  /** 拦截图片粘贴，带纯文本的剪贴板仍由文本框处理。 */
  function pasteImages(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const images = Array.from(event.clipboardData.files).filter(({ type }) => type.startsWith("image/"));
    if (!images.length) return;
    if (!event.clipboardData.getData("text/plain")) event.preventDefault();
    void imageDraft.addFiles(images);
  }

  function dragFilesOver(event: DragEvent<HTMLDivElement>): void {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    const allowed = canAddImages && imageDraft.supported;
    event.dataTransfer.dropEffect = allowed ? "copy" : "none";
    setDraggingImages(allowed);
  }

  function leaveFileDrop(event: DragEvent<HTMLDivElement>): void {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setDraggingImages(false);
  }

  function dropFiles(event: DragEvent<HTMLDivElement>): void {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setDraggingImages(false);
    void imageDraft.addFiles(Array.from(event.dataTransfer.files));
  }

  return (
    <form aria-label="聊天输入" className="chat-composer" onSubmit={submitForm}>
      {chat.error && (
        <div className="chat-composer__error-row">
          <p className="chat-composer__error" role="alert"><CircleAlert aria-hidden="true" size={14} />{chat.error}</p>
          {chat.canRetry && (
            <button
              aria-label="重试上一次消息"
              className="chat-icon-button chat-composer__retry"
              onClick={chat.retry}
              title="重试上一次消息"
              type="button"
            >
              <RotateCcw aria-hidden="true" size={14} />
            </button>
          )}
        </div>
      )}
      {imageError && (
        <p className="chat-composer__error" role="alert">
          <CircleAlert aria-hidden="true" size={14} />
          {imageError}
        </p>
      )}
      {(loadingText || chat.stopped || imageDraft.loading) && (
        <p className="chat-composer__status" role="status">
          {loadingText || imageDraft.loading
            ? <LoaderCircle aria-hidden="true" className="chat-composer__spinner" size={13} />
            : <Square aria-hidden="true" size={12} />}
          {loadingText ?? (imageDraft.loading ? "正在读取图片" : "已停止")}
        </p>
      )}
      <div className="chat-composer__context-row">
        <div className="chat-composer__attachment-actions">
          <button
            aria-label="引用文件"
            className="chat-composer__attach"
            disabled={!chat.canConfigure}
            onClick={chat.pickFiles}
            title="引用文件"
            type="button"
          >
            <Paperclip aria-hidden="true" size={14} />
            <span className="chat-composer__attach-label">引用文件</span>
          </button>
          {runtime === "harness" && (
            <ChatImagePicker addFiles={imageDraft.addFiles} enabled={canAddImages} supported={imageDraft.supported} />
          )}
        </div>
        <ContextUsageMeter catalogLimit={catalogLimit} context={chat.context} />
      </div>
      {showImageHint && <p className="chat-composer__image-hint" role="status">当前模型不支持图片</p>}
      <ChatAttachmentList disabled={!chat.canConfigure} files={chat.attachments} open={chat.openAttachment} remove={chat.removeFile} />
      <ChatImageDraftList disabled={!chat.canConfigure} images={imageDraft.images} remove={imageDraft.removeImage} />
      <div
        className={`chat-composer__input${draggingImages ? " chat-composer__input--dragging" : ""}`}
        onDragLeave={leaveFileDrop}
        onDragOver={dragFilesOver}
        onDrop={dropFiles}
      >
        <label className="chat__sr-only" htmlFor="chat-prompt">消息</label>
        <textarea
          className="chat-composer__prompt"
          id="chat-prompt"
          maxLength={MAX_PROMPT_LENGTH}
          onChange={(event) => chat.setDraft(event.currentTarget.value)}
          onCompositionEnd={() => { composing.current = false; }}
          onCompositionStart={() => { composing.current = true; }}
          onKeyDown={handlePromptKey}
          onPaste={pasteImages}
          placeholder="输入消息…"
          rows={3}
          value={chat.draft}
        />
        <div className="chat-composer__controls">
          <div className="chat-composer__options">
            <ChatModelControls chat={chat} />
            <ChoiceMenu
              align="right"
              compact
              disabled={!chat.canConfigure}
              icon={Shield}
              label="引用权限"
              onChange={chat.setPermission}
              options={permissionOptions}
              value={chat.permissionMode}
            />
            {runtime === "harness" && (
              <ChatOperationApproval
                canConfigure={chat.canConfigure}
                pending={Boolean(chat.toolApproval)}
                policy={chat.workspaceToolPolicy}
                setPolicy={chat.setWorkspaceToolPolicy}
                showApproval={showToolApproval}
                triggerRef={approvalTriggerRef}
              />
            )}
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
