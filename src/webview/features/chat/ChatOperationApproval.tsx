import { useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from "react";
import { ChevronDown, FilePenLine, ShieldAlert, ShieldCheck, ShieldOff, Terminal, type LucideIcon } from "lucide-react";
import type { WorkspaceToolPolicyChange, WorkspaceToolScope } from "../../../shared/protocol/chat.ts";
import { TOOL_APPROVAL_PANEL_ID } from "./ChatToolApproval.tsx";
import "./chatOperationApproval.css";

type Props = {
  readonly policy?: WorkspaceToolScope;
  readonly canConfigure: boolean;
  readonly pending: boolean;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly showApproval: () => void;
  readonly setPolicy: (change: WorkspaceToolPolicyChange) => void;
};

/** 展示下一轮的工具策略；有待审请求时，入口改为定位当次审批。 */
export function ChatOperationApproval({ policy, canConfigure, pending, triggerRef, showApproval, setPolicy }: Props) {
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const expanded = open && !pending;
  const available = policy?.mode === "workspace";
  const writeEnabled = available && policy.writeEnabled === true;
  const commandEnabled = available && policy.commandEnabled === true;
  const Icon = pending ? ShieldAlert : available ? ShieldCheck : ShieldOff;
  const summary = pending ? "待审批" : !available ? "操作权限不可用"
    : writeEnabled && commandEnabled ? "文件写入和命令执行逐次审批"
    : writeEnabled ? "文件写入逐次审批" : commandEnabled ? "命令执行逐次审批" : "工具只读";

  useLayoutEffect(() => {
    if (!open) return;
    if (pending) {
      triggerRef.current?.focus();
      setOpen(false);
    } else {
      const firstControl = panel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
      (firstControl ?? panel.current)?.focus();
    }
  }, [open, pending, triggerRef]);

  function closeAndFocus(): void {
    triggerRef.current?.focus();
    setOpen(false);
  }

  function changePolicy(change: WorkspaceToolPolicyChange): void {
    closeAndFocus();
    setPolicy(change);
  }

  function closeOnBlur(event: FocusEvent<HTMLDivElement>): void {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }

  function closeOnEscape(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Escape" || !expanded) return;
    event.preventDefault();
    event.stopPropagation();
    closeAndFocus();
  }

  return (
    <div className="chat-operation-approval" onBlur={closeOnBlur} onKeyDown={closeOnEscape}>
      <button
        aria-controls={pending ? TOOL_APPROVAL_PANEL_ID : expanded ? panelId : undefined}
        aria-description={summary}
        aria-expanded={pending ? undefined : expanded}
        aria-haspopup={pending ? undefined : "dialog"}
        aria-label="操作审批"
        className="choice-menu__trigger chat-operation-approval__trigger"
        data-awaiting-approval={pending || undefined}
        onClick={() => pending ? showApproval() : setOpen(!open)}
        ref={triggerRef}
        title={`操作审批 · ${summary}`}
        type="button"
      >
        <Icon aria-hidden="true" size={14} />
        <span aria-hidden="true" className="chat-operation-approval__trigger-label">{pending ? "待审批" : "操作审批"}</span>
        {!pending && <ChevronDown aria-hidden="true" className="choice-menu__chevron" size={11} />}
      </button>
      {expanded && (
        <div
          aria-label="工作区操作权限"
          className="choice-menu__panel choice-menu__panel--right chat-operation-approval__panel"
          id={panelId}
          ref={panel}
          role="dialog"
          tabIndex={-1}
        >
          <div className="chat-operation-approval__header">
            <h2>工作区操作权限</h2>
            {available && <span>{canConfigure ? "更改后下一轮生效" : "当前轮次进行中"}</span>}
          </div>
          {available ? (
            <>
              <PolicySwitch
                detail="仅在本地首个工作区文件夹内创建或编辑文件"
                disabled={!canConfigure}
                enabled={writeEnabled}
                icon={FilePenLine}
                label="文件写入"
                onToggle={() => changePolicy({ tool: "write", enabled: !writeEnabled })}
              />
              <PolicySwitch
                detail="以本机权限运行，可访问工作区外的文件和网络"
                disabled={!canConfigure}
                enabled={commandEnabled}
                icon={Terminal}
                label="命令执行"
                onToggle={() => changePolicy({ tool: "command", enabled: !commandEnabled })}
              />
            </>
          ) : (
            <p className="chat-operation-approval__unavailable">
              <ShieldOff aria-hidden="true" size={14} />
              <span>{policy?.reason ?? "当前工作区的操作权限不可用。"}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function PolicySwitch({ detail, disabled, enabled, icon: Icon, label, onToggle }: {
  readonly detail: string;
  readonly disabled: boolean;
  readonly enabled: boolean;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onToggle: () => void;
}) {
  return (
    <button
      aria-checked={enabled}
      aria-description={`${enabled ? "逐次审批" : "已关闭"}。${detail}。`}
      aria-label={label}
      className="chat-operation-approval__option"
      disabled={disabled}
      onClick={onToggle}
      role="switch"
      type="button"
    >
      <Icon aria-hidden="true" size={16} />
      <span aria-hidden="true" className="chat-operation-approval__copy">
        <strong>{label}</strong>
        <span>{detail}</span>
      </span>
      <span aria-hidden="true" className="chat-operation-approval__switch">
        <span className="chat-operation-approval__track" />
        <span>{enabled ? "逐次审批" : "关闭"}</span>
      </span>
    </button>
  );
}
