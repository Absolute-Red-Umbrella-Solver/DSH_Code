import type { ContextUsage } from "../../../shared/protocol/chat.ts";

const compactTokenCount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/**
 * 呈现实际用量与有效上限，悬停时区分 SDK 上报、目录回退和演示估算。
 * @param context 宿主提供的上下文快照，首次握手前为空。
 * @param catalogLimit 本地 SDK 模型目录中已知的窗口，用于补全尚未上报的上限。
 */
export function ContextUsageMeter({ context, catalogLimit }: {
  readonly context?: ContextUsage;
  readonly catalogLimit?: number;
}) {
  if (!context) return <div className="chat-context">正在读取用量</div>;
  const { usedTokens, source } = context;
  const limitTokens = context.limitTokens ?? catalogLimit ?? null;
  if (usedTokens === null && limitTokens === null) {
    return <div className="chat-context" title="上下文用量和模型上限尚未上报">上下文未上报</div>;
  }

  const isEstimate = source === "estimate";
  const usedLabel = usedTokens === null ? "用量未上报" : `${isEstimate ? "估算" : "用量"} ${formatTokenCount(usedTokens)}`;
  const limitLabel = limitTokens === null ? "上限未上报" : formatTokenCount(limitTokens);
  const usedDetails = usedTokens === null ? "用量未上报" : `${isEstimate ? "估算用量" : "SDK 用量"} ${usedTokens.toLocaleString("zh-CN")} tokens`;
  const limitSource = isEstimate ? "演示上限" : context.limitTokens === null ? "模型目录上限" : "SDK 上报上限";
  const limitDetails = limitTokens === null ? "模型上限未上报" : `${limitSource} ${limitTokens.toLocaleString("zh-CN")} tokens`;
  const details = `${usedDetails}，${limitDetails}`;

  return (
    <div className="chat-context" title={details}>
      {usedTokens !== null && limitTokens !== null ? (
        <progress
          aria-label={details}
          className="chat-context__meter"
          max={limitTokens}
          value={Math.min(usedTokens, limitTokens)}
        />
      ) : <span className="chat__sr-only">{details}</span>}
      <span aria-hidden="true" className="chat-context__value">
        <span>{usedLabel}</span>
        <span>/ {limitLabel}</span>
      </span>
    </div>
  );
}

/** 紧凑数字用于窄侧栏，悬停说明仍提供完整用量。 */
export function formatTokenCount(value: number): string {
  return compactTokenCount.format(value);
}
