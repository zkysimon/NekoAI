import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConversationStore } from '../public/conversation-store.js';

const row = (id) => ({ id, title: id, updatedAt: 1, messages: [] });

function setup() {
  let raw = JSON.stringify([row('a'), row('b')]);
  let tail = Promise.resolve();
  let locked = false;
  const locks = {
    request(key, apply) {
      assert.equal(key, 'chats');
      const result = tail.then(() => {
        locked = true;
        try { return apply(); } finally { locked = false; }
      });
      tail = result.catch(() => {});
      return result;
    },
  };
  const storage = {
    getItem: () => raw,
    setItem(key, value) {
      assert.ok(locked);
      if (storage.full) throw new Error('quota');
      raw = value;
    },
  };
  function page(lock = locks) {
    const store = createConversationStore('chats', structuredClone, storage, lock);
    const state = { conversations: store.load(), activeId: 'a' };
    return { state, save: (options) => store.commit(state, options) };
  }
  return { page, storage, read: () => JSON.parse(raw) };
}

test('independent tab edits and additions survive simultaneous saves', async () => {
  const { page, read } = setup();
  const a = page();
  const b = page();
  a.state.conversations[0].title = 'A';
  b.state.conversations[1].title = 'B';
  a.state.conversations.push(row('c'));
  b.state.conversations.push(row('d'));
  await Promise.all([a.save(), b.save()]);
  await a.save();
  assert.deepEqual(read().map((x) => x.title).sort(), ['A', 'B', 'c', 'd']);
});

test('same chat with identical timestamps forks once and retains the live reply', async () => {
  const { page, read } = setup();
  const a = page();
  const b = page();
  a.state.conversations[0].messages.push('left');
  const live = b.state.conversations[0];
  live.messages.push('right');
  assert.deepEqual(await Promise.all([a.save(), b.save()]), ['saved', 'forked']);
  assert.notEqual(b.state.activeId, 'a');
  assert.equal(b.state.activeId, live.id);
  live.messages.push('done');
  assert.equal(await b.save(), 'saved');
  assert.equal(read().length, 3);
  assert.deepEqual(read().find((x) => x.id === live.id).messages, ['right', 'done']);
  assert.deepEqual(read().find((x) => x.id === 'a').messages, ['left']);
});

test('late streaming reply cannot revive a removed chat or block unrelated edits', async () => {
  const { page, read } = setup();
  const a = page();
  const b = page();
  await a.save({ remove: ['a'] });
  b.state.conversations[0].messages.push('late');
  b.state.conversations[1].title = 'kept';
  assert.equal(await b.save(), 'deleted');
  assert.equal(await b.save(), 'deleted');
  assert.deepEqual(read().map((x) => x.title), ['kept']);
  assert.deepEqual(b.state.conversations[0].messages, ['late']);
});

test('stale deletion and clear-all refuse changed or unseen rows', async () => {
  const { page, read } = setup();
  const a = page();
  const b = page();
  a.state.conversations.push(row('c'));
  await a.save();
  assert.equal(await b.save({ remove: ['a', 'b'], clear: true }), 'stale-delete');
  a.state.conversations[0].title = 'modified';
  await a.save();
  assert.equal(await b.save({ remove: ['a'] }), 'stale-delete');
  assert.equal(read().length, 3);
  assert.equal(await a.save({ remove: ['a', 'b', 'c'], clear: true }), 'saved');
  await b.save();
  assert.deepEqual(read(), []);
});

test('quota failures leave state, baseline and previous records available for retry', async () => {
  const { page, storage, read } = setup();
  const a = page();
  a.state.conversations[0].title = 'retry';
  storage.full = true;
  await assert.rejects(a.save(), /quota/);
  await assert.rejects(a.save({ remove: ['b'] }), /quota/);
  assert.equal(read()[0].title, 'a');
  assert.equal(a.state.conversations.length, 2);
  storage.full = false;
  assert.equal(await a.save(), 'saved');
  assert.equal(read()[0].title, 'retry');
});

test('missing Web Locks never falls back to an unsafe overwrite', () => {
  const { page, read } = setup();
  const a = page(null);
  a.state.conversations[0].title = 'unsafe';
  assert.throws(() => a.save(), /锁/);
  assert.equal(read()[0].title, 'a');
});

test('normalization of legacy records does not manufacture conflicts', async () => {
  const { storage } = setup();
  const normalize = (x) => ({ ...x, createdAt: x.createdAt ?? crypto.randomUUID() });
  const store = createConversationStore('chats', normalize, storage, {
    request: (_, apply) => apply(),
  });
  const state = { conversations: store.load() };
  storage.setItem = (_, raw) => { assert.equal(JSON.parse(raw)[0].title, 'edited'); };
  state.conversations[0].title = 'edited';
  assert.equal(await store.commit(state), 'saved');
});
