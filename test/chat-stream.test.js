import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readChatStream } from '../public/chat-stream.js';

const encoder = new TextEncoder();
const event = (delta, finishReason = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}`;

test('emits incremental text before closing; supports mixed line endings and split UTF-8', async () => {
  let controller;
  const body = new ReadableStream({ start(value) { controller = value; } });
  let firstText;
  const first = new Promise((resolve) => { firstText = resolve; });
  const texts = [];
  const reasoning = [];
  const promise = readChatStream(body, {
    onText(text) { texts.push(text); firstText(text); },
    onReasoning(chunk) { reasoning.push(chunk); },
  });

  // Single-byte transport chunks split both the Chinese characters and CRLF.
  const head = `: keepalive\r\n\r\n${event({ reasoning: '计划' })}\r\r${event({ content: '你' })}\r\n\r\n`;
  for (const byte of encoder.encode(head)) controller.enqueue(Uint8Array.of(byte));
  assert.equal(await first, '你');
  controller.enqueue(encoder.encode(`data: {\ndata: "choices":[{"delta":{"content":[{"text":"好"}]}}]}\n\n${event({}, 'length')}\n\n`));
  controller.close();

  assert.deepEqual(await promise, { content: '你好', toolCalls: [], finishReason: 'length', completed: false });
  assert.deepEqual(texts, ['你', '你好']);
  assert.deepEqual(reasoning, ['计划']);
});

test('assembles tool fragments, ignores incomplete events, and cancels on DONE', async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(controller) {
      const first = event({ tool_calls: [{ id: 'one', function: { name: 'sample', arguments: '{"x":' } }] });
      const second = event({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, 'tool_calls');
      controller.enqueue(encoder.encode(`${first}\n\n${second}\n\ndata: [DONE]\n\n${event({ content: 'ignored' })}`));
    },
    cancel() { canceled = true; },
  });

  assert.deepEqual(await readChatStream(stream), {
    content: '', toolCalls: [{ id: 'one', name: 'sample', arguments: '{"x":1}' }], finishReason: 'tool_calls', completed: true,
  });
  assert.equal(canceled, true);
  assert.equal(stream.locked, false);
  const incomplete = new Response(event({ content: 'partial event' })).body;
  assert.equal((await readChatStream(incomplete)).content, '');
});

test('reports upstream errors and releases the reader', async () => {
  const body = new Response('data: not-json\n\ndata: {"error":{"message":"service unavailable"}}\n\n').body;
  await assert.rejects(readChatStream(body), /service unavailable/);
  assert.equal(body.locked, false);
});

test('keeps different tool IDs separate when the upstream omits indexes', async () => {
  const frames = [
    event({ tool_calls: [{ id: 'one', function: { name: 'first', arguments: '{}' } }] }),
    event({ tool_calls: [{ id: 'two', function: { name: 'second', arguments: '{' } }] }),
    event({ tool_calls: [{ function: { arguments: '}' } }] }),
  ];
  const { toolCalls } = await readChatStream(new Response(`${frames.join('\n\n')}\n\n`).body);
  assert.deepEqual(toolCalls, [
    { id: 'one', name: 'first', arguments: '{}' },
    { id: 'two', name: 'second', arguments: '{}' },
  ]);
});
