import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { Synchronizer } from '../sync.mjs';
const make = () => new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
const page = (...ids) => ({
  records: ids.map((id) => ({
    event: { sync_id: id },
    message: { at: 1000, text: id },
    body: { body: id },
  })),
  nextCursor: ids.at(-1) ?? null,
  raw: { history: [] },
});
const options = { maxPages: 1, reactions: false, profiles: false };

test('persistent old cursor failure does not starve new messages or hide the unfinished range', async () => {
  const s = make();
  let head = 'a';
  const calls = [];
  const sync = new Synchronizer(s, {
    history: async (id, { cursor }) => {
      calls.push(cursor);
      if (cursor === 'a') throw Object.assign(Error(), { code: 'PAGINATION_STALLED' });
      return page(head, 'a');
    },
  });
  try {
    await sync.refresh('c', options);
    head = 'b';
    await assert.rejects(sync.refresh('c', options), { code: 'PAGINATION_STALLED' });
    assert.ok(s.db.prepare("SELECT 1 FROM messages WHERE id='b'").get());
    assert.equal(s.state('c', 'refresh').cursor, 'a');
    assert.equal(s.state('c', 'refresh').status, 'error');
    head = 'c';
    await assert.rejects(sync.refresh('c', options), { code: 'PAGINATION_STALLED' });
    assert.ok(s.db.prepare("SELECT 1 FROM messages WHERE id='c'").get());
    assert.deepEqual(calls, [null, null, 'a', null, 'a']);
  } finally {
    s.close();
  }
});

test('bounded latest range survives restart and does not stop on its own cached pages', async () => {
  const s = make();
  let phase = 0;
  const calls = [];
  const r = {
    history: async (id, { cursor }) => {
      calls.push(cursor);
      if (phase === 0) return page('a');
      if (cursor === null) return page('d', 'c');
      if (cursor === 'c') return page('b', 'a');
      if (cursor === 'a') return page();
      throw Error('unexpected cursor');
    },
  };
  try {
    await new Synchronizer(s, r).refresh('chat', options);
    phase = 1;
    const bounded = await new Synchronizer(s, r).refresh('chat', options);
    assert.equal(bounded.status, 'bounded');
    assert.equal(s.state('chat', 'refresh_latest').cursor, 'c');
    const finished = await new Synchronizer(s, r).refresh('chat', options);
    assert.equal(finished.status, 'overlap_reached');
    assert.ok(s.db.prepare("SELECT 1 FROM messages WHERE id='b'").get());
    assert.deepEqual(calls, [null, null, 'a', 'c', null]);
  } finally {
    s.close();
  }
});

test('ordinary run refresh checks new head while continuing an older bounded range', async () => {
  const s = make();
  let phase = 0;
  const r = {
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'c' }] }),
    history: async (id, { cursor }) => (cursor ? page() : phase ? page('new', 'old') : page('old')),
  };
  try {
    const sync = new Synchronizer(s, r);
    await sync.refresh('c', options);
    phase = 1;
    const result = await sync.run({ mode: 'refresh', maxPages: 1 });
    assert.ok(s.db.prepare("SELECT 1 FROM messages WHERE id='new'").get());
    assert.equal(result.results[0].status, 'overlap_reached');
  } finally {
    s.close();
  }
});

test('failed newest range restarts at the head but retains its original overlap target', async () => {
  const s = make();
  let phase = 0;
  const r = {
    history: async (id, { cursor }) => {
      if (phase === 0) return page('old');
      if (cursor === null) return page(phase === 1 ? 'new' : 'newest');
      throw Object.assign(Error(), { code: 'PAGINATION_STALLED' });
    },
  };
  try {
    const sync = new Synchronizer(s, r);
    await sync.refresh('c', options);
    phase = 1;
    await assert.rejects(sync.refresh('c', { ...options, maxPages: 3 }), {
      code: 'PAGINATION_STALLED',
    });
    phase = 2;
    await assert.rejects(sync.refresh('c', { ...options, maxPages: 3 }), {
      code: 'PAGINATION_STALLED',
    });
    assert.ok(s.db.prepare("SELECT 1 FROM messages WHERE id='newest'").get());
    assert.equal(s.getMeta('refresh_latest_target:c'), 'old');
    assert.equal(s.state('c', 'refresh').status, 'error');
  } finally {
    s.close();
  }
});
