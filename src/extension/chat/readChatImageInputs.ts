import {
  CHAT_IMAGE_MIME_TYPES,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES,
  matchesChatImageMimeType,
  readChatImageLabel,
  type ChatImageInput,
} from '../../shared/protocol/chatImages.ts';

const MAX_ENCODED_LENGTH = Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4;

/** 在宿主和 SDK worker 入口校验数量、编码、解码大小与栅格格式。 */
export function readChatImageInputs(value: unknown): ChatImageInput[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_CHAT_IMAGES) return;
  const images: ChatImageInput[] = [];
  for (const item of value) {
    const image = readImage(item);
    if (!image || images.some(({ id }) => id === image.id)) return;
    images.push(image);
  }
  return images;
}

function readImage(value: unknown): ChatImageInput | undefined {
  const label = readChatImageLabel(value);
  if (!label) return;
  const { type, data, mimeType } = value as Record<string, unknown>;
  const mime = CHAT_IMAGE_MIME_TYPES.find((candidate) => candidate === mimeType);
  if (type !== 'image' || !mime || typeof data !== 'string' || data.length === 0
    || data.length > MAX_ENCODED_LENGTH || data.length % 4 !== 0) return;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_CHAT_IMAGE_BYTES || !matchesChatImageMimeType(bytes, mime)
    || bytes.toString('base64') !== data) return;
  return { ...label, type, mimeType: mime, data };
}
