import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const componentUrl = new URL('../src/webview/features/chat/MessageMarkdown.tsx', import.meta.url);
const stylesUrl = new URL('../src/webview/features/chat/messageMarkdown.css', import.meta.url);

// 只为该组件编译 JSX，Node 测试不需要浏览器样式资源。
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === stylesUrl.href) return { format: 'module', source: '', shortCircuit: true };
    if (url === componentUrl.href) {
      const { code } = transformSync(readFileSync(componentUrl, 'utf8'), { loader: 'tsx', jsx: 'automatic' });
      return { format: 'module', source: code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { MessageMarkdown } = await import('../src/webview/features/chat/MessageMarkdown.tsx')
  .finally(() => hooks.deregister());
const actions = { openExternal: () => {}, openFile: () => {}, copyCode: () => {} };
const render = (content: string) => renderToStaticMarkup(createElement(MessageMarkdown, { content, actions }));

test('以结构和样式类渲染标题、列表、任务清单和 GFM 表格', () => {
  const rendered = render('# Title\n\n- item\n- [x] done\n\n| Item | Count |\n| :--- | ---: |\n| apples | 2 |');
  assert.match(rendered, /<h1>Title<\/h1>/);
  assert.match(rendered, /<li>item<\/li>/);
  assert.match(rendered, /<input(?=[^>]*type="checkbox")(?=[^>]*disabled="")[^>]*>/);
  assert.match(rendered, /<table>[\s\S]*<th class="chat-markdown__cell--left">Item<\/th>/);
  assert.match(rendered, /<td class="chat-markdown__cell--right">2<\/td>/);
  assert.doesNotMatch(rendered, /\sstyle=/i);
});

test('HTML、危险协议及图片无法产生可执行元素或浏览器资源请求', () => {
  const rendered = render([
    '<script>globalThis.didExecute = true</script>',
    '<img src="missing" onerror="alert(1)">',
    '![avatar](https://example.test/image.svg)',
    '[javascript](javascript:alert%281%29) [command](command:workbench.action.tasks.runTask)',
    '[protocol-relative](//example.test) [mailto](mailto:user@example.test)',
    '[file](file:///private.txt) [data](data:text/html,abc)',
  ].join('\n\n'));
  assert.doesNotMatch(rendered, /<(?:script|img|a|iframe|button)\b|\s(?:src|href|onerror|style)=/i);
  assert.match(rendered, /avatar/);
  assert.match(rendered, /javascript/);
  assert.match(rendered, /protocol-relative/);
});

test('外链和内联工作区路径只生成按钮，代码块里的同名路径保持原样', () => {
  const rendered = render([
    '[docs `src/main.ts`](https://example.test/docs)',
    'https://example.test',
    '`src/main.ts:12-15` `../private.txt`',
    '```\nsrc/main.ts\n```',
  ].join('\n\n'));
  assert.equal((rendered.match(/class="chat-markdown__link"/g) ?? []).length, 3);
  assert.match(rendered, /title="https:\/\/example\.test\/docs"[^>]*>docs <code>src\/main\.ts<\/code><\/button>/);
  assert.match(rendered, /title="src\/main\.ts:12-15"[^>]*><code>src\/main\.ts:12-15<\/code><\/button>/);
  assert.match(rendered, /<pre[^>]*><code>src\/main\.ts\n<\/code><\/pre>/);
  assert.doesNotMatch(rendered, /\shref=/i);
});

test('代码高亮保留缩进、空行和 HTML 字面量，未知语言仍可复制', () => {
  const rendered = render('```js\n  const tag = "<div>";  \n\n```\n\n```custom\nvalue\n```');
  assert.match(rendered, /<code class="hljs language-js"> {2}<span class="hljs-keyword">const<\/span>/);
  assert.match(rendered, /&quot;&lt;div&gt;&quot;<\/span>; {2}\n\n<\/code>/);
  assert.match(rendered, /<code class="hljs language-custom">value\n<\/code>/);
  assert.equal((rendered.match(/aria-label="复制代码"/g) ?? []).length, 2);
  assert.doesNotMatch(rendered, /<code[^>]*>.*<div>/);
});
