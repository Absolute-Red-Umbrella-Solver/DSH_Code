/** 模型上报的四项用量，未缓存输入与缓存读写互不重叠。 */
export type ChatTokenUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
};

/** 在 IPC、磁盘和界面的边界验证计数并剔除未声明字段。 */
export function readChatTokenUsage(value: unknown): ChatTokenUsage | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = value as Record<string, unknown>;
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens)
    || !isTokenCount(cacheReadTokens) || !isTokenCount(cacheWriteTokens)) return;
  const usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  if (Number.isSafeInteger(totalChatTokens(usage))) return usage;
}

/** 合并已上报的用量。超过安全整数范围时无法准确显示总计。 */
export function addChatTokenUsage(
  current: ChatTokenUsage | undefined, delta: ChatTokenUsage,
): ChatTokenUsage | undefined {
  if (!current) return readChatTokenUsage(delta);
  return readChatTokenUsage({
    inputTokens: current.inputTokens + delta.inputTokens,
    outputTokens: current.outputTokens + delta.outputTokens,
    cacheReadTokens: current.cacheReadTokens + delta.cacheReadTokens,
    cacheWriteTokens: current.cacheWriteTokens + delta.cacheWriteTokens,
  });
}

export function totalChatInputTokens(usage: ChatTokenUsage): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

export function totalChatTokens(usage: ChatTokenUsage): number {
  return totalChatInputTokens(usage) + usage.outputTokens;
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
