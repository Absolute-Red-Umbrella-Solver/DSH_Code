const MAX_CHAT_URL_LENGTH = 4_096;
const MAX_CHAT_PATH_LENGTH = 1_024;
const UNSAFE_URL_CHARACTERS = /[\\\s\p{Cc}\p{Cf}]/u;
const PATH_SEGMENT = /^[\p{L}\p{M}\p{N}_.()[\]@+,' -]+$/u;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9\u00b2\u00b3\u00b9]) *(?:[.]|$)/iu;
const LINE_REFERENCE = /:([1-9][0-9]*)(?:-([1-9][0-9]*))?$/u;
const BARE_FILE_NAME = /^(?:license|readme|notice|changelog|makefile|dockerfile|containerfile|gemfile|rakefile|gradlew)$/iu;
const BARE_FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|mdx?|txt|json[cl]?|ya?ml|toml|ini|cfg|conf|lock|xml|html?|s?css|less|vue|svelte|sql|csv|tsv|java|kt|kts|gradle|go|rs|rb|pyi?|php|cs|fsx?|swift|[ch]|cc|cpp|hpp|sh|bash|zsh|fish|ps1|ps[dm]1|bat|cmd|mod|sum|rst)$/iu;

export type WorkspaceChatLink = {
  readonly relativePath: string;
  readonly line?: number;
  readonly endLine?: number;
};

/** 只接受不含凭据或控制字符的绝对 HTTP(S) 地址，并返回确认框使用的规范地址。 */
export function readExternalChatUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_CHAT_URL_LENGTH || UNSAFE_URL_CHARACTERS.test(value)) return;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password && url.href.length <= MAX_CHAT_URL_LENGTH) return url.href;
  } catch {
    // 无法解析的地址只作为消息文本展示。
  }
}

/** 统一分隔符并拒绝绝对路径、穿越及 Windows 设备名等非普通文件名。 */
export function normalizeWorkspaceRelativePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_CHAT_PATH_LENGTH) return;
  const portable = value.replaceAll('\\', '/');
  const relativePath = portable.startsWith('./') ? portable.slice(2) : portable;
  const safe = relativePath.split('/').every((segment) =>
    PATH_SEGMENT.test(segment) && segment === segment.trim() && !segment.endsWith('.') &&
    !WINDOWS_DEVICE_NAME.test(segment));
  if (safe) return relativePath;
}

/**
 * 从回复的内联代码识别形似工作区文件的内容，并解析可选的一基行号和结束行。
 * 无法识别时保留普通内联代码。宿主实际打开前仍需要检查文件存在性和工作区归属。
 */
export function readWorkspaceChatLink(value: unknown): WorkspaceChatLink | undefined {
  if (typeof value !== 'string' || value.length > MAX_CHAT_PATH_LENGTH) return;
  const location = LINE_REFERENCE.exec(value);
  const candidate = location ? value.slice(0, location.index) : value;
  const relativePath = normalizeWorkspaceRelativePath(candidate);
  if (!relativePath || !looksLikeFile(candidate, relativePath)) return;
  if (!location) return { relativePath };

  const line = Number(location[1]);
  const endLine = location[2] === undefined ? undefined : Number(location[2]);
  if (!Number.isSafeInteger(line) || (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < line))) {
    return;
  }
  return endLine === undefined ? { relativePath, line } : { relativePath, line, endLine };
}

/** 未含目录段的内容只匹配常见文件名，避免将普通成员访问表达式渲染为可点击路径。 */
function looksLikeFile(candidate: string, relativePath: string): boolean {
  return /[/\\]/.test(candidate) || relativePath.startsWith('.') ||
    BARE_FILE_NAME.test(relativePath) || BARE_FILE_EXTENSION.test(relativePath);
}
