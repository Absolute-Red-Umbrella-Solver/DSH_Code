import {
  CHAT_IMAGE_MIME_TYPES,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES,
  matchesChatImageMimeType,
  sanitizeChatImageName,
  type ChatImageInput,
} from "../../../shared/protocol/chat.ts";

export class ChatImageError extends Error {}

/** 检查整批文件的格式、体积和名额，通过后才读取内容。 */
export async function readDraftImages(files: readonly File[], imageCount: number): Promise<readonly ChatImageInput[]> {
  if (files.length + imageCount > MAX_CHAT_IMAGES) {
    throw new ChatImageError(`每条消息最多添加 ${MAX_CHAT_IMAGES} 张图片。`);
  }

  const candidates = files.map((file) => {
    const mimeType = CHAT_IMAGE_MIME_TYPES.find((supported) => supported === file.type);
    if (!mimeType) throw new ChatImageError("请选择 PNG、JPEG、WebP 或 GIF 图片。");
    if (file.size === 0) throw new ChatImageError("图片为空，请重新选择。");
    if (file.size > MAX_CHAT_IMAGE_BYTES) throw new ChatImageError("单张图片不能超过 2 MiB。");
    return { file, mimeType };
  });

  return Promise.all(candidates.map(async ({ file, mimeType }): Promise<ChatImageInput> => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!matchesChatImageMimeType(bytes, mimeType)) throw new ChatImageError("图片内容与文件类型不符。");
    return {
      type: "image",
      id: crypto.randomUUID(),
      name: sanitizeChatImageName(file.name),
      mimeType,
      data: toBase64(bytes),
    };
  }));
}

/** 分批转换字节，避免较大的图片超过函数参数数量上限。 */
function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 8192;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
  }
  return btoa(parts.join(""));
}
