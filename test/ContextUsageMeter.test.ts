import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const component = new URL('../src/webview/features/chat/ContextUsageMeter.tsx', import.meta.url);
const styles = new URL('../src/webview/features/chat/contextUsage.css', import.meta.url);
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
const { ContextUsageMeter } = await import('../src/webview/features/chat/ContextUsageMeter.tsx')
  .finally(() => hooks.deregister());

test('窗口用量与本轮和累计并列，明细完整显示缓存读写与输出', () => {
  const html = renderToStaticMarkup(createElement(ContextUsageMeter, {
    catalogLimit: 128_000,
    context: {
      usedTokens: 12_345,
      limitTokens: null,
      source: 'reported',
      turn: { inputTokens: 12_000, outputTokens: 44, cacheReadTokens: 340, cacheWriteTokens: 5 },
      session: { inputTokens: 42_000, outputTokens: 1000, cacheReadTokens: 700, cacheWriteTokens: 50 },
    },
  }));
  assert.match(html, /<progress\b[^>]*max="128000"[^>]*value="12345"/u);
  assert.match(html, /本轮 12\.4K/u);
  assert.match(html, /累计 43\.8K/u);
  assert.match(html, /<summary\b[^>]*title="[^"]*最近一次请求的输入 12,345 tokens，模型目录上限 128,000 tokens/u);
  assert.match(html, /<dt>本轮<\/dt><dd>12,389 tokens/u);
  assert.match(html, /<dt>输出<\/dt><dd>44<\/dd>/u);
  assert.match(html, /<dt>缓存读<\/dt><dd>340<\/dd>/u);
  assert.match(html, /<dt>缓存写<\/dt><dd>5<\/dd>/u);
  assert.match(html, /<dt>会话累计<\/dt><dd>43,750 tokens/u);
});

test('旧快照继续展示窗口，重载后仅有累计时仍可展开明细', () => {
  const old = renderToStaticMarkup(createElement(ContextUsageMeter, {
    context: { usedTokens: 14, limitTokens: 200, source: 'estimate' },
  }));
  assert.match(old, /估算用量 14 tokens，演示上限 200 tokens/u);
  assert.doesNotMatch(old, /<details/u);
  const restored = renderToStaticMarkup(createElement(ContextUsageMeter, {
    context: {
      usedTokens: null,
      limitTokens: null,
      source: 'unavailable',
      session: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1 },
    },
  }));
  assert.match(restored, /本轮未上报/u);
  assert.match(restored, /会话累计已上报 16 tokens/u);
  assert.doesNotMatch(restored, /<progress/u);
});
