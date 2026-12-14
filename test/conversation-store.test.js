import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConversationStore } from '../public/conversation-store.js';

const row = (id) => ({ id, title: id, updatedAt: 1, messages: [] });

function setup(initial = [row('a'), row('b')]) {
  let raw = JSON.stringify(initial);
  let writes = 0;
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
      writes++;
      raw = value;
    },
  };
  async function page(lock = locks) {
    const store = createConversationStore('chats', structuredClone, storage, lock);
    const state = { conversations: await store.load(), activeId: 'a' };
    return { state, store, save: (options) => store.commit(state, options) };
  }
  return { page, storage, read: () => JSON.parse(raw), written: () => writes };
}

test('independent tab edits and additions survive simultaneous saves', async () => {
  const { page, read } = setup();
  const a = await page();
  const b = await page();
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
  const a = await page();
  const b = await page();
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
  const a = await page();
  const b = await page();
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
  const a = await page();
  const b = await page();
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
  const a = await page();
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

test('missing Web Locks never falls back to an unsafe overwrite', async () => {
  const { page, read } = setup();
  const a = await page(null);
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
  const state = { conversations: await store.load() };
  storage.setItem = (_, raw) => { assert.equal(JSON.parse(raw)[0].title, 'edited'); };
  state.conversations[0].title = 'edited';
  assert.equal(await store.commit(state), 'saved');
});

test('concurrent startup repairs missing and duplicate IDs once without changing other fields', async () => {
  const legacy = [
    row('a'),
    { title: 'older', messages: [{ content: 'keep this' }], futureField: { x: 1 } },
    { ...row('a'), title: 'duplicate' },
    { ...row(''), title: 'blank' },
    { ...row('  '), title: 'whitespace' },
    row('b'),
  ];
  const { page, read, written } = setup(legacy);
  const [a, b] = await Promise.all([page(), page()]);
  assert.equal(written(), 1);
  const saved = read();
  assert.deepEqual(a.state.conversations, saved);
  assert.deepEqual(b.state.conversations, saved);
  assert.equal(new Set(saved.map(({ id }) => id)).size, legacy.length);
  assert.equal(saved[0].id, 'a');
  assert.equal(saved.at(-1).id, 'b');
  saved.forEach(({ id, ...fields }, i) => {
    const { id: previous, ...original } = legacy[i];
    assert.ok(id.trim());
    assert.deepEqual(fields, original);
  });
  a.state.conversations[1].title = 'updated on a';
  b.state.conversations[2].title = 'updated on b';
  await Promise.all([a.save(), b.save()]);
  const c = await page();
  assert.deepEqual(c.state.conversations.map(({ title }) => title),
    ['a', 'updated on a', 'updated on b', 'blank', 'whitespace', 'b']);
  assert.equal(written(), 3);
});

test('migration write failure leaves original bytes and opens view-only without later stale writes', async () => {
  const { page, storage, read, written } = setup([row('a'), { title: 'old', messages: ['kept'] }]);
  const original = storage.getItem();
  storage.full = true;
  const readonly = await page();
  assert.equal(readonly.store.readOnly, true);
  assert.equal(readonly.state.conversations.length, 2);
  assert.equal(storage.getItem(), original);
  storage.full = false;
  const normal = await page();
  assert.equal(normal.store.readOnly, false);
  assert.equal(written(), 1);
  assert.throws(() => readonly.save(), /只读/);
  assert.deepEqual(read(), normal.state.conversations);
});

test('legacy data without a lock is readable but never written', async () => {
  const { page, written } = setup([{ title: 'old' }]);
  const view = await page(null);
  assert.equal(view.state.conversations[0].title, 'old');
  assert.equal(view.store.readOnly, true);
  assert.throws(() => view.save(), /只读/);
  assert.equal(written(), 0);
});

test('unrecognized storage is not overwritten or silently dropped', async () => {
  const { page, written } = setup([row('a'), null]);
  await assert.rejects(page(), /无效/);
  assert.equal(written(), 0);
});

test('generation preflight saves only its target, ignoring unrelated unsaved changes', async () => {
  const { page, read } = setup();
  const other = await page();
  const tab = await page();
  await other.save({ remove: ['a'] });
  const [removed, current] = tab.state.conversations;
  removed.title = 'unsaved old tab edit';
  current.messages.push('new draft');
  assert.equal(await tab.save({ only: current }), 'saved');
  assert.deepEqual(read().map((r) => [r.id, r.messages]), [['b', ['new draft']]]);
  assert.equal(await tab.save({ only: removed }), 'deleted');
  assert.deepEqual(read().map((r) => r.id), ['b']);
});

test('a generation preflight never writes a detached conversation', async () => {
  const { page, written } = setup();
  const tab = await page();
  const detached = tab.state.conversations.shift();
  detached.messages.push('old draft');
  assert.equal(await tab.save({ only: detached }), 'deleted');
  assert.equal(written(), 0);
});
