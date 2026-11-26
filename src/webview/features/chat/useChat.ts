import { useCallback, useEffect, useRef, useState } from "react";
import {
  CHAT_MODELS,
  MAX_PROMPT_LENGTH,
  type ChatAttachment,
  type ChatMessage,
  type ChatModelId,
  type ChatState,
  type EditorContextAction,
  type PermissionMode,
  type ReasoningEffort,
} from "../../../shared/protocol/chat.ts";
import { postToHost, subscribeToHost } from "../../platform/vscode.ts";
import { readChatState, readEditorDraft } from "./readChatState.ts";

interface PendingPrompt {
  id: string;
  draft: string;
}

const EMPTY_MESSAGES: readonly ChatMessage[] = [];
const EMPTY_FILES: readonly ChatAttachment[] = [];
const INITIAL_MODEL = CHAT_MODELS[0];

/**
 * 维护聊天快照与草稿，将提交、授权和设置操作交给扩展宿主。
 * @returns 面板所需的状态与交互命令。
 */
export function useChat() {
  const [state, setState] = useState<ChatState | null>(null);
  const [draft, setDraft] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const pending = useRef<PendingPrompt | null>(null);

  useEffect(() => {
    function receive(data: unknown): void {
      const suggested = readEditorDraft(data);
      if (suggested) {
        if (pending.current === null) setDraft((current) => current.trim() ? current : suggested);
        return;
      }
      const next = readChatState(data);
      if (!next) return;

      const submission = pending.current;
      if (submission && next.submission?.id === submission.id) {
        // 用请求 ID 匹配确认，避免授权等待或其他快照提前清掉草稿。
        pending.current = null;
        setIsSubmitting(false);
        if (next.submission.accepted) {
          setDraft((current) => (current === submission.draft ? "" : current));
        }
      }

      setState(next);
    }

    // 宿主可能立即回复 ready，先订阅可以接住首个快照。
    const unsubscribe = subscribeToHost(receive);
    postToHost({ type: "ready" });
    return unsubscribe;
  }, []);

  const prompt = draft.trim();
  const status = state?.status ?? "initializing";
  const activeRequestId = state?.activeRequestId;
  const stopping = state?.stopping === true;
  const canStop = status === "running" && activeRequestId !== undefined && !stopping;
  const canConfigure = state !== null && !isSubmitting && status !== "running" && status !== "awaitingPermission";
  const canSubmit = canConfigure && prompt.length > 0 && prompt.length <= MAX_PROMPT_LENGTH;

  /** 带上当前轮次标识，避免已过时的停止操作影响下一轮。 */
  const stop = useCallback((): void => {
    if (canStop && activeRequestId) postToHost({ type: "cancel", requestId: activeRequestId });
  }, [canStop, activeRequestId]);

  /** 提交当前草稿，等待宿主确认后更新聊天记录和输入框。 */
  function submit(): void {
    // ref 同步更新，用于拦截 React 下次渲染前连续触发的提交。
    if (!canSubmit || pending.current !== null) return;
    const requestId = crypto.randomUUID();
    pending.current = { id: requestId, draft };
    setIsSubmitting(true);
    postToHost({ type: "submit", requestId, prompt });
  }

  /** 授权等候期间仍允许决定，决定绑定宿主给出的授权 ID。 */
  function decidePermission(allow: boolean): void {
    if (status === "awaitingPermission" && state?.authorization) {
      postToHost({ type: "decidePermission", authorizationId: state.authorization.id, allow });
    }
  }

  /** 请求宿主打开原生密钥输入框，Webview 不接收密钥。 */
  function configureApiKey(): void {
    if (canConfigure && pending.current === null && state?.runtime === "harness") {
      postToHost({ type: "configureApiKey" });
    }
  }

  /** 新会话使用空白草稿。宿主负责清除当前历史和文件引用。 */
  function newSession(): void {
    if (!canConfigure || pending.current !== null) return;
    setDraft("");
    postToHost({ type: "newSession" });
  }

  return {
    runtime: state?.runtime,
    messages: state?.messages ?? EMPTY_MESSAGES,
    attachments: state?.attachments ?? EMPTY_FILES,
    modelId: state?.modelId ?? INITIAL_MODEL.id,
    reasoningEffort: state?.reasoningEffort,
    contextResetAt: state?.contextResetAt,
    permissionMode: state?.permissionMode ?? "ask",
    context: state?.context,
    authorization: state?.authorization,
    status,
    stopping,
    stopped: state?.stopped === true,
    error: state?.error,
    draft,
    setDraft,
    canConfigure,
    canSubmit,
    canStop,
    isSubmitting,
    submit,
    stop,
    decidePermission,
    configureApiKey,
    pickFiles: () => postToHost({ type: "pickFiles" }),
    prepareEditorContext: (action: EditorContextAction) => postToHost({ type: "prepareEditorContext", action }),
    openAttachment: (fileId: string) => postToHost({ type: "openAttachment", fileId }),
    removeFile: (fileId: string) => postToHost({ type: "removeFile", fileId }),
    setModel: (modelId: ChatModelId) => postToHost({ type: "setModel", modelId }),
    setReasoningEffort: (effort: ReasoningEffort) => postToHost({ type: "setReasoningEffort", effort }),
    setPermission: (mode: PermissionMode) => postToHost({ type: "setPermission", mode }),
    newSession,
  };
}
