import type { Readable } from 'node:stream';
import type { ToolApprovalName, ToolApprovalOutcome } from '../../shared/protocol/toolApproval.ts';
import type { HarnessLaunch } from './readHarnessLaunch.ts';

const STDERR_LINES = 200;
const MAX_LINE_LENGTH = 8_192;
const HIDDEN = '[已脱敏]';
const MAX_APPROVAL_AUDIT = 100;
type ApprovalAudit = { readonly toolName: ToolApprovalName; readonly outcome: ToolApprovalOutcome; readonly at: number };

/**
 * 保留工作进程最近的已脱敏诊断。每个 stderr 流独立处理 UTF-8 分块和对应轮次的凭据。
 * 仅供宿主输出频道使用，不写入聊天记录或 Webview。
 */
export class HarnessDiagnostics {
  private readonly lines: string[] = new Array(STDERR_LINES);
  private nextLine = 0;
  private count = 0;
  private launch?: HarnessLaunch;
  private readonly approvals: ApprovalAudit[] = [];

  get lastLaunch(): HarnessLaunch | undefined {
    return this.launch;
  }

  get stderr(): readonly string[] {
    const first = (this.nextLine + STDERR_LINES - this.count) % STDERR_LINES;
    return Array.from({ length: this.count }, (_, index) => this.lines[(first + index) % STDERR_LINES]);
  }

  get approvalAudit(): readonly ApprovalAudit[] {
    return this.approvals.slice();
  }

  /** 审批诊断只保存工具名、结果和时间，不保存理由、路径或正文。 */
  recordApproval(toolName: ToolApprovalName, outcome: ToolApprovalOutcome): void {
    this.approvals.push({ toolName, outcome, at: Date.now() });
    if (this.approvals.length > MAX_APPROVAL_AUDIT) this.approvals.shift();
  }

  /** 启动时记下实际配置，以便诊断自动回退后的运行。 */
  recordLaunch(launch: HarnessLaunch): void {
    this.launch = launch;
  }

  /** 在完整行脱敏前暂存有限长度的尾段。超长行整行丢弃，避免泄露刚好被截断的凭据。 */
  captureStderr(stream: Readable, env: NodeJS.ProcessEnv): void {
    const redact = createHarnessRedactor(env);
    let pending = '';
    let oversized = false;
    const append = (text: string) => {
      if (oversized) return;
      if (pending.length + text.length > MAX_LINE_LENGTH) {
        oversized = true;
        pending = '';
      } else {
        pending += text;
      }
    };
    const flush = () => {
      if (oversized) this.push('[已省略过长的 stderr 行]');
      else if (pending.trim()) this.push(redact(pending));
      pending = '';
      oversized = false;
    };

    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      let offset = 0;
      for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', offset)) {
        append(chunk.slice(offset, end));
        flush();
        offset = end + 1;
      }
      append(chunk.slice(offset));
    });
    stream.once('close', flush);
    stream.once('end', flush);
  }

  private push(line: string): void {
    this.lines[this.nextLine] = line;
    this.nextLine = (this.nextLine + 1) % STDERR_LINES;
    this.count = Math.min(STDERR_LINES, this.count + 1);
  }
}

/** 覆盖工作进程收到的凭据、端点和证书配置值，包括 URI 或 JSON 转义形式。 */
export function createHarnessRedactor(
  env: NodeJS.ProcessEnv, { redactAssignments = true } = {},
): (line: string) => string {
  const secretValues = [env.DEEPSEEK_API_KEY, env.DEEPSEEK_BASE_URL, env.NODE_EXTRA_CA_CERTS]
    .filter((value): value is string => Boolean(value?.trim()))
    .flatMap((value) => [value, value.trim(), JSON.stringify(value).slice(1, -1), encodeURIValue(value)]);
  const literals = [...new Set(secretValues)].sort((a, b) => b.length - a.length);
  return (line) => {
    let text = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]/g, '');
    // CLI 可打印环境或请求头。整行隐藏可以覆盖引号、任意格式的值和连接凭据。
    if (/\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|password|secret|token)["']?\s*[:=]/i.test(text)
      || (redactAssignments && (/\b(?:env|environment)["']?\s*[:=]/i.test(text)
        || /\b[A-Z_][A-Z0-9_]+["']?\s*=/.test(text)
        || /["'][A-Z_][A-Z0-9_]+["']\s*:/.test(text)))) return HIDDEN;
    // 先隐藏完整的带查询或用户信息的链接，再替换已知端点，避免残留查询参数。
    text = text.replace(/https?:\/\/[^\s"'<>]*[@?][^\s"'<>]*/gi, HIDDEN);
    for (const literal of literals) text = text.replaceAll(literal, HIDDEN);
    return text.replace(/\bsk-[a-z\d_-]{8,}\b/gi, HIDDEN);
  };
}

function encodeURIValue(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return value;
  }
}
