import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { readChatStream } from '../public/chat-stream.js';
import { createConversationStore } from '../public/conversation-store.js';

const key = 'nekoai.conversations';
const oldText = '旧回复：这是完整答案。';
const partial = '新回复：未完';
const encoder = new TextEncoder();
const initial = [{
  id: 'chat', title: 'test', model: 'offline', createdAt: 1, updatedAt: 1,
  messages: [
    { role: 'user', content: '问题', createdAt: 1 },
    { role: 'assistant', content: oldText, createdAt: 2,
      trace: [{ id: 'old-think', type: 'think', text: '旧思考', status: 'done' }] },
  ],
}];

// Run the actual browser module's generation and persistence code. Replace
// only its ESM imports (with the same real modules), boot and UI rendering;
// no generation logic is copied, and fetch cannot reach the network.
const original = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
assert.match(original, /^import \{ readChatStream \} from .*;\nimport \{ createConversationStore \} from .*;\n/);
assert.match(original, /\nboot\(\);\s*$/);
const source = original.replace(/^import .*;\nimport .*;\n/, '')
  .replace(/\nboot\(\);\s*$/, '');
const hooks = `
  renderMessages = renderConversationList = updateSendingState = () => {};
  scheduleMessageUpdate = onUpdate;
  showToast = (message) => toasts.push(message);
  ({ state, loadConversations, persistConversations, regenLastAssistant, generateReply })
`;

function sharedStorage() {
  let raw = JSON.stringify(initial);
  let locked = false;
  let tail = Promise.resolve();
  const storage = {
    getItem(name) {
      if (name === key) return raw;
      return name === 'nekoai.accessKey' ? 'fake-key' : null;
    },
    setItem(name, value) {
      assert.equal(name, key);
      assert.ok(locked, 'writes must hold the cross-tab lock');
      if (storage.full) throw new Error('quota');
      raw = value;
    },
  };
  const locks = {
    request(name, callback) {
      assert.equal(name, key);
      const next = tail.then(() => {
        locked = true;
        try { return callback(); } finally { locked = false; }
      });
      tail = next.catch(() => {});
      return next;
    },
  };
  return { storage, locks, read: () => JSON.parse(raw) };
}

async function page(shared, { fetch, onUpdate = () => {}, tools = [] } = {}) {
  const toasts = [];
  const app = runInNewContext(source + hooks, {
    readChatStream, createConversationStore,
    window: {}, document: { getElementById: () => ({}) },
    navigator: { locks: shared.locks }, localStorage: shared.storage,
    AbortController, crypto: globalThis.crypto,
    fetch: fetch || (() => { assert.fail('Unexpected fetch'); }),
    onUpdate, toasts, console: { warn() {} },
  }, { filename: 'public/app.js' });
  await app.loadConversations();
  app.state.activeId = 'chat';
  app.state.selectedModel = 'offline';
  app.state.mcpLoaded = true;
  app.state.mcpTools = tools;
  return { ...app, toasts };
}

function sse() {
  let controller;
  const body = new ReadableStream({ start(value) { controller = value; } });
  const send = (value) => controller.enqueue(encoder.encode(`data: ${value}\n\n`));
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    event(delta, finishReason = null) {
      send(JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] }));
    },
    done() { send('[DONE]'); },
    close() { controller.close(); },
    fail(error) { controller.error(error); },
    send,
  };
}

const last = (conversation) => conversation.messages.at(-1);
const storedLast = (shared) => last(shared.read().find(({ id }) => id === 'chat'));

async function start(shared = sharedStorage()) {
  const stream = sse();
  let observed;
  const seen = new Promise((resolve) => { observed = resolve; });
  let signal;
  const app = await page(shared, {
    fetch(url, options) {
      assert.equal(url, '/api/chat');
      signal = options.signal;
      assert.equal(storedLast(shared).content, oldText, 'old reply before model request');
      const sent = JSON.parse(options.body);
      assert.equal(sent.stream, true);
      assert.equal(sent.messages.length, 1, 'do not send the old answer when regenerating');
      return stream.response;
    },
    onUpdate(message) {
      if (message.content === partial) observed(message);
    },
  });
  const conversation = app.state.conversations[0];
  const previous = last(conversation);
  const pending = app.regenLastAssistant();
  stream.event({ content: partial });
  const draft = await seen;
  assert.equal(storedLast(shared).content, oldText, 'old reply during streaming');
  assert.equal(await app.persistConversations({ only: conversation, verify: true }), true);
  assert.equal(storedLast(shared).content, oldText, 'old reply during an intermediate save');
  return { shared, app, stream, signal, conversation, previous, draft, pending };
}

const endings = [
  ['EOF without a terminal marker', ({ stream }) => stream.close(), 'error', false, /上游回复未完整返回/],
  ['reader rejects after text', ({ stream }) => stream.fail(new TypeError('connection lost')), 'error', false, /connection lost/],
  ['SSE error after text', ({ stream }) => { stream.send(JSON.stringify({ error: { message: 'upstream failed' } })); stream.close(); }, 'error', false, /upstream failed/],
  ['DONE only', ({ stream }) => stream.done(), undefined, true],
  ['stop finish_reason without DONE', ({ stream }) => { stream.event({}, 'stop'); stream.close(); }, undefined, true],
  ['stop finish_reason and DONE', ({ stream }) => { stream.event({}, 'stop'); stream.done(); }, undefined, true],
  ['length without DONE', ({ stream }) => { stream.event({}, 'length'); stream.close(); }, 'length', true],
  ['length with DONE', ({ stream }) => { stream.event({}, 'length'); stream.done(); }, 'length', true],
  ['user abort, reader rejects', ({ app, signal, stream }) => { app.state.abortController.abort(); stream.fail(signal.reason); }, 'stopped', true],
  ['user abort, reader reports EOF', ({ app, stream }) => { app.state.abortController.abort(); stream.close(); }, 'stopped', true],
];

for (const [name, end, status, accept, errorPattern] of endings) {
  test(`regeneration: ${name}`, { timeout: 3000 }, async () => {
    const ctx = await start();
    end(ctx);
    await ctx.pending;
    assert.equal(storedLast(ctx.shared).content, accept ? partial : oldText,
      'persisted reply must match the intended replacement policy');
    assert.equal(last(ctx.conversation), accept ? ctx.draft : ctx.previous,
      'live reply must match the intended replacement policy');
    assert.equal(ctx.draft.generationStatus, status);
    assert.equal(ctx.app.state.sending, false);
    if (errorPattern) {
      assert.match(ctx.draft.generationError, errorPattern);
      assert.match(ctx.app.toasts.at(-1), /原回复已保留/);
      assert.equal(storedLast(ctx.shared).trace[0].text, '旧思考');
    } else {
      assert.equal(storedLast(ctx.shared).generationStatus, status);
    }
  });
}

for (const [name, content, finishReason, cancel] of [
  ['empty successful response', '', 'stop', false],
  ['reasoning-only response', '<think>思考中</think>', 'stop', false],
  ['empty length-limited response', '', 'length', false],
  ['stop before any text', '', null, true],
]) {
  test(`regeneration: ${name} preserves the old reply`, { timeout: 3000 }, async () => {
    const shared = sharedStorage();
    const app = await page(shared, {
      fetch(_url, { signal }) {
        if (cancel) {
          app.state.abortController.abort();
          throw signal.reason;
        }
        const stream = sse();
        if (content) stream.event({ content });
        stream.event({}, finishReason);
        stream.close();
        return stream.response;
      },
    });
    const previous = last(app.state.conversations[0]);
    await app.regenLastAssistant();
    assert.equal(last(app.state.conversations[0]), previous);
    assert.equal(storedLast(shared).content, oldText);
    assert.match(app.toasts.at(-1), /原回复已保留/);
  });
}

test('JSON response without finish_reason is still accepted', async () => {
  const shared = sharedStorage();
  const app = await page(shared, {
    fetch: () => Response.json({ choices: [{ message: { content: '完整 JSON 回复' } }] }),
  });
  await app.regenLastAssistant();
  assert.equal(storedLast(shared).content, '完整 JSON 回复');
});

test('ordinary generation keeps partial text and labels unexpected EOF as error', { timeout: 3000 }, async () => {
  // The last persisted message on a fresh send is the empty assistant draft.
  const stream = sse();
  const shared = sharedStorage();
  const app = await page(shared, { fetch: () => stream.response });
  const conversation = app.state.conversations[0];
  const draft = { role: 'assistant', content: '', createdAt: 3 };
  conversation.messages.push({ role: 'user', content: 'new question', createdAt: 3 }, draft);
  const pending = app.generateReply('fake-key', 'offline', conversation, draft, [], {
    rollback() { assert.fail('unexpected rollback'); },
  });
  stream.event({ content: partial });
  stream.close();
  await pending;
  assert.equal(last(conversation), draft);
  assert.equal(storedLast(shared).content, partial);
  assert.equal(storedLast(shared).generationStatus, 'error');
});

const tools = [{ server: 'fake', name: 'lookup' }];
const toolDelta = { tool_calls: [{ index: 0, id: 'tool-1',
  function: { name: 'mcp__fake__lookup', arguments: '{}' } }] };

test('unterminated tool round is rejected before tool execution', async () => {
  const shared = sharedStorage();
  let requests = 0;
  const app = await page(shared, { tools, fetch(url) {
    assert.equal(++requests, 1);
    assert.equal(url, '/api/chat');
    const stream = sse();
    stream.event({ content: partial });
    stream.event(toolDelta);
    stream.close();
    return stream.response;
  } });
  await app.regenLastAssistant();
  assert.equal(requests, 1);
  assert.equal(storedLast(shared).content, oldText);
  assert.match(app.toasts.at(-1), /工具调用未完整返回/);
});

test('successful tool round followed by unterminated final text preserves old reply', async () => {
  const shared = sharedStorage();
  const requests = [];
  const app = await page(shared, { tools, fetch(url) {
    requests.push(url);
    assert.equal(storedLast(shared).content, oldText, 'keep old reply across tool rounds');
    if (url === '/api/mcp/call') return Response.json({ text: 'fake result' });
    const stream = sse();
    if (requests.length === 1) stream.event(toolDelta, 'tool_calls');
    else stream.event({ content: partial });
    stream.close();
    return stream.response;
  } });
  await app.regenLastAssistant();
  assert.deepEqual(requests, ['/api/chat', '/api/mcp/call', '/api/chat']);
  assert.equal(storedLast(shared).content, oldText);
  assert.match(app.toasts.at(-1), /回复未完整返回/);
});

test('failed regeneration cannot revive a conversation deleted by another tab', { timeout: 3000 }, async () => {
  const ctx = await start();
  const other = await page(ctx.shared);
  assert.equal(await other.persistConversations({ remove: ['chat'] }), true);
  ctx.stream.close();
  await ctx.pending;
  assert.deepEqual(ctx.shared.read(), []);
  assert.equal(last(ctx.conversation), ctx.previous);
  assert.match(ctx.app.toasts.join('\n'), /其他标签页已删除/);
});

for (const complete of [true, false]) {
  test(`regeneration ${complete ? 'success' : 'failure'} keeps concurrent edits in a conflict copy`, { timeout: 3000 }, async () => {
    const ctx = await start();
    const other = await page(ctx.shared);
    last(other.state.conversations[0]).content = '另一标签页的修改';
    assert.equal(await other.persistConversations({ verify: true }), true);
    if (complete) ctx.stream.done();
    else ctx.stream.close();
    await ctx.pending;
    assert.equal(storedLast(ctx.shared).content, '另一标签页的修改');
    assert.notEqual(ctx.conversation.id, 'chat');
    const copy = ctx.shared.read().find(({ id }) => id === ctx.conversation.id);
    assert.equal(last(copy).content, complete ? partial : oldText);
    assert.equal(ctx.app.state.activeId, copy.id);
    assert.equal(ctx.shared.read().length, 2);
  });
}

test('preflight quota failure restores old reply and does not fetch', async () => {
  const shared = sharedStorage();
  let fetched = false;
  const app = await page(shared, { fetch() { fetched = true; assert.fail('unexpected fetch'); } });
  const previous = last(app.state.conversations[0]);
  shared.storage.full = true;
  await app.regenLastAssistant();
  assert.equal(fetched, false);
  assert.equal(last(app.state.conversations[0]), previous);
  assert.equal(storedLast(shared).content, oldText);
});

test('preflight checks deletion even before any new text and does not fetch', async () => {
  const shared = sharedStorage();
  let fetched = false;
  const app = await page(shared, { fetch() { fetched = true; assert.fail('unexpected fetch'); } });
  const other = await page(shared);
  const previous = last(app.state.conversations[0]);
  assert.equal(await other.persistConversations({ remove: ['chat'] }), true);
  await app.regenLastAssistant();
  assert.equal(fetched, false);
  assert.equal(last(app.state.conversations[0]), previous);
  assert.deepEqual(shared.read(), []);
});

test('final quota failure leaves the old persisted reply and the new reply available in memory', { timeout: 3000 }, async () => {
  const ctx = await start();
  ctx.shared.storage.full = true;
  ctx.stream.done();
  await ctx.pending;
  assert.equal(last(ctx.conversation), ctx.draft);
  assert.equal(storedLast(ctx.shared).content, oldText);
  assert.match(ctx.app.toasts.join('\n'), /本次回复未能保存/);
});
