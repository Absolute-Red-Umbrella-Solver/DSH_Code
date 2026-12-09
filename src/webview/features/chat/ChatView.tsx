import { Fragment, useEffect, useLayoutEffect, useRef } from "react";
import { FlaskConical, FolderOpen, KeyRound, Plug, Settings2, Shield, SquarePen, Terminal, UserRound } from "lucide-react";
import type { ChatMessage, WorkspaceToolScope } from "../../../shared/protocol/chat.ts";
import { postToHost } from "../../platform/vscode.ts";
import { ChatActivityTimeline } from "./ChatActivityTimeline.tsx";
import { ChatAttachmentList } from "./ChatAttachmentList.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import { ChatImageReferences } from "./ChatImages.tsx";
import { ChatToolApproval, ChatToolApprovalResult } from "./ChatToolApproval.tsx";
import { ChatToolQuestion } from "./ChatToolQuestion.tsx";
import { EditorContextActions } from "./EditorContextActions.tsx";
import { MessageMarkdown, type MessageMarkdownActions } from "./MessageMarkdown.tsx";
import { PermissionPrompt } from "./PermissionPrompt.tsx";
import { useChat } from "./useChat.ts";

const messageActions: MessageMarkdownActions = {
  openExternal: (url) => postToHost({ type: "openExternal", url }),
  openFile: (path) => postToHost({ type: "openFile", path }),
  copyCode: (text) => postToHost({ type: "copyCode", text }),
};
const openTurnDiff = (reviewId: string, path: string) => postToHost({ type: "openTurnDiff", reviewId, path });
const revertTurn = (reviewId: string) => postToHost({ type: "revertTurn", reviewId });
const configureWorkspaceTools = () => postToHost({ type: "configureWorkspaceTools" });

/**
 * 组织聊天面板的顶部操作、消息区和底部输入。
 * @returns 随 VS Code 主题适配的 DSH Code 聊天视图。
 */
export function ChatView() {
  const chat = useChat();
  const isDemo = chat.runtime === "demo";
  const RuntimeIcon = isDemo ? FlaskConical : Plug;
  const runtimeLabel = isDemo ? "本地演示" : "Harness SDK";
  const historyRef = useRef<HTMLDivElement>(null);
  const toolApprovalRef = useRef<HTMLElement>(null);
  const approvalTriggerRef = useRef<HTMLButtonElement>(null);
  const followHistory = useRef(true);
  const { canStop, stop } = chat;

  useEffect(() => {
    if (!canStop) return;
    function stopOnEscape(event: KeyboardEvent): void {
      // 菜单和输入法先处理自己的 Escape。
      if (event.defaultPrevented || event.isComposing || event.repeat || event.key !== "Escape") return;
      event.preventDefault();
      stop();
    }
    window.addEventListener("keydown", stopOnEscape);
    return () => window.removeEventListener("keydown", stopOnEscape);
  }, [canStop, stop]);

  useLayoutEffect(() => {
    const history = historyRef.current;
    if (history && followHistory.current) {
      history.scrollTop = history.scrollHeight;
    }
  }, [chat.messages, chat.contextResetAt]);

  /** 保留向上翻阅时的滚动位置，回到底部后继续跟随新消息。 */
  function rememberScrollPosition(): void {
    const history = historyRef.current;
    if (history) {
      followHistory.current = history.scrollHeight - history.clientHeight - history.scrollTop < 24;
    }
  }

  return (
    <main className="chat">
      <header className="chat__header">
        <div className="chat__current">
          <Terminal aria-hidden="true" size={15} />
          <span>当前对话</span>
        </div>
        {chat.runtime && (
          <span
            aria-label={runtimeLabel}
            className={`chat__runtime chat__runtime--${chat.runtime}`}
            role="img"
            title={runtimeLabel}
          >
            <RuntimeIcon aria-hidden="true" size={12} />
            <span className="chat__runtime-label">{runtimeLabel}</span>
          </span>
        )}
        {chat.runtime === "harness" && (
          <button
            aria-label="设置 DeepSeek API Key"
            className="chat-icon-button"
            disabled={!chat.canConfigure}
            onClick={chat.configureApiKey}
            title="设置 DeepSeek API Key"
            type="button"
          >
            <KeyRound aria-hidden="true" size={15} />
          </button>
        )}
        <button
          aria-label="新建对话"
          className="chat-icon-button chat__new"
          disabled={!chat.canConfigure}
          onClick={chat.newSession}
          title="新建对话并清空当前记录"
          type="button"
        >
          <SquarePen aria-hidden="true" size={15} />
        </button>
      </header>
      {chat.toolScope && <ToolScopeStatus disabled={!chat.canConfigure} scope={chat.toolScope} />}
      <div
        aria-label="聊天记录"
        className="chat__history"
        onScroll={rememberScrollPosition}
        ref={historyRef}
        role="log"
        tabIndex={0}
      >
        {chat.messages.length === 0 ? (
          <div className="chat__empty">
            <div aria-hidden="true" className="chat__brand-mark"><Terminal size={30} strokeWidth={1.7} /></div>
            <h1>DSH Code</h1>
            {chat.runtime && (
              <EditorContextActions
                disabled={!chat.canConfigure || Boolean(chat.draft.trim()) || chat.imageDraft.images.length > 0}
                onSelect={chat.prepareEditorContext}
              />
            )}
          </div>
        ) : (
          <ol className="chat__messages">
            {chat.messages.map((message, index) => (
              <Fragment key={index}>
                {chat.contextResetAt === index && <ContextReset />}
                <MessageEntry message={message} />
                {chat.showToolActivity && (message.activities || message.turnChanges) && <ChatActivityTimeline
                  activities={message.activities}
                  canRevert={chat.canConfigure}
                  openDiff={openTurnDiff}
                  revert={revertTurn}
                  review={message.turnChanges}
                />}
              </Fragment>
            ))}
            {chat.contextResetAt === chat.messages.length && <ContextReset />}
          </ol>
        )}
      </div>

      <div className="chat__dock">
        <div className="chat__sr-only" role="status">
          {chat.toolApproval && (chat.toolApproval.toolName === "run_command" ? "等待批准工作区命令" : "等待批准工作区写入")}
        </div>
        <div className="chat__sr-only" role="status">{chat.toolQuestion ? "DeepSeek 等待澄清" : ""}</div>
        {chat.toolApproval && (
          <ChatToolApproval
            approval={chat.toolApproval}
            decide={chat.decideToolApproval}
            key={chat.toolApproval.id}
            panelRef={toolApprovalRef}
            returnFocusRef={approvalTriggerRef}
          />
        )}
        <ChatToolApprovalResult result={chat.toolApprovalResult} />
        {chat.toolQuestion && (
          <ChatToolQuestion question={chat.toolQuestion} respond={chat.answerToolQuestion} key={chat.toolQuestion.id} />
        )}
        {chat.status === "awaitingPermission" && chat.authorization && (
          <PermissionPrompt
            authorization={chat.authorization}
            decide={chat.decidePermission}
            sendToModel={chat.runtime === "harness"}
          />
        )}
        <ChatComposer
          approvalTriggerRef={approvalTriggerRef}
          chat={chat}
          showToolApproval={() => toolApprovalRef.current?.focus()}
        />
      </div>
    </main>
  );
}

function ToolScopeStatus({ disabled, scope }: { readonly disabled: boolean; readonly scope: WorkspaceToolScope }) {
  const workspace = scope.mode === "workspace";
  const Icon = workspace ? FolderOpen : Shield;
  let label: string;
  if (!workspace) {
    label = `无工具模式 · ${scope.reason}`;
  } else if (scope.commandEnabled) {
    label = `${scope.writeEnabled ? "写入和命令需审批" : "文件只读 · 命令需审批"} · ${scope.folderName}`;
  } else if (scope.writeEnabled) {
    label = `${scope.multiRoot ? "首根写入需审批" : "写入需逐次审批"} · ${scope.folderName}`;
  } else {
    label = `${scope.multiRoot ? "工具仅读取首个根" : "工具只读"} · ${scope.folderName}`;
  }
  return (
    <div className={`chat__tool-scope chat__tool-scope--${scope.mode}`}>
      <Icon aria-hidden="true" size={13} />
      <span role="status" title={label}>{label}</span>
      {workspace && <button
        aria-label="工作区工具权限"
        className="chat-icon-button chat__tool-settings"
        disabled={disabled}
        onClick={configureWorkspaceTools}
        title="工作区工具权限"
        type="button"
      ><Settings2 aria-hidden="true" size={14} /></button>}
    </div>
  );
}

function ContextReset() {
  return <li className="chat__context-reset">模型上下文已重置</li>;
}

/** 仅将模型回复渲染为 Markdown，用户消息和演示的文件摘录保留原样。 */
function MessageEntry({ message }: { readonly message: ChatMessage }) {
  const user = message.role === "user";
  const Icon = user ? UserRound : Terminal;
  return (
    <li className={`chat__message chat__message--${message.role}`}>
      <div className="chat__message-role">
        <span className="chat__message-avatar"><Icon aria-hidden="true" size={13} /></span>
        <span>{user ? "你" : "DeepSeek"}</span>
        {message.demo && <span className="chat__message-source">演示回复</span>}
      </div>
      {user || message.demo
        ? message.content && <div className="chat__message-content">{message.content}</div>
        : <MessageMarkdown actions={messageActions} content={message.content} />}
      {message.files && <ChatAttachmentList files={message.files} />}
      {message.images && <ChatImageReferences images={message.images} />}
    </li>
  );
}
