import { isToolApprovalId } from './toolApproval.ts';

export const TOOL_QUESTION_TIMEOUT_MS = 60_000;
export const MAX_QUESTION_ANSWER_LENGTH = 2_000;
const MAX_QUESTIONS = 5;
const MAX_QUESTION_OPTIONS = 8;
const INVISIBLE_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cf}\u2028\u2029]/u;

export type ToolQuestionOption = { readonly label: string; readonly description?: string };
export type ToolQuestionItem = {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly detail?: string;
  readonly options?: readonly ToolQuestionOption[];
  readonly multiSelect?: boolean;
};

export type ToolQuestion = {
  readonly id: string;
  readonly questions: readonly ToolQuestionItem[];
  readonly expiresAt: number;
};

export type ChatToolQuestion = ToolQuestion & { readonly requestId: string };
export type ToolQuestionAnswer = { id: string; selected: string[]; custom?: string };
export type ToolQuestionResponse = { answers: ToolQuestionAnswer[] } | { cancelled: true };
export type ToolQuestionOutcome = 'answered' | 'cancelled' | 'timeout';

/** 澄清只携带交互所需的普通文字，不接收 SDK 的审批或计划意图。 */
export function readToolQuestion(value: unknown): ToolQuestion | undefined {
  const request = record(value);
  if (!request || !isToolApprovalId(request.id) || typeof request.expiresAt !== 'number'
    || !Number.isSafeInteger(request.expiresAt) || request.expiresAt <= 0) return;
  const questions = readQuestionItems(request.questions);
  if (questions) return { id: request.id, questions, expiresAt: request.expiresAt };
}

export function readChatToolQuestion(value: unknown): ChatToolQuestion | undefined {
  const question = readToolQuestion(value);
  const requestId = record(value)?.requestId;
  if (question && isToolApprovalId(requestId)) return { ...question, requestId };
}

function readQuestionItems(value: unknown): ToolQuestionItem[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MAX_QUESTIONS) return;
  const questions: ToolQuestionItem[] = [];
  const questionIds = new Set<string>();
  for (const raw of value) {
    const item = record(raw);
    if (!item || !isToolApprovalId(item.id) || questionIds.has(item.id) || item.intent !== undefined
      || !questionText(item.question, 500) || !optionalText(item.header, 80) || !optionalText(item.detail, 1_000)
      || (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean')) return;
    const options = item.options === undefined ? undefined : readQuestionOptions(item.options);
    if (item.options !== undefined && !options) return;
    questionIds.add(item.id);
    questions.push({
      id: item.id, question: item.question,
      ...(item.header !== undefined && { header: item.header }),
      ...(item.detail !== undefined && { detail: item.detail }),
      ...(options?.length && { options }),
      ...(item.multiSelect === true && { multiSelect: true }),
    });
  }
  return questions;
}

function readQuestionOptions(value: unknown): ToolQuestionOption[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_QUESTION_OPTIONS) return;
  const options: ToolQuestionOption[] = [];
  const labels = new Set<string>();
  for (const raw of value) {
    const option = record(raw);
    if (!option || !questionText(option.label, 160, true) || !optionalText(option.description, 360)
      || labels.has(option.label)) return;
    labels.add(option.label);
    options.push({ label: option.label, ...(option.description !== undefined && { description: option.description }) });
  }
  return options;
}

/**
 * 验证中间传输格式。知道原题时再校验题目集合、选项和选择数，
 * 保证用户回答只作用于当前澄清，并按原题顺序提交。
 */
export function readToolQuestionResponse(
  value: unknown, questions?: readonly ToolQuestionItem[],
): ToolQuestionResponse | undefined {
  const response = record(value);
  if (!response) return;
  if (response.cancelled === true && response.answers === undefined) return { cancelled: true };
  if (response.cancelled !== undefined || !Array.isArray(response.answers)
    || !response.answers.length || response.answers.length > MAX_QUESTIONS) return;
  const answers = new Map<string, ToolQuestionAnswer>();
  for (const raw of response.answers) {
    const answer = record(raw);
    if (!answer || !isToolApprovalId(answer.id) || answers.has(answer.id)
      || !Array.isArray(answer.selected) || answer.selected.length > MAX_QUESTION_OPTIONS
      || !Array.from(answer.selected).every((label) => questionText(label, 160, true))
      || new Set(answer.selected).size !== answer.selected.length
      || !optionalText(answer.custom, MAX_QUESTION_ANSWER_LENGTH)
      || (!answer.selected.length && answer.custom === undefined)) return;
    answers.set(answer.id, {
      id: answer.id, selected: [...answer.selected],
      ...(answer.custom !== undefined && { custom: answer.custom.trim() }),
    });
  }
  if (!questions) return { answers: [...answers.values()] };
  if (questions.length !== answers.size) return;
  const ordered: ToolQuestionAnswer[] = [];
  for (const { id, options, multiSelect } of questions) {
    const answer = answers.get(id);
    if (!answer || (!multiSelect && answer.selected.length + Number(answer.custom !== undefined) !== 1)
      || answer.selected.some((selected) => !options?.some(({ label }) => label === selected))) return;
    ordered.push(answer);
  }
  return { answers: ordered };
}

export function isToolQuestionOutcome(value: unknown): value is ToolQuestionOutcome {
  return value === 'answered' || value === 'cancelled' || value === 'timeout';
}

function questionText(value: unknown, limit: number, singleLine = false): value is string {
  return typeof value === 'string' && value.length <= limit && !!value.trim() && !INVISIBLE_CONTROL.test(value)
    && (!singleLine || !/[\t\n\r]/u.test(value));
}

function optionalText(value: unknown, limit: number): value is string | undefined {
  return value === undefined || questionText(value, limit);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}
