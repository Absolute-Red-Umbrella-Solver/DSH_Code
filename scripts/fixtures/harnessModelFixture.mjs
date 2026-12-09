import { once } from 'node:events';
import { createServer } from 'node:http';

/** 生成测试用的 DeepSeek Messages SSE，涵盖文本、工具和未结束的流。 */
function modelReply(model, id, text, tools = [], stalled = false) {
  const events = [{
    type: 'message_start',
    message: {
      id, type: 'message', role: 'assistant', model, content: [],
      usage: { input_tokens: 3, cache_read_input_tokens: 11, cache_creation_input_tokens: 2, output_tokens: 0 },
    },
  }];
  if (tools.length) {
    for (const [index, { id: callId, name, args }] of tools.entries()) events.push(
      { type: 'content_block_start', index, content_block: { type: 'tool_use', id: callId, name, input: {} } },
      { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } },
      { type: 'content_block_stop', index },
    );
  } else {
    events.push(
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    );
    if (!stalled) events.push({ type: 'content_block_stop', index: 0 });
  }
  if (!stalled) events.push(
    {
      type: 'message_delta',
      delta: { stop_reason: tools.length ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 6 },
    },
    { type: 'message_stop' },
  );
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

/** 监听本机回环地址，接收真实 SDK 发送的合成测试请求。 */
export async function startHarnessModelFixture({ key, reply, reject, stall }) {
  const requests = [];
  const errors = [];
  const stalled = Promise.withResolvers();
  const stalledClosed = Promise.withResolvers();
  let activeKey = key;
  let respond;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id = `dsh-code-smoke-message-${requests.push(body)}`;
      if (req.headers['x-api-key'] !== activeKey || reject?.(body)) {
        res.writeHead(401, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { type: 'authentication_error', message: 'Mock authentication failure' } }));
        return;
      }
      const partial = stall?.(body);
      if (partial !== undefined) {
        res.once('close', stalledClosed.resolve);
        res.writeHead(200, { 'content-type': 'text/event-stream' }).write(modelReply(body.model, id, partial, [], true));
        stalled.resolve();
        return;
      }
      const { text = reply, tools } = respond?.(body) ?? {};
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(modelReply(body.model, id, text, tools));
    } catch (error) {
      errors.push(error);
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseURL: `http://127.0.0.1:${server.address().port}`,
    requests,
    errors,
    stalled: stalled.promise,
    stalledClosed: stalledClosed.promise,
    rotateKey(nextKey) { activeKey = nextKey; },
    respondWith(responder) { respond = responder; },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
