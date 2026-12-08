import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatImageInput } from "../../../shared/protocol/chat.ts";
import { ChatImageError, readDraftImages } from "./readDraftImages.ts";

const EMPTY_IMAGES: readonly ChatImageInput[] = [];
const UNSUPPORTED_IMAGE = "当前模型不支持图片。";

/** 图片字节仅存在于当前草稿。请求标识隔离迟到的异步读取结果。 */
export function useChatImages({ supported, enabled }: { readonly supported: boolean; readonly enabled: boolean }) {
  const [images, setImages] = useState(EMPTY_IMAGES);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const reading = useRef<symbol | undefined>(undefined);

  useEffect(() => () => { reading.current = undefined; }, []);

  async function addFiles(files: readonly File[]): Promise<void> {
    if (!files.length || !enabled || reading.current !== undefined) return;
    if (!supported) {
      setError(UNSUPPORTED_IMAGE);
      return;
    }

    const request = Symbol();
    reading.current = request;
    setLoading(true);
    setError(undefined);
    try {
      const added = await readDraftImages(files, images.length);
      if (reading.current === request) setImages((current) => [...current, ...added]);
    } catch (cause) {
      if (reading.current === request) {
        setError(cause instanceof ChatImageError ? cause.message : "无法读取图片，请重新选择。");
      }
    } finally {
      if (reading.current === request) {
        reading.current = undefined;
        setLoading(false);
      }
    }
  }

  /** 确认提交后按 ID 删除已发送图片。新建会话确认时同时作废正在读取的文件。 */
  const clearImages = useCallback((sent?: readonly ChatImageInput[]): void => {
    if (sent) {
      if (sent.length) {
        const ids = new Set(sent.map(({ id }) => id));
        setImages((current) => current.filter(({ id }) => !ids.has(id)));
      }
      return;
    }
    reading.current = undefined;
    setImages(EMPTY_IMAGES);
    setLoading(false);
    setError(undefined);
  }, []);

  function removeImage(id: string): void {
    if (!enabled) return;
    setImages((current) => current.filter((image) => image.id !== id));
    setError(undefined);
  }

  const visibleError = supported && error === UNSUPPORTED_IMAGE ? undefined : error;
  return { images, supported, loading, error: visibleError, addFiles, removeImage, clearImages };
}
