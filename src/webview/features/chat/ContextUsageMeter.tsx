import { ChevronUp } from "lucide-react";
import type { ContextUsage } from "../../../shared/protocol/chat.ts";
import {
  totalChatInputTokens, totalChatTokens, type ChatTokenUsage,
} from "../../../shared/protocol/chatUsage.ts";
import "./contextUsage.css";

const compactTokenCount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const exactTokenCount = new Intl.NumberFormat("zh-CN");
const BREAKDOWN = [
  ["未缓存输入", "inputTokens"],
  ["输出", "outputTokens"],
  ["缓存读", "cacheReadTokens"],
  ["缓存写", "cacheWriteTokens"],
] as const;

/**
 * 呈现窗口用量、最近一轮和会话累计。可悬停看精确数字，也可展开明细。
 * @param context 宿主提供的上下文快照，首次握手前为空。
 * @param catalogLimit 本地 SDK 模型目录中已知的窗口，用于补全尚未上报的上限。
 */
export function ContextUsageMeter({ context, catalogLimit }: {
  readonly context?: ContextUsage;
  readonly catalogLimit?: number;
}) {
  if (!context) return <div className="chat-context">正在读取用量</div>;
  const { usedTokens, source, turn, session } = context;
  const limitTokens = context.limitTokens ?? catalogLimit ?? null;
  if (usedTokens === null && limitTokens === null && !turn && !session) {
    return <div className="chat-context" title="上下文用量和模型上限尚未上报">上下文未上报</div>;
  }

  const isEstimate = source === "estimate";
  const usedLabel = usedTokens === null ? "窗口未上报" : `${isEstimate ? "估算" : "窗口"} ${formatTokenCount(usedTokens)}`;
  const limitLabel = limitTokens === null ? "上限未上报" : formatTokenCount(limitTokens);
  const usedDetails = usedTokens === null ? "窗口用量未上报"
    : `${isEstimate ? "估算用量" : "最近一次请求的输入"} ${exactTokenCount.format(usedTokens)} tokens`;
  const limitSource = isEstimate ? "演示上限" : context.limitTokens === null ? "模型目录上限" : "SDK 上报上限";
  const limitDetails = limitTokens === null ? "模型上限未上报" : `${limitSource} ${exactTokenCount.format(limitTokens)} tokens`;
  const windowDetails = `${usedDetails}，${limitDetails}`;

  const windowUsage = (
    <>
      {usedTokens !== null && limitTokens !== null ? (
        <progress
          aria-label={windowDetails}
          className="chat-context__meter"
          max={limitTokens}
          value={Math.min(usedTokens, limitTokens)}
        />
      ) : <span className="chat__sr-only">{windowDetails}</span>}
      <span aria-hidden="true" className="chat-context__value">
        <span>{usedLabel}</span>
        <span>/ {limitLabel}</span>
      </span>
    </>
  );
  if (!turn && !session) return <div className="chat-context" title={windowDetails}>{windowUsage}</div>;

  const title = [windowDetails, usageDetails("本轮", turn), usageDetails("会话累计", session)].join("\n");
  return (
    <details className="chat-context chat-context--detailed">
      <summary className="chat-context__summary" title={title}>
        <span className="chat-context__window">{windowUsage}</span>
        <span className="chat-context__totals">
          <span>本轮 {formatUsageTotal(turn)}</span>
          <span>累计 {formatUsageTotal(session)}</span>
          <ChevronUp aria-hidden="true" className="chat-context__toggle" size={12} />
        </span>
      </summary>
      <div className="chat-context__details">
        <p>{windowDetails}</p>
        <UsageBreakdown label="本轮" usage={turn} />
        <UsageBreakdown label="会话累计" usage={session} />
      </div>
    </details>
  );
}

function UsageBreakdown({ label, usage }: { readonly label: string; readonly usage?: ChatTokenUsage }) {
  if (!usage) return <p>{label}未上报</p>;
  return (
    <dl className="chat-context__breakdown">
      <dt>{label}</dt><dd>{exactTokenCount.format(totalChatTokens(usage))} tokens</dd>
      <dt>输入合计</dt><dd>{exactTokenCount.format(totalChatInputTokens(usage))}</dd>
      {BREAKDOWN.map(([name, key]) => (
        <div className="chat-context__metric" key={key}>
          <dt>{name}</dt><dd>{exactTokenCount.format(usage[key])}</dd>
        </div>
      ))}
    </dl>
  );
}

function usageDetails(label: string, usage?: ChatTokenUsage): string {
  if (!usage) return `${label}未上报`;
  const fields = BREAKDOWN.map(([name, key]) => `${name} ${exactTokenCount.format(usage[key])}`);
  return `${label}已上报 ${exactTokenCount.format(totalChatTokens(usage))} tokens，${fields.join("，")}`;
}

function formatUsageTotal(usage?: ChatTokenUsage): string {
  return usage ? formatTokenCount(totalChatTokens(usage)) : "未上报";
}

/** 紧凑数字用于窄侧栏，悬停说明仍提供完整用量。 */
export function formatTokenCount(value: number): string {
  return compactTokenCount.format(value);
}
