import { CHAT_MODELS } from '../../shared/protocol/chat.ts';
import type { RunPrompt } from './ChatConversation.ts';

/**
 * 离线演示执行器。用本轮输入长度和获准文件的文本摘要展示实际传入的数据，
 * 不启动 Harness 或访问网络。
 */
export const runDemoPrompt: RunPrompt = async ({ prompt, modelId, files }) => {
  const model = CHAT_MODELS.find((option) => option.id === modelId);
  const lines = [
    `已收到 ${Array.from(prompt).length} 个字符。本轮选择：${model?.label ?? modelId}。`,
  ];
  if (files.length) {
    lines.push('', `已将 ${files.length} 个文件作为本轮上下文：`);
    for (const file of files) {
      const firstLine = file.content.trimStart().split(/\r?\n/, 1)[0];
      const excerpt = [...firstLine].slice(0, 96).join('');
      lines.push(`• ${file.path}\n  ${excerpt || '（空文件）'}`);
    }
  }
  return { ok: true, answer: lines.join('\n'), demo: true };
};
