import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Check, Clock3, ShieldAlert, X, type LucideIcon } from "lucide-react";
import type {
  ChatToolApproval as PendingToolApproval, ChatToolApprovalResult as ApprovalResult, ToolApprovalDecision,
} from "../../../shared/protocol/toolApproval.ts";
import "./chatToolApproval.css";

export const TOOL_APPROVAL_PANEL_ID = "tool-approval-panel";
const RESULT_LABELS = {
  approved: { icon: Check, label: "已批准" },
  rejected: { icon: X, label: "已拒绝" },
  expired: { icon: Clock3, label: "审批已超时" },
  cancelled: { icon: X, label: "审批已取消" },
  blocked: { icon: ShieldAlert, label: "权限校验未通过" },
} satisfies Record<ApprovalResult["status"], { icon: LucideIcon; label: string }>;

/** 工具审批只提交一次决定，拒绝、超时与停止由宿主结算。 */
export function ChatToolApproval({ approval, decide, panelRef, returnFocusRef }: {
  readonly approval: PendingToolApproval;
  readonly decide: (approvalId: string, decision: ToolApprovalDecision) => void;
  readonly panelRef?: RefObject<HTMLElement | null>;
  readonly returnFocusRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { id, expiresAt } = approval;
  const [seconds, setSeconds] = useState(() => secondsUntil(expiresAt));
  const [decisionSent, setDecisionSent] = useState(false);
  const sending = useRef(false);
  const submitted = approval.submitted === true || decisionSent;

  const registerPanel = useCallback((panel: HTMLElement | null) => {
    if (!panel) return;
    if (panelRef) panelRef.current = panel;
    return () => {
      if (panelRef) panelRef.current = null;
      // 在卡片移除前检查焦点，保留输入框或工具栏里已经移动的焦点。
      if (panel.contains(panel.ownerDocument.activeElement)) returnFocusRef?.current?.focus();
    };
  }, [panelRef, returnFocusRef]);

  useEffect(() => {
    if (submitted) return;
    const timer = window.setInterval(() => {
      const remaining = secondsUntil(expiresAt);
      setSeconds(remaining);
      if (remaining === 0) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt, submitted]);

  function choose(decision: ToolApprovalDecision): void {
    if (sending.current || submitted) return;
    if (Date.now() >= expiresAt) {
      setSeconds(0);
      return;
    }
    sending.current = true;
    setDecisionSent(true);
    const panel = panelRef?.current;
    if (panel?.contains(panel.ownerDocument.activeElement)) panel.focus();
    decide(id, decision);
  }

  const disabled = submitted || seconds === 0;
  const status = submitted ? "已提交决定" : "审批已超时";
  const isCommand = approval.toolName === "run_command";
  return (
    <section
      aria-labelledby="tool-approval-heading"
      className="permission-prompt chat-tool-approval"
      id={TOOL_APPROVAL_PANEL_ID}
      ref={registerPanel}
      tabIndex={-1}
    >
      <div className="chat-tool-approval__header">
        <h2 className="permission-prompt__heading" id="tool-approval-heading">
          <ShieldAlert aria-hidden="true" size={15} />
          {isCommand ? "工作区命令审批" : "工作区写入审批"}
        </h2>
        {!disabled && <span>待审批</span>}
      </div>
      {isCommand && (
        <p className="chat-tool-approval__notice">以本机用户权限运行，可访问工作区外的文件和网络。文件改动无法通过面板撤销。</p>
      )}
      <div aria-label="审批详情" className="chat-tool-approval__details" role="group" tabIndex={0}>
        {isCommand ? (
          <>
            <pre aria-label="待执行命令" className="chat-tool-approval__command" dir="ltr"><code>{approval.command.text}</code></pre>
            <p>工作目录 <code dir="ltr">{approval.command.directory}</code></p>
          </>
        ) : (
          <>
            <p>工具 <code>{approval.toolName}</code></p>
            {approval.paths.length > 0 ? (
              <ul aria-label="目标文件" className="chat-tool-approval__paths">
                {approval.paths.map((path) => <li key={path}><code>{path}</code></li>)}
              </ul>
            ) : <p>未提供目标路径</p>}
          </>
        )}
        <p>模型理由 {approval.reason}</p>
      </div>
      <div className="chat-tool-approval__footer">
        {disabled
          ? <span role="status">{status}</span>
          : <span role="timer" title="超时自动拒绝">剩余 {seconds} 秒</span>}
        <div className="permission-prompt__actions">
          <button className="permission-prompt__button" disabled={disabled} onClick={() => choose("deny")} type="button">
            <X aria-hidden="true" size={13} />
            拒绝
          </button>
          <button
            className="permission-prompt__button permission-prompt__button--primary"
            disabled={disabled}
            onClick={() => choose("allow")}
            type="button"
          >
            <Check aria-hidden="true" size={13} />
            允许一次
          </button>
        </div>
      </div>
    </section>
  );
}

/** 审批结果独立于工具活动，避免把允许一次误当成写入或命令执行成功。 */
export function ChatToolApprovalResult({ result }: { readonly result?: ApprovalResult }) {
  const feedback = result && RESULT_LABELS[result.status];
  return (
    <div className="chat-tool-approval-result" data-approval-status={result?.status} role="status">
      {result && feedback && (
        <>
          <feedback.icon aria-hidden="true" size={14} />
          <span>{result.toolName === "run_command" ? "命令审批" : "写入审批"} · <strong>{feedback.label}</strong></span>
        </>
      )}
    </div>
  );
}

function secondsUntil(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
}
