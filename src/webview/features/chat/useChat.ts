import { useCallback, useEffect, useRef, useState } from "react";
import {
  CHAT_MODELS,
  MAX_PROMPT_LENGTH,
  supportsChatImages,
  type ChatAttachment,
  type ChatImageInput,
  type ChatMessage,
  type ChatModelId,
  type ChatState,
  type EditorContextAction,
  type PermissionMode,
  type ReasoningEffort,
  type WorkspaceToolPolicyChange,
} from "../../../shared/protocol/chat.ts";
import type { ToolApprovalDecision } from "../../../shared/protocol/toolApproval.ts";
import type { ToolQuestionResponse } from "../../../shared/protocol/userQuestion.ts";
import { postToHost, subscribeToHost } from "../../platform/vscode.ts";
import { ChatActionGate } from "./chatActionGate.ts";
import { applyChatActivity, readChatActivityUpdate, readChatCapabilities, readChatState, readEditorDraft, readNewSessionResult } from "./readChatState.ts";
import { useChatImages } from "./useChatImages.ts";

type SubmittedDraft = {
  readonly revision: number;
  readonly images: readonly ChatImageInput[];
  readonly attachments: readonly string[];
};
type TurnAction = {
  readonly kind: "turn";
  readonly id: string;
  readonly source?: SubmittedDraft;
  readonly retryFor?: string;
};
type ChatAction = TurnAction | { readonly kind: "newSession"; readonly id: string; readonly revision: number };

const SUBMIT_TIMEOUT = "未收到确认，可重试。";

const EMPTY_MESSAGES: readonly ChatMessage[] = [];
const EMPTY_FILES: readonly ChatAttachment[] = [];
const INITIAL_MODEL = CHAT_MODELS[0];

/**
 * 维护聊天快照与草稿，将提交、授权和设置操作交给扩展宿主。
 * @returns 面板所需的状态与交互命令。
 */
export function useChat() {
  const [state, setState] = useState<ChatState | null>(null);
  const [showToolActivity, setShowToolActivity] = useState(false);
  const [{ text: draft, revision }, setDraft] = useState({ text: "", revision: 0 });
  const [waiting, setWaiting] = useState<ChatAction["kind"]>();
  const [notice, setNotice] = useState<string>();
  const [timedOutTurn, setTimedOutTurn] = useState<TurnAction>();
  const [actions] = useState(() => new ChatActionGate<ChatAction>());
  const draftRevision = useRef(0);
  const lastUnqueued = useRef<TurnAction | undefined>(undefined);

  const prompt = draft.trim();
  const status = state?.status ?? "initializing";
  const activeRequestId = state?.activeRequestId;
  const attachments = state?.attachments ?? EMPTY_FILES;
  const stopping = state?.stopping === true;
  const canStop = status === "running" && activeRequestId !== undefined && !stopping;
  const canConfigure = state !== null && !waiting && status !== "running" && status !== "awaitingPermission";
  const workspaceToolPolicy = state?.workspaceToolPolicy ?? state?.toolScope;
  const imageDraft = useChatImages({
    supported: supportsChatImages(state?.runtime, state?.modelId),
    enabled: canConfigure,
  });
  const { images, clearImages } = imageDraft;
  const canSubmit = canConfigure && !imageDraft.loading && (images.length === 0 || imageDraft.supported)
    && (prompt.length > 0 || images.length > 0) && prompt.length <= MAX_PROMPT_LENGTH;

  useEffect(() => {
    let supportsToolActivity = false;
    function clearDraftIfUnchanged(revision: number): boolean {
      if (draftRevision.current !== revision) return false;
      setDraft({ text: "", revision: ++draftRevision.current });
      return true;
    }

    function receive(data: unknown): void {
      const capabilities = readChatCapabilities(data);
      if (capabilities) {
        supportsToolActivity = capabilities.toolActivity;
        setShowToolActivity(supportsToolActivity);
        return;
      }
      if (supportsToolActivity) {
        const update = readChatActivityUpdate(data);
        if (update) {
          setState((current) => applyChatActivity(current, update));
          return;
        }
      }
      const reset = readNewSessionResult(data);
      if (reset) {
        const action = actions.confirm("newSession", reset.requestId, true);
        if (action?.kind !== "newSession") return;
        setWaiting(undefined);
        if (reset.accepted) {
          lastUnqueued.current = undefined;
          setTimedOutTurn(undefined);
          if (clearDraftIfUnchanged(action.revision)) clearImages();
        } else {
          setNotice("当前无法新建对话，草稿已保留。");
        }
        return;
      }
      const suggested = readEditorDraft(data);
      if (suggested) {
        if (!actions.busy) {
          const nextRevision = ++draftRevision.current;
          setDraft((current) => ({ text: current.text.trim() ? current.text : suggested, revision: nextRevision }));
        }
        return;
      }
      const next = readChatState(data);
      if (!next) return;

      const receipt = next.submission;
      const completed = receipt && actions.confirm("turn", receipt.id, true);
      const unqueued = lastUnqueued.current;
      if (completed?.kind === "turn") {
        setWaiting(undefined);
        if (receipt?.accepted) {
          lastUnqueued.current = undefined;
          if (completed.source) {
            const unchanged = clearDraftIfUnchanged(completed.source.revision);
            if (!completed.retryFor || unchanged) clearImages(completed.source.images);
          }
        }
      } else if (next.activeRequestId && actions.confirm("turn", next.activeRequestId, false)) {
        // 宿主已受理，包括等待附件授权。此时无需继续等待接收确认。
        setWaiting(undefined);
      } else if (receipt?.accepted && unqueued?.id === receipt.id && !actions.busy) {
        // 超时后宿主仍可能接收原消息。只处理对应草稿，避免迟到回执清掉后续编辑。
        lastUnqueued.current = undefined;
        setTimedOutTurn(undefined);
        setNotice((current) => current === SUBMIT_TIMEOUT ? undefined : current);
        if (unqueued.source && clearDraftIfUnchanged(unqueued.source.revision)) {
          clearImages(unqueued.source.images);
        }
      }

      setState(next);
    }

    // 宿主可能立即回复 ready，先订阅可以接住首个快照。
    const unsubscribe = subscribeToHost(receive);
    postToHost({ type: "ready" });
    return () => {
      unsubscribe();
      actions.clear();
    };
  }, [actions, clearImages]);

  /** 带上当前轮次标识，避免已过时的停止操作影响下一轮。 */
  const stop = useCallback((): void => {
    if (canStop && activeRequestId) postToHost({ type: "cancel", requestId: activeRequestId });
  }, [canStop, activeRequestId]);

  /** 提交当前草稿，等待宿主确认后更新聊天记录和输入框。 */
  function submit(): void {
    if (!canSubmit) return;
    const previous = timedOutTurn;
    // 相同草稿沿用超时请求 ID，避免宿主其实已收到时重复运行。
    const rejected = state?.submission?.id === previous?.id && state?.submission?.accepted === false;
    const requestId = previous && !previous.retryFor && !rejected && draftMatches(previous.source)
      ? previous.id : crypto.randomUUID();
    const source = { revision: draftRevision.current, images, attachments: attachments.map(({ id }) => id) };
    const action: TurnAction = { kind: "turn", id: requestId, source };
    if (!startAction(action)) return;
    lastUnqueued.current = action;
    postToHost({ type: "submit", requestId, prompt, ...(images.length && { images }) });
  }

  function startAction(action: ChatAction): boolean {
    // 同步占位，拦截 React 下次渲染前的重复操作。
    if (!actions.start(action, (lost) => {
      setWaiting(undefined);
      setTimedOutTurn(lost.kind === "turn" ? lost : undefined);
      setNotice(lost.kind === "turn" ? SUBMIT_TIMEOUT : "未收到新建确认，草稿已保留。");
    })) return false;
    setTimedOutTurn(undefined);
    setWaiting(action.kind);
    setNotice(undefined);
    return true;
  }

  function draftMatches(source?: SubmittedDraft): boolean {
    return source !== undefined && source.revision === revision && source.images === images
      && source.attachments.length === attachments.length
      && source.attachments.every((id, index) => id === attachments[index].id);
  }

  const effectiveNotice = notice === SUBMIT_TIMEOUT && state?.submission?.id === timedOutTurn?.id
    ? undefined : notice;
  const failedRequestId = state?.retry?.requestId;
  const canRetryDraft = effectiveNotice === SUBMIT_TIMEOUT && !timedOutTurn?.retryFor && draftMatches(timedOutTurn?.source);
  const canRetry = canConfigure && (effectiveNotice === undefined || effectiveNotice === SUBMIT_TIMEOUT)
    && (canRetryDraft && canSubmit || Boolean(failedRequestId));

  /** 失败重试由宿主按原提交还原引用，当前编辑中的草稿独立保留。 */
  function retry(): void {
    if (!canRetry) return;
    if (canRetryDraft && canSubmit) {
      submit();
      return;
    }
    if (!failedRequestId) return;
    const requestId = timedOutTurn?.retryFor === failedRequestId ? timedOutTurn.id : crypto.randomUUID();
    const original = lastUnqueued.current;
    const source = original?.id === failedRequestId && draftMatches(original.source) ? original.source : undefined;
    const action: TurnAction = { kind: "turn", id: requestId, source, retryFor: failedRequestId };
    if (!startAction(action)) return;
    lastUnqueued.current = action;
    postToHost({ type: "retry", requestId, failedRequestId });
  }

  /** 授权等候期间仍允许决定，决定绑定宿主给出的授权 ID。 */
  function decidePermission(allow: boolean): void {
    if (status === "awaitingPermission" && state?.authorization) {
      postToHost({ type: "decidePermission", authorizationId: state.authorization.id, allow });
    }
  }

  /** 决定只绑定当前工具审批，不经过附件授权通道。 */
  function decideToolApproval(approvalId: string, decision: ToolApprovalDecision): void {
    if (status === "running" && !stopping && state?.toolApproval?.id === approvalId && !state.toolApproval.submitted) {
      postToHost({ type: "decideToolApproval", approvalId, decision });
    }
  }

  /** 只提交策略意图，以宿主确认后的快照作为开关状态。 */
  function setWorkspaceToolPolicy(change: WorkspaceToolPolicyChange): void {
    if (canConfigure && !actions.busy && state?.runtime === "harness" && workspaceToolPolicy?.mode === "workspace") {
      postToHost({ type: "setWorkspaceToolPolicy", ...change });
    }
  }

  /** 请求宿主打开原生密钥输入框，Webview 不接收密钥。 */
  function configureApiKey(): void {
    if (canConfigure && !actions.busy && state?.runtime === "harness") {
      postToHost({ type: "configureApiKey" });
    }
  }

  /** 宿主确认新建后才清除当前草稿。 */
  function newSession(): void {
    if (!canConfigure) return;
    const requestId = crypto.randomUUID();
    if (startAction({ kind: "newSession", id: requestId, revision: draftRevision.current })) {
      postToHost({ type: "newSession", requestId });
    }
  }

  function answerToolQuestion(questionId: string, response: ToolQuestionResponse): void {
    if (status === "running" && !stopping && state?.toolQuestion?.id === questionId) {
      postToHost({ type: "answerToolQuestion", questionId, response });
    }
  }

  return {
    runtime: state?.runtime,
    showToolActivity,
    toolScope: state?.toolScope,
    workspaceToolPolicy,
    messages: state?.messages ?? EMPTY_MESSAGES,
    attachments,
    modelId: state?.modelId ?? INITIAL_MODEL.id,
    reasoningEffort: state?.reasoningEffort,
    contextResetAt: state?.contextResetAt,
    permissionMode: state?.permissionMode ?? "ask",
    context: state?.context,
    authorization: state?.authorization,
    toolApproval: stopping ? undefined : state?.toolApproval,
    toolApprovalResult: state?.toolApprovalResult,
    toolQuestion: stopping ? undefined : state?.toolQuestion,
    answerToolQuestion,
    status,
    stopping,
    stopped: state?.stopped === true,
    error: effectiveNotice ?? state?.error,
    canRetry,
    retry,
    draft,
    setDraft: (value: string) => {
      setDraft({ text: value, revision: ++draftRevision.current });
      setNotice(undefined);
    },
    imageDraft,
    canConfigure,
    canSubmit,
    canStop,
    isSubmitting: waiting === "turn",
    submit,
    stop,
    decidePermission,
    decideToolApproval,
    setWorkspaceToolPolicy,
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
