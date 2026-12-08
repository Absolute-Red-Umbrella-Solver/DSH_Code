import { useEffect, useRef, useState } from "react";
import { Check, ShieldAlert, X } from "lucide-react";
import type { ChatToolApproval as PendingToolApproval, ToolApprovalDecision } from "../../../shared/protocol/toolApproval.ts";
import "./chatToolApproval.css";

/** 工具审批只提交一次决定，拒绝、超时与停止由宿主结算。 */
export function ChatToolApproval({ approval, decide }: {
  readonly approval: PendingToolApproval;
  readonly decide: (approvalId: string, decision: ToolApprovalDecision) => void;
}) {
  const { id, expiresAt } = approval;
  const [seconds, setSeconds] = useState(() => secondsUntil(expiresAt));
  const [submitted, setSubmitted] = useState(false);
  const sending = useRef(false);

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
    if (sending.current) return;
    if (Date.now() >= expiresAt) {
      setSeconds(0);
      return;
    }
    sending.current = true;
    setSubmitted(true);
    decide(id, decision);
  }

  const disabled = submitted || seconds === 0;
  const status = submitted ? "已提交决定" : "审批已超时";
  return (
    <section aria-labelledby="tool-approval-heading" className="permission-prompt chat-tool-approval">
      <h2 className="permission-prompt__heading" id="tool-approval-heading">
        <ShieldAlert aria-hidden="true" size={15} />
        工作区写入审批
      </h2>
      <div aria-label="审批详情" className="chat-tool-approval__details" role="group" tabIndex={0}>
        <p>工具 <code>{approval.toolName}</code></p>
        {approval.paths.length > 0 ? (
          <ul aria-label="目标文件" className="chat-tool-approval__paths">
            {approval.paths.map((path) => <li key={path}><code>{path}</code></li>)}
          </ul>
        ) : <p>未提供目标路径</p>}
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

function secondsUntil(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
}
