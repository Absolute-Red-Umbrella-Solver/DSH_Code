import { useRef, type ChangeEvent } from "react";
import { Image as ImageIcon, ImagePlus, X } from "lucide-react";
import {
  CHAT_IMAGE_MIME_TYPES,
  type ChatImageInput,
  type ChatImageLabel,
} from "../../../shared/protocol/chat.ts";
import "./chatImages.css";

/** 文件选择器与粘贴、拖放共用草稿读取器。 */
export function ChatImagePicker({ enabled, supported, addFiles }: {
  readonly enabled: boolean;
  readonly supported: boolean;
  readonly addFiles: (files: readonly File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);

  function selectFiles(event: ChangeEvent<HTMLInputElement>): void {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    addFiles(files);
  }

  const title = supported ? "添加图片" : "当前模型不支持图片";
  return (
    <>
      <input accept={CHAT_IMAGE_MIME_TYPES.join(",")} hidden multiple onChange={selectFiles} ref={input} type="file" />
      <button
        aria-label="添加图片"
        className="chat-icon-button chat-composer__pick-image"
        disabled={!enabled || !supported}
        onClick={() => input.current?.click()}
        title={title}
        type="button"
      >
        <ImagePlus aria-hidden="true" size={14} />
      </button>
    </>
  );
}

/** 草稿缩略预览使用本地图片字节和固定尺寸，删除操作按 ID 定位。 */
export function ChatImageDraftList({ images, disabled, remove }: {
  readonly images: readonly ChatImageInput[];
  readonly disabled: boolean;
  readonly remove: (id: string) => void;
}) {
  if (!images.length) return null;
  return (
    <ul aria-label="待发送的图片" className="chat-image-previews">
      {images.map((image) => (
        <li className="chat-image-preview" key={image.id}>
          <img
            alt=""
            className="chat-image-preview__thumbnail"
            src={`data:${image.mimeType};base64,${image.data}`}
          />
          <span className="chat-chip__text" title={image.name}>{image.name}</span>
          <button
            aria-label={`移除图片 ${image.name}`}
            className="chat-icon-button chat-chip__remove"
            disabled={disabled}
            onClick={() => remove(image.id)}
            title={`移除图片 ${image.name}`}
            type="button"
          >
            <X aria-hidden="true" size={12} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** 历史消息仅显示图片引用名称。 */
export function ChatImageReferences({ images }: { readonly images: readonly ChatImageLabel[] }) {
  if (!images.length) return null;
  return (
    <ul aria-label="该消息附带的图片" className="chat__message-files">
      {images.map((image) => (
        <li className="chat-chip" key={image.id} title={image.name}>
          <ImageIcon aria-hidden="true" size={12} />
          <span className="chat-chip__text">{image.name}</span>
        </li>
      ))}
    </ul>
  );
}
