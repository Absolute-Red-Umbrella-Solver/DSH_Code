import {
  CHAT_MODELS,
  EDITOR_CONTEXT_ACTIONS,
  HARNESS_CHAT_MODELS,
  MAX_CLIPBOARD_TEXT_LENGTH,
  MAX_PROMPT_LENGTH,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type WebviewToHostMessage,
} from '../../shared/protocol/chat.ts';
import { readExternalChatUrl, readWorkspaceChatLink } from '../../shared/protocol/chatLinks.ts';
import { isToolApprovalId } from '../../shared/protocol/toolApproval.ts';
import { readToolQuestionResponse } from '../../shared/protocol/userQuestion.ts';
import { isTurnChangePath, isTurnReviewId } from '../../shared/protocol/turnChanges.ts';
import { readChatImageInputs } from '../chat/readChatImageInputs.ts';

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
    case 'configureApiKey':
    case 'configureWorkspaceTools':
      return { type: value.type };
    case 'setWorkspaceToolPolicy':
      if ('tool' in value && (value.tool === 'write' || value.tool === 'command')
        && 'enabled' in value && typeof value.enabled === 'boolean') {
        return { type: 'setWorkspaceToolPolicy', tool: value.tool, enabled: value.enabled };
      }
      break;
    case 'submit': {
      if (!('requestId' in value) || !isMessageId(value.requestId)
        || !('prompt' in value) || typeof value.prompt !== 'string'
        || value.prompt.length > MAX_PROMPT_LENGTH) {
        return undefined;
      }
      const prompt = value.prompt.trim();
      const hasImages = 'images' in value && value.images !== undefined;
      const images = hasImages ? readChatImageInputs(value.images) : undefined;
      if ((hasImages && !images) || (!prompt && !images?.length)) return undefined;
      return { type: 'submit', requestId: value.requestId, prompt, ...(images?.length && { images }) };
    }
    case 'newSession':
      if ('requestId' in value && isMessageId(value.requestId)) {
        return { type: 'newSession', requestId: value.requestId };
      }
      break;
    case 'retry':
      if ('requestId' in value && isMessageId(value.requestId)
        && 'failedRequestId' in value && isMessageId(value.failedRequestId) && value.requestId !== value.failedRequestId) {
        return { type: 'retry', requestId: value.requestId, failedRequestId: value.failedRequestId };
      }
      break;
    case 'removeFile':
    case 'openAttachment':
      if ('fileId' in value && isMessageId(value.fileId)) {
        return value.type === 'removeFile'
          ? { type: 'removeFile', fileId: value.fileId }
          : { type: 'openAttachment', fileId: value.fileId };
      }
      break;
    case 'prepareEditorContext': {
      const action = 'action' in value && EDITOR_CONTEXT_ACTIONS.find((option) => option === value.action);
      return action ? { type: 'prepareEditorContext', action } : undefined;
    }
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
    case 'openTurnDiff':
      if ('reviewId' in value && isTurnReviewId(value.reviewId) && 'path' in value && isTurnChangePath(value.path)) {
        return { type: 'openTurnDiff', reviewId: value.reviewId, path: value.path };
      }
      break;
    case 'revertTurn':
      if ('reviewId' in value && isTurnReviewId(value.reviewId)) return { type: 'revertTurn', reviewId: value.reviewId };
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
    case 'setReasoningEffort': {
      const effort = 'effort' in value && REASONING_EFFORTS.find((option) => option === value.effort);
      return effort ? { type: 'setReasoningEffort', effort } : undefined;
    }
    case 'decidePermission':
      if ('authorizationId' in value && isMessageId(value.authorizationId)
        && 'allow' in value && typeof value.allow === 'boolean') {
        return { type: 'decidePermission', authorizationId: value.authorizationId, allow: value.allow };
      }
      break;
    case 'decideToolApproval':
      if ('approvalId' in value && isToolApprovalId(value.approvalId)
        && 'decision' in value && (value.decision === 'allow' || value.decision === 'deny')) {
        return { type: 'decideToolApproval', approvalId: value.approvalId, decision: value.decision };
      }
      break;
    case 'answerToolQuestion': {
      if (!('questionId' in value) || !isToolApprovalId(value.questionId) || !('response' in value)) break;
      const response = readToolQuestionResponse(value.response);
      if (response) return { type: 'answerToolQuestion', questionId: value.questionId, response };
      break;
    }
  }
  return undefined;
}

/** 标识只在当前会话或提交中使用，禁止把路径或任意对象当作宿主标识。 */
function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value);
}
