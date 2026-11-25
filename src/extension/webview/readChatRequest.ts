import {
  CHAT_MODELS,
  HARNESS_CHAT_MODELS,
  MAX_CLIPBOARD_TEXT_LENGTH,
  MAX_PROMPT_LENGTH,
  PERMISSION_MODES,
  type WebviewToHostMessage,
} from '../../shared/protocol/chat.ts';
import { readExternalChatUrl, readWorkspaceChatLink } from '../../shared/protocol/chatLinks.ts';

/**
 * 在宿主入口校验 Webview 消息，并构造只包含允许字段的新对象。
 * @param value Webview 传来的未校验数据。
 * @returns 规范化后的请求。未知命令、无效选项、错误标识或无效输入返回 undefined。
 */
export function readChatRequest(value: unknown): WebviewToHostMessage | undefined {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    return undefined;
  }
  switch (value.type) {
    case 'ready':
    case 'pickFiles':
    case 'newSession':
    case 'configureApiKey':
      return { type: value.type };
    case 'submit': {
      if (!('requestId' in value) || !isMessageId(value.requestId)
        || !('prompt' in value) || typeof value.prompt !== 'string'
        || value.prompt.length > MAX_PROMPT_LENGTH) {
        return undefined;
      }
      const prompt = value.prompt.trim();
      return prompt ? { type: 'submit', requestId: value.requestId, prompt } : undefined;
    }
    case 'removeFile':
      if ('fileId' in value && isMessageId(value.fileId)) {
        return { type: 'removeFile', fileId: value.fileId };
      }
      break;
    case 'cancel':
      if ('requestId' in value && isMessageId(value.requestId)) {
        return { type: 'cancel', requestId: value.requestId };
      }
      break;
    case 'openExternal': {
      const url = 'url' in value && readExternalChatUrl(value.url);
      return url ? { type: 'openExternal', url } : undefined;
    }
    case 'openFile':
      if ('path' in value && typeof value.path === 'string' && readWorkspaceChatLink(value.path)) {
        return { type: 'openFile', path: value.path };
      }
      break;
    case 'copyCode':
      if ('text' in value && typeof value.text === 'string' && value.text.length <= MAX_CLIPBOARD_TEXT_LENGTH) {
        return { type: 'copyCode', text: value.text };
      }
      break;
    case 'setPermission': {
      const mode = 'mode' in value && PERMISSION_MODES.find((option) => option === value.mode);
      return mode ? { type: 'setPermission', mode } : undefined;
    }
    case 'setModel': {
      const model = 'modelId' in value
        && [...CHAT_MODELS, ...HARNESS_CHAT_MODELS].find((option) => option.id === value.modelId);
      return model ? { type: 'setModel', modelId: model.id } : undefined;
    }
    case 'decidePermission':
      if ('authorizationId' in value && isMessageId(value.authorizationId)
        && 'allow' in value && typeof value.allow === 'boolean') {
        return { type: 'decidePermission', authorizationId: value.authorizationId, allow: value.allow };
      }
      break;
  }
  return undefined;
}

/** 标识只在当前会话或提交中使用，禁止把路径或任意对象当作宿主标识。 */
function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value);
}
