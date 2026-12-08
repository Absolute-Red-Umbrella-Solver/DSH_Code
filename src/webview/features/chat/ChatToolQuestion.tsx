import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, MessageCircleQuestionMark, X } from "lucide-react";
import {
  MAX_QUESTION_ANSWER_LENGTH, readToolQuestionResponse,
  type ToolQuestion, type ToolQuestionItem, type ToolQuestionResponse,
} from "../../../shared/protocol/userQuestion.ts";
import "./chatToolQuestion.css";

type DraftAnswer = { readonly selected: readonly string[]; readonly custom: string; readonly useCustom: boolean };
const EMPTY_ANSWER: DraftAnswer = { selected: [], custom: "", useCustom: false };

/** 显示一次模型澄清，使用原生表单控件保留键盘和读屏行为。 */
export function ChatToolQuestion({ question, respond }: {
  readonly question: ToolQuestion;
  readonly respond: (questionId: string, response: ToolQuestionResponse) => void;
}) {
  const { id, questions, expiresAt } = question;
  const [answers, setAnswers] = useState<ReadonlyMap<string, DraftAnswer>>(() => new Map());
  const [seconds, setSeconds] = useState(() => remainingSeconds(expiresAt));
  const [sent, setSent] = useState(false);
  const sending = useRef(false);
  const disabled = sent || seconds === 0;

  useEffect(() => {
    if (sent) return;
    const timer = window.setInterval(() => {
      const remaining = remainingSeconds(expiresAt);
      setSeconds(remaining);
      if (remaining === 0) window.clearInterval(timer);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [expiresAt, sent]);

  const response = toResponse(questions, answers);

  function updateAnswer(questionId: string, value: DraftAnswer): void {
    setAnswers((previous) => {
      const next = new Map(previous);
      next.set(questionId, value);
      return next;
    });
  }

  function send(value: ToolQuestionResponse): void {
    if (sending.current) return;
    if (!remainingSeconds(expiresAt)) {
      setSeconds(0);
      return;
    }
    sending.current = true;
    setSent(true);
    respond(id, value);
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (response) send(response);
  }

  return (
    <form aria-labelledby="tool-question-heading" className="permission-prompt chat-tool-question" onSubmit={submit}>
      <h2 className="permission-prompt__heading" id="tool-question-heading">
        <MessageCircleQuestionMark aria-hidden="true" size={15} />
        DeepSeek 需要澄清
      </h2>
      <div aria-label="问题列表" className="chat-tool-question__scroll" role="group" tabIndex={0}>
        {questions.map((item) => (
          <QuestionField key={item.id} question={item} answer={answers.get(item.id) ?? EMPTY_ANSWER}
            disabled={disabled} update={(answer) => updateAnswer(item.id, answer)} />
        ))}
      </div>
      <div className="chat-tool-question__footer">
        {disabled ? <span role="status">{sent ? "已提交" : "回答已超时"}</span>
          : <span role="timer" title="超时停止本轮">剩余 {seconds} 秒</span>}
        <div className="permission-prompt__actions">
          <button className="permission-prompt__button" disabled={disabled} type="button" onClick={() => send({ cancelled: true })}>
            <X aria-hidden="true" size={13} />取消本轮
          </button>
          <button className="permission-prompt__button permission-prompt__button--primary" disabled={disabled || !response} type="submit">
            <Check aria-hidden="true" size={13} />提交回答
          </button>
        </div>
      </div>
    </form>
  );
}

function QuestionField({ question, answer, disabled, update }: {
  readonly question: ToolQuestionItem;
  readonly answer: DraftAnswer;
  readonly disabled: boolean;
  readonly update: (answer: DraftAnswer) => void;
}) {
  const { id, header, detail, options, multiSelect } = question;
  const hasOptions = Boolean(options?.length);
  const name = `tool-question-${id}`;

  function choose(label: string, checked: boolean): void {
    if (!multiSelect) {
      update({ ...answer, selected: [label], useCustom: false });
      return;
    }
    const selected = checked ? [...answer.selected, label] : answer.selected.filter((item) => item !== label);
    update({ ...answer, selected });
  }

  return (
    <fieldset className="chat-tool-question__field" disabled={disabled}>
      <legend>{header && <span className="chat-tool-question__label">{header}</span>}{question.question}</legend>
      {detail && <p className="chat-tool-question__description">{detail}</p>}
      {options?.map(({ label, description }) => (
        <label className="chat-tool-question__option" key={label}>
          <input type={multiSelect ? "checkbox" : "radio"} name={name} checked={answer.selected.includes(label)}
            onChange={(event) => choose(label, event.currentTarget.checked)} />
          <span>{label}{description && <span className="chat-tool-question__description">{description}</span>}</span>
        </label>
      ))}
      {hasOptions && (
        <label className="chat-tool-question__option">
          <input type={multiSelect ? "checkbox" : "radio"} name={name} checked={answer.useCustom}
            onChange={(event) => update({ ...answer, useCustom: event.currentTarget.checked, selected: multiSelect ? answer.selected : [] })} />
          <span>自定义回答</span>
        </label>
      )}
      {(!hasOptions || answer.useCustom) && (
        <textarea aria-label="自由回答" className="chat-tool-question__text" maxLength={MAX_QUESTION_ANSWER_LENGTH}
          rows={2} value={answer.custom} onChange={(event) => update({ ...answer, custom: event.currentTarget.value })} />
      )}
    </fieldset>
  );
}

function toResponse(questions: readonly ToolQuestionItem[], drafts: ReadonlyMap<string, DraftAnswer>) {
  const answers = questions.map((item) => {
    const answer = drafts.get(item.id) ?? EMPTY_ANSWER;
    const useCustom = !item.options?.length || answer.useCustom;
    return { id: item.id, selected: answer.selected, ...(useCustom && { custom: answer.custom.trim() }) };
  });
  return readToolQuestionResponse({ answers }, questions);
}

function remainingSeconds(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1_000));
}
