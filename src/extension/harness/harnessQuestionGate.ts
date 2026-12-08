import type { SdkUserQuestionRequest, SdkUserQuestionResult } from '@deepseek-ai/dsh-sdk-client';
import {
  TOOL_QUESTION_TIMEOUT_MS, readToolQuestion, readToolQuestionResponse, type ToolQuestion, type ToolQuestionOutcome,
} from '../../shared/protocol/userQuestion.ts';
import type { HarnessWorkerMessage } from './workerProtocol.ts';

type QuestionEvent = Extract<HarnessWorkerMessage, { type: 'question' | 'questionResolved' }>;
type PendingQuestion = {
  readonly question: ToolQuestion;
  readonly settle: (outcome: ToolQuestionOutcome, result: SdkUserQuestionResult) => void;
};
const CANCELLED = { cancelled: true } as const;

/** 单轮澄清按 SDK 会话、请求 ID 和时间窗结算。 */
export class HarnessQuestionGate {
  private readonly signal: AbortSignal;
  private readonly publish: (event: QuestionEvent) => void;
  private readonly stop: () => void;
  private sessionId?: string;
  private pending?: PendingQuestion;

  constructor(signal: AbortSignal, publish: (event: QuestionEvent) => void, stop: () => void) {
    this.signal = signal;
    this.publish = publish;
    this.stop = stop;
  }

  get busy(): boolean {
    return this.pending !== undefined;
  }

  bind(sessionId: string): void {
    this.sessionId = sessionId;
  }

  async ask(value: SdkUserQuestionRequest, sdkSignal: AbortSignal): Promise<SdkUserQuestionResult> {
    const sessionId = this.sessionId;
    if (!sessionId || value.sessionId !== sessionId || this.pending || this.signal.aborted || sdkSignal.aborted) return CANCELLED;
    const question = readToolQuestion({
      id: value.requestId, questions: value.questions, expiresAt: Date.now() + TOOL_QUESTION_TIMEOUT_MS,
    });
    if (!question) return CANCELLED;

    return new Promise((resolve) => {
      const settle = (outcome: ToolQuestionOutcome, result: SdkUserQuestionResult) => {
        if (this.pending?.question !== question) return;
        this.pending = undefined;
        clearTimeout(timer);
        this.signal.removeEventListener('abort', onAbort);
        sdkSignal.removeEventListener('abort', onAbort);
        this.publish({ type: 'questionResolved', id: question.id, outcome });
        resolve(result);
      };
      const onAbort = () => settle('cancelled', CANCELLED);
      const timer = setTimeout(() => this.stopPending('timeout'), TOOL_QUESTION_TIMEOUT_MS);
      this.pending = { question, settle };
      this.signal.addEventListener('abort', onAbort, { once: true });
      sdkSignal.addEventListener('abort', onAbort, { once: true });
      this.publish({ type: 'question', sessionId, question });
    });
  }

  decide(id: unknown, value: unknown): void {
    const pending = this.pending;
    if (!pending || pending.question.id !== id || this.signal.aborted) return;
    if (Date.now() >= pending.question.expiresAt) return this.stopPending('timeout');
    const result = readToolQuestionResponse(value, pending.question.questions);
    if (!result) return;
    if ('cancelled' in result) this.stopPending('cancelled');
    else pending.settle('answered', result);
  }

  close(): void {
    this.pending?.settle('cancelled', CANCELLED);
    this.sessionId = undefined;
  }

  private stopPending(outcome: 'cancelled' | 'timeout'): void {
    const pending = this.pending;
    if (!pending) return;
    pending.settle(outcome, CANCELLED);
    // 在 SDK 恢复执行前同步开始关闭，避免取消被当成普通工具结果后继续操作。
    this.stop();
  }
}
