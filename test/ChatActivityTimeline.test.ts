import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const component = new URL('../src/webview/features/chat/ChatActivityTimeline.tsx', import.meta.url);
const styles = new URL('../src/webview/features/chat/chatActivity.css', import.meta.url);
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
const { ChatActivityTimeline } = await import('../src/webview/features/chat/ChatActivityTimeline.tsx')
  .finally(() => hooks.deregister());

test('卡片默认折叠并按顺序渲染失败、成功和取消状态，摘要始终是纯文本', () => {
  const html = renderToStaticMarkup(createElement(ChatActivityTimeline, {
    activities: [
      { id: 'search', tool: 'grep', status: 'failed', summary: '搜索 <script>', reason: '路径不在当前工作区。' },
      { id: 'read', tool: 'read', status: 'succeeded', summary: '已读取文件', files: ['src/main.ts'], durationMs: 1080 },
      { id: 'glob', tool: 'glob', status: 'cancelled', summary: '查找文件' },
    ],
  }));
  assert.match(html, /<ol aria-label="工具活动"/u);
  assert.match(html, /<details class="chat-activity chat-activity--failed">[\s\S]*<details class="chat-activity chat-activity--succeeded">[\s\S]*<details class="chat-activity chat-activity--cancelled">/u);
  assert.doesNotMatch(html, /\sopen=|<script/u);
  assert.match(html, /搜索 &lt;script&gt;/u);
  assert.match(html, /路径不在当前工作区。/u);
  assert.match(html, /<code>src\/main.ts<\/code>/u);
  assert.match(html, /1.1 s/u);
  assert.match(html, /已取消/u);
});
