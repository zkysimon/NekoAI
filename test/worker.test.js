import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { mock, test } from 'node:test';
import worker from '../src/index.js';

// Workers' Web Crypto extension is not present in Node's SubtleCrypto.
crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

const allowed = 'https://frontend.example';
const env = {
  ACCESS_KEY: 'test-key',
  OPENAI_BASE_URL: 'https://upstream.example/v1',
  OPENAI_API_KEY: 'test-upstream-key',
  ALLOWED_ORIGIN: allowed,
  MAX_TOKENS: '512',
};

function request(path, { auth = 'Bearer test-key', origin = allowed, ...init } = {}) {
  const headers = new Headers(init.headers);
  if (auth) headers.set('Authorization', auth);
  if (origin) headers.set('Origin', origin);
  return new Request(`https://worker.example${path}`, { ...init, headers });
}

test('returns CORS headers only for configured origins and rejects mismatches', async () => {
  const preflight = await worker.fetch(request('/api/chat', { method: 'OPTIONS', auth: null }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), allowed);
  assert.equal(preflight.headers.get('access-control-max-age'), '600');

  for (const method of ['GET', 'OPTIONS']) {
    const response = await worker.fetch(request('/api/config', { method, origin: 'https://other.example' }), env);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('vary'), 'Origin');
  }

  const direct = await worker.fetch(request('/api/config', { origin: null }), env);
  assert.equal(direct.status, 200);
  const wildcard = await worker.fetch(request('/api/config'), { ...env, ALLOWED_ORIGIN: '' });
  assert.equal(wildcard.headers.get('access-control-allow-origin'), '*');
});

test('requires a Bearer key on protected API routes and returns 405 for wrong methods', async () => {
  for (const auth of [null, 'test-key', 'Bearer incorrect', 'Bearer test-key, something']) {
    const response = await worker.fetch(request('/api/models', { auth }), env);
    assert.equal(response.status, 401);
  }
  const response = await worker.fetch(request('/api/chat'), env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'POST');
  const authorized = await worker.fetch(request('/api/mcp/tools', { auth: 'bearer test-key' }), env);
  assert.deepEqual(await authorized.json(), { enabled: false, tools: [] });
});

test('enforces the configured chat budget while preserving streaming, cancellation and smaller limits', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  }));
  const controller = new AbortController();
  const tokenCases = [
    [{ max_tokens: 2048, max_completion_tokens: 9000, n: 3 }, { max_completion_tokens: 512 }],
    [{ max_completion_tokens: 128 }, { max_completion_tokens: 128 }],
    [{ max_tokens: 256 }, { max_tokens: 256 }],
    [{}, { max_tokens: 512 }],
  ];
  for (const [extra, expectedLimit] of tokenCases) {
    const response = await worker.fetch(request('/api/chat', {
      method: 'POST', signal: controller.signal,
      body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hello' }], ...extra }),
    }), env);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(await response.text(), 'data: [DONE]\n\n');

    const [url, init] = upstream.mock.calls.at(-1).arguments;
    assert.equal(url, 'https://upstream.example/v1/chat/completions');
    assert.equal(init.signal.aborted, false);
    assert.equal(init.redirect, 'manual');
    assert.deepEqual(JSON.parse(init.body), {
      model: 'test-model', messages: [{ role: 'user', content: 'hello' }], ...expectedLimit, stream: true,
    });
  }
  controller.abort();
  assert.ok(upstream.mock.calls.every(({ arguments: [, options] }) => options.signal.aborted));
});

test('rejects oversized bodies with or without Content-Length before calling upstream', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not be called'); });
  const declared = await worker.fetch(request('/api/chat', {
    method: 'POST', body: '{}', headers: { 'Content-Length': String(33 * 1024 * 1024) },
  }), env);
  assert.equal(declared.status, 413);

  const streamed = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(200 * 1024));
    controller.enqueue(new Uint8Array(60 * 1024));
    controller.close();
  } });
  const mcp = await worker.fetch(request('/api/mcp/call', { method: 'POST', body: streamed, duplex: 'half' }), {
    ...env, MCP_SERVERS: ['https://mcp.example/mcp'],
  });
  assert.equal(mcp.status, 413);
  assert.equal(upstream.mock.callCount(), 0);
});

test('passes parsed files to the document converter and rejects excessive file count', async () => {
  const convert = mock.fn(async ([{ name, blob }]) => [{ name, format: 'markdown', data: await blob.text() }]);
  const bindings = { ...env, AI: { toMarkdown: convert } };
  const body = new FormData();
  body.append('files', new File(['hello'], 'sample.csv', { type: 'text/csv' }));
  const response = await worker.fetch(request('/api/convert', { method: 'POST', body }), bindings);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).results[0].data, 'hello');
  assert.equal(convert.mock.calls[0].arguments[0][0].blob.type, 'text/csv');

  for (let i = 0; i < 5; i += 1) body.append('files', new File(['hi'], `${i}.csv`));
  const oversized = await worker.fetch(request('/api/convert', { method: 'POST', body }), bindings);
  assert.equal(oversized.status, 413);
  assert.equal(convert.mock.callCount(), 1);
});

test('retains upstream error status without returning an HTML error page', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<p>service unavailable</p>', {
    status: 503, headers: { 'Content-Type': 'text/html', 'Retry-After': '30' },
  }));
  const response = await worker.fetch(request('/api/models'), env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '30');
  assert.deepEqual(await response.json(), { error: 'Upstream /v1/models failed with HTTP 503', upstreamStatus: 503 });
});

test('supports non-streaming JSON from a compatible provider', async (t) => {
  const answer = { choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }] };
  t.mock.method(globalThis, 'fetch', async () => Response.json(answer));
  const response = await worker.fetch(request('/api/chat', {
    method: 'POST', body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hello' }] }),
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), answer);
});

test('lists and calls tools from configured stateless MCP servers', async (t) => {
  const list = [{ name: 'lookup', inputSchema: { type: 'object' } }];
  const upstream = t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const rpc = JSON.parse(body);
    const result = rpc.method === 'tools/list' ? { tools: list } : { content: [{ type: 'text', text: 'found' }] };
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
  });
  const bindings = { ...env, MCP_SERVERS: '["https://sample.example/mcp"]' };
  const tools = await worker.fetch(request('/api/mcp/tools'), bindings);
  assert.deepEqual(await tools.json(), {
    enabled: true, tools: [{ server: 'sample', name: 'lookup', description: '', inputSchema: { type: 'object' } }],
  });
  const call = await worker.fetch(request('/api/mcp/call', {
    method: 'POST', body: JSON.stringify({ server: 'sample', name: 'lookup', arguments: { query: 'example' } }),
  }), bindings);
  assert.deepEqual(await call.json(), { server: 'sample', name: 'lookup', isError: false, text: 'found' });
  const [url, init] = upstream.mock.calls.at(-1).arguments;
  assert.equal(url, 'https://sample.example/mcp');
  assert.deepEqual(JSON.parse(init.body).params, { name: 'lookup', arguments: { query: 'example' } });
});
