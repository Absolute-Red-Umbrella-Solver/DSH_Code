import {
  createContext,
  memo,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
} from "react";
import { Check, Copy } from "lucide-react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { readExternalChatUrl, readWorkspaceChatLink } from "../../../shared/protocol/chatLinks.ts";
import "./messageMarkdown.css";

export type MessageMarkdownActions = {
  readonly openExternal: (url: string) => void;
  readonly openFile: (path: string) => void;
  readonly copyCode: (text: string) => void;
};

type ElementProps<Tag extends "a" | "code" | "pre"> = ComponentPropsWithoutRef<Tag> & ExtraProps;
const Actions = createContext<MessageMarkdownActions | undefined>(undefined);
const AllowPathButton = createContext(true);

// 多条回复共享同一套高亮语法；未声明语言的代码保持纯文本。
const highlight = rehypeHighlight({ detect: false });
const highlightCodeBlocks = () => highlight;

/** 外链由宿主确认，DOM 中不保留能绕过确认的 href。 */
function ExternalLink({ href, children }: ElementProps<"a">) {
  const actions = useContext(Actions);
  const url = readExternalChatUrl(href);
  return (
    <AllowPathButton value={false}>
      {url && actions ? (
        <button className="chat-markdown__link" onClick={() => actions.openExternal(url)} title={url} type="button">
          {children}
        </button>
      ) : children}
    </AllowPathButton>
  );
}

/** 只让独立的行内代码触发路径打开，避免在代码块或其他按钮内嵌套交互。 */
function MarkdownCode({ className, children }: ElementProps<"code">) {
  const actions = useContext(Actions);
  const allowPath = useContext(AllowPathButton);
  const code = <code className={className}>{children}</code>;
  if (!allowPath || !actions || typeof children !== "string" || !readWorkspaceChatLink(children)) return code;
  return (
    <button className="chat-markdown__link" onClick={() => actions.openFile(children)} title={children} type="button">
      {code}
    </button>
  );
}

/** 高亮只增加标记。复制读取代码文本，并去掉 Markdown 转换器附加的一个换行。 */
function CodeBlock({ children, node }: ElementProps<"pre">) {
  const actions = useContext(Actions);
  const block = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const codeNode = node?.children[0];
  const classes = codeNode?.type === "element" ? codeNode.properties.className : undefined;
  const language = Array.isArray(classes)
    ? classes.find((name) => typeof name === "string" && /^language-[\w+-]{1,32}$/i.test(name))
    : undefined;
  const label = typeof language === "string" ? language.slice("language-".length) : "代码";

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_800);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy(): Promise<void> {
    const text = block.current?.querySelector("code")?.textContent;
    if (text === undefined || text === null) return;
    const source = text.endsWith("\n") ? text.slice(0, -1) : text;
    try {
      await navigator.clipboard.writeText(source);
      setCopied(true);
    } catch {
      actions?.copyCode(source);
    }
  }

  const CopyIcon = copied ? Check : Copy;
  const copyLabel = copied ? "已复制代码" : "复制代码";
  return (
    <div className="chat-markdown__block">
      <div className="chat-markdown__block-bar">
        <span className="chat-markdown__language" title={label}>{label}</span>
        <button
          aria-label={copyLabel}
          className="chat-icon-button chat-markdown__copy"
          onClick={() => void copy()}
          title={copyLabel}
          type="button"
        >
          <CopyIcon aria-hidden="true" size={14} />
        </button>
        <span aria-live="polite" className="chat__sr-only">{copied ? copyLabel : ""}</span>
      </div>
      <AllowPathButton value={false}>
        <pre aria-label={language ? `${label} 代码块` : "代码块"} ref={block} role="region" tabIndex={0}>{children}</pre>
      </AllowPathButton>
    </div>
  );
}

/** 用固定类名保留表格对齐，避免 JSX 转换器产生内联样式。 */
function TableCell({ children, node }: ComponentPropsWithoutRef<"td" | "th"> & ExtraProps) {
  const Cell = node?.tagName === "th" ? "th" : "td";
  const align = node?.properties.align;
  const className = align === "left" || align === "right" || align === "center"
    ? `chat-markdown__cell--${align}`
    : undefined;
  return <Cell className={className}>{children}</Cell>;
}

const components: Components = {
  a: ExternalLink,
  code: MarkdownCode,
  pre: CodeBlock,
  img: ({ alt }) => alt ? <span>{alt}</span> : null,
  table: ({ children }) => (
    <div aria-label="表格" className="chat-markdown__table" role="region" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  td: TableCell,
  th: TableCell,
};

/** 渲染模型回复。原始 HTML 和图片资源不得进入 Webview 的 DOM。 */
export const MessageMarkdown = memo(function MessageMarkdown({
  content,
  actions,
}: {
  readonly content: string;
  readonly actions: MessageMarkdownActions;
}) {
  return (
    <Actions value={actions}>
      <div className="chat-markdown">
        <ReactMarkdown
          components={components}
          rehypePlugins={[highlightCodeBlocks]}
          remarkPlugins={[remarkGfm]}
          skipHtml
          urlTransform={(url, key) => key === "href" ? readExternalChatUrl(url) : undefined}
        >
          {content}
        </ReactMarkdown>
      </div>
    </Actions>
  );
});
