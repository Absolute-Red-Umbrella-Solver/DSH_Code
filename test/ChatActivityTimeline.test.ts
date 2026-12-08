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

test('写卡片和汇总展示统计、文件 diff 和撤销入口', () => {
  const change = { operation: 'update', added: 3, removed: 2 } as const;
  const path = 'src/fixture.ts';
  const html = renderToStaticMarkup(createElement(ChatActivityTimeline, {
    activities: [{ id: 'write-1', tool: 'edit', status: 'succeeded', summary: '编辑文件', files: [path], change }],
    review: { id: 'ab000000-0000-4000-8000-000000000000', files: [{ ...change, path }], reverted: false },
    openDiff() {},
    revert() {},
    canRevert: false,
  }));
  assert.equal(html.match(/aria-label="查看 src\/fixture.ts 的变更"/gu)?.length, 2);
  assert.match(html, /修改 1 个文件/u);
  assert.match(html, /chat-activity__added">\+3<\/span> \/ <span class="chat-activity__removed">-2<\/span>/u);
  assert.match(html, /aria-label="撤销本轮修改"[^>]*\sdisabled=""/u);
});

test('新建卡片只展示新增行数，超出统计预算的卡片显示大量修改', () => {
  const html = renderToStaticMarkup(createElement(ChatActivityTimeline, {
    activities: [
      {
        id: 'write-create', tool: 'write', status: 'succeeded', summary: '写入文件 · src/created.ts',
        files: ['src/created.ts'], change: { operation: 'create', added: 3, removed: 0 },
      },
      {
        id: 'edit-large', tool: 'edit', status: 'succeeded', summary: '编辑文件 · src/large.ts',
        files: ['src/large.ts'], change: { operation: 'update', approximate: true },
      },
    ],
  }));
  assert.match(html, /新建文件/u);
  assert.match(html, /chat-activity__added">\+3<\/span>/u);
  assert.match(html, /class="chat-activity__counts">大量修改<\/span>/u);
  assert.doesNotMatch(html, /chat-activity__removed|undefined|NaN/u);
});

test('命令活动展示退出码和取消状态，不把未执行的命令标为退出零', () => {
  const html = renderToStaticMarkup(createElement(ChatActivityTimeline, {
    activities: [
      { id: 'command-ok', tool: 'run_command', summary: '执行命令', status: 'succeeded', exitCode: 0, durationMs: 81 },
      { id: 'command-failed', tool: 'run_command', summary: '执行命令', status: 'failed', exitCode: 17 },
      { id: 'command-cancelled', tool: 'run_command', summary: '执行命令', status: 'cancelled' },
    ],
  }));
  assert.match(html, /执行命令/u);
  assert.match(html, /chat-activity--succeeded[\s\S]*退出码 0[\s\S]*81 ms/u);
  assert.match(html, /chat-activity--failed[\s\S]*退出码 17[\s\S]*chat-activity--cancelled/u);
  assert.equal(html.match(/退出码/gu)?.length, 2);
  assert.match(html, /已取消/u);
});
