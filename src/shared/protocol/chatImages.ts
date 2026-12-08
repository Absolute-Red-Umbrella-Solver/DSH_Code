/** 图片随本轮输入传输。侧栏历史只保留本地引用标签。 */
export const MAX_CHAT_IMAGES = 3;
export const MAX_CHAT_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_CHAT_IMAGE_NAME_LENGTH = 128;
export const CHAT_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ChatImageMimeType = (typeof CHAT_IMAGE_MIME_TYPES)[number];

export type ChatImageLabel = {
  readonly id: string;
  readonly name: string;
};

export type ChatImageInput = ChatImageLabel & {
  readonly type: 'image';
  readonly mimeType: ChatImageMimeType;
  /** 唯一接受标准、有填充的 Base64，不包含 data URL 前缀。 */
  readonly data: string;
};

const UNSAFE_NAME_CHARACTERS = /[/\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

export function sanitizeChatImageName(value: string): string {
  return value.replace(UNSAFE_NAME_CHARACTERS, '').trim().slice(0, MAX_CHAT_IMAGE_NAME_LENGTH).trimEnd() || '图片';
}

/** 从宿主快照或存储中提取可显示标签，丢弃额外字段。 */
export function readChatImageLabel(value: unknown): ChatImageLabel | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, name } = value as Record<string, unknown>;
  if (typeof id === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(id)
    && typeof name === 'string' && name.length <= MAX_CHAT_IMAGE_NAME_LENGTH && name === sanitizeChatImageName(name)) {
    return { id, name };
  }
}

export function readChatImageLabels(value: unknown): ChatImageLabel[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_CHAT_IMAGES) return;
  const labels: ChatImageLabel[] = [];
  for (const item of value) {
    const label = readChatImageLabel(item);
    if (!label || labels.some(({ id }) => id === label.id)) return;
    labels.push(label);
  }
  return labels;
}

/** 检查开头的栅格格式签名，实际图像解码和像素限制由 Harness SDK 负责。 */
export function matchesChatImageMimeType(bytes: Uint8Array, mimeType: ChatImageMimeType): boolean {
  switch (mimeType) {
    case 'image/png': return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
    case 'image/jpeg': return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case 'image/webp': return matchesAscii(bytes, 0, 'RIFF') && matchesAscii(bytes, 8, 'WEBP');
    case 'image/gif': return matchesAscii(bytes, 0, 'GIF87a') || matchesAscii(bytes, 0, 'GIF89a');
  }
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}
