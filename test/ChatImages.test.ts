import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGES } from '../src/shared/protocol/chat.ts';
import { readDraftImages } from '../src/webview/features/chat/readDraftImages.ts';

const component = new URL('../src/webview/features/chat/ChatImages.tsx', import.meta.url);
const styles = new URL('../src/webview/features/chat/chatImages.css', import.meta.url);
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === styles.href) return { format: 'module', source: '', shortCircuit: true };
    if (url === component.href) {
      const { code } = transformSync(readFileSync(component, 'utf8'), { loader: 'tsx', jsx: 'automatic' });
      return { format: 'module', source: code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { ChatImageDraftList, ChatImagePicker, ChatImageReferences } = await import(
  '../src/webview/features/chat/ChatImages.tsx'
).finally(() => hooks.deregister());

const PNG_DATA = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_DATA, 'base64');

function png(name = '截图.png'): File {
  return new File([PNG_BYTES], name, { type: 'image/png' });
}

test('将图片保序转换为 SDK 可用的 MIME 和标准 Base64', async () => {
  const images = await readDraftImages([png('第一张.png'), png('第二张.png')], 1);
  assert.deepEqual(images.map(({ name }) => name), ['第一张.png', '第二张.png']);
  assert.equal(new Set(images.map(({ id }) => id)).size, images.length);
  for (const { type, mimeType, data } of images) {
    assert.equal(type, 'image');
    assert.equal(mimeType, 'image/png');
    assert.equal(data, PNG_DATA);
  }
});

test('整批图片在读取前检查剩余名额、文件格式和大小', async () => {
  let reads = 0;
  class TrackedFile extends File {
    override arrayBuffer(): Promise<ArrayBuffer> {
      reads++;
      return super.arrayBuffer();
    }
  }
  const valid = new TrackedFile([PNG_BYTES], '有效.png', { type: 'image/png' });
  const oversized = new File([new Uint8Array(MAX_CHAT_IMAGE_BYTES + 1)], '超大.png', { type: 'image/png' });
  await assert.rejects(readDraftImages([valid, oversized], 0), /2 MiB/u);
  await assert.rejects(readDraftImages([valid], MAX_CHAT_IMAGES), /最多添加 3 张/u);
  await assert.rejects(readDraftImages([valid, new File(['<svg/>'], '截图.svg', { type: 'image/svg+xml' })], 0), /PNG/u);
  await assert.rejects(readDraftImages([valid, new File([], '空.png', { type: 'image/png' })], 0), /图片为空/u);
  assert.equal(reads, 0);
  await assert.rejects(readDraftImages([new File(['伪造的内容'], '截图.png', { type: 'image/png' })], 0), /内容与文件类型不符/u);
});

test('图片尺寸上限是包含值，编码后的大图仍保留全部字节', async () => {
  const bytes = new Uint8Array(MAX_CHAT_IMAGE_BYTES);
  bytes.set(PNG_BYTES);
  const [image] = await readDraftImages([new File([bytes], '边界.png', { type: 'image/png' })], 0);
  assert.deepEqual(Buffer.from(image.data, 'base64'), Buffer.from(bytes));
});

test('草稿展示本地缩略预览，已发消息只显示图片名称', () => {
  const image = { id: 'screenshot', type: 'image', name: '<截图>.png', mimeType: 'image/png', data: PNG_DATA } as const;
  const draft = renderToStaticMarkup(createElement(ChatImageDraftList, { images: [image], disabled: false, remove() {} }));
  assert.match(draft, /<img[^>]+src="data:image\/png;base64,/u);
  assert.match(draft, /aria-label="移除图片 &lt;截图&gt;\.png"/u);
  const history = renderToStaticMarkup(createElement(ChatImageReferences, { images: [image] }));
  assert.match(history, /&lt;截图&gt;\.png/u);
  assert.doesNotMatch(history, /<img|data:image|<截图>/u);
});

test('不支持图片的模型禁用图片入口并说明原因', () => {
  const html = renderToStaticMarkup(createElement(ChatImagePicker, { enabled: true, supported: false, addFiles() {} }));
  assert.match(html, /<button[^>]+aria-label="添加图片"[^>]+disabled=""[^>]+title="当前模型不支持图片"/u);
  assert.match(html, /accept="image\/png,image\/jpeg,image\/webp,image\/gif"/u);
});
