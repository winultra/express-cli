import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { Synchronizer } from '../sync.mjs';
import { recentThreads, incrementalSync } from '../incremental.mjs';
const make = () => new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
const thread = (id, time) => ({
  thread_id: id,
  group_chat_id: 'p',
  last_event_inserted_at: time,
  inserted_at: time,
  last_event_sync_id: id + '-message',
});
const checkpoint = (s, p, time) => {
  s.setMeta('incremental_threads:' + p, time);
  s.setMeta('incremental_threads_strategy:' + p, 'paged-v2-serial');
};
const iso = (n) => `2026-01-01T00:${String(n).padStart(2, '0')}:00Z`;
function reader(pages) {
  return {
    threadPage: async (p, { offset }) => ({
      thread_list: pages[offset] ?? [],
      generated_at: iso(30),
    }),
  };
}
test('sorted pages stop strictly before checkpoint; equal boundary and old roots with recent replies remain', async () => {
  const s = make();
  checkpoint(s, 'p', iso(10));
  const r = reader({
    0: [
      { ...thread('old-root', iso(20)), inserted_at: '2020-01-01T00:00:00Z' },
      thread('equal', iso(10)),
    ],
    2: [thread('older', iso(9))],
    3: [thread('not-needed', iso(1))],
  });
  const result = await recentThreads(new Synchronizer(s, r), 'p', { overlapMs: 0 });
  assert.equal(result.pages, 2);
  assert.equal(result.status, 'cutoff_reached');
  assert.deepEqual(result.ids, ['old-root', 'equal', 'older']);
  assert.equal(s.getMeta('incremental_threads:p'), iso(10));
  s.close();
});
test('empty threads sort by creation; five-minute overlap prevents a near-boundary miss', async () => {
  const s = make();
  checkpoint(s, 'p', iso(10));
  const r = reader({
    0: [{ ...thread('empty', iso(12)), last_event_inserted_at: null }, thread('overlap', iso(7))],
    2: [thread('old', iso(1))],
  });
  const result = await recentThreads(new Synchronizer(s, r), 'p');
  assert.equal(result.pages, 2);
  assert.equal(result.ordered, true);
  s.close();
});
test('order inversion across page boundary disables early exit and reads through EOF', async () => {
  const s = make();
  checkpoint(s, 'p', iso(10));
  const r = reader({
    0: [thread('a', iso(20))],
    1: [thread('late', iso(21)), thread('old', iso(1))],
    3: [thread('would-miss', iso(18))],
  });
  const result = await recentThreads(new Synchronizer(s, r), 'p', { overlapMs: 0 });
  assert.equal(result.status, 'exhausted');
  assert.equal(result.ordered, false);
  assert.ok(result.ids.includes('would-miss'));
  s.close();
});
test('missing timestamps force full scan and bounded pages do not claim exhaustion', async () => {
  const s = make();
  checkpoint(s, 'p', iso(10));
  const r = reader({
    0: [thread('unknown', null), thread('old', iso(1))],
    2: [thread('new', iso(20))],
  });
  const result = await recentThreads(new Synchronizer(s, r), 'p', { maxPages: 1 });
  assert.equal(result.status, 'bounded');
  assert.equal(result.ordered, false);
  s.close();
});
test('bootstrap ignores local timestamps and scans fully until a server checkpoint is committed', async () => {
  const s = make();
  s.start('p', 'threads');
  s.finish('p', 'threads', 'exhausted');
  s.db.prepare("UPDATE sync_state SET started_at=? WHERE scope='p'").run(iso(5));
  await assert.rejects(
    recentThreads(
      new Synchronizer(s, {
        threadPage: async () => {
          throw Object.assign(new Error(), { code: 'NO_ACCESS' });
        },
      }),
      'p',
    ),
  );
  s.db
    .prepare("UPDATE sync_state SET started_at=? WHERE scope='p' AND stream='threads'")
    .run(iso(25));
  const result = await recentThreads(
    new Synchronizer(s, reader({ 0: [thread('new', iso(20)), thread('old', iso(1))] })),
    'p',
    { overlapMs: 0 },
  );
  assert.equal(result.cutoff, null);
  assert.equal(result.status, 'exhausted');
  s.close();
});
test('history failure does not advance checkpoint; successful retry does, with no binary operations', async () => {
  const s = make();
  checkpoint(s, 'p', iso(10));
  let fail = true,
    calls = 0;
  const r = {
    ...reader({ 0: [thread('t', iso(20)), thread('old', iso(1))] }),
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'p', threads_enabled: true }] }),
    history: async () => {
      calls++;
      if (fail) throw Object.assign(new Error(), { code: 'NO_ACCESS' });
      return { raw: { history: [] }, records: [], nextCursor: null };
    },
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  const failed = await incrementalSync(s, r, { threads: true });
  assert.ok(failed.failed);
  assert.equal(s.getMeta('incremental_threads:p'), iso(10));
  fail = false;
  const good = await incrementalSync(s, r, { threads: true });
  assert.equal(good.failed, 0);
  assert.equal(good.checkpointsAdvanced, true);
  assert.equal(s.getMeta('incremental_threads:p'), iso(30));
  assert.ok(calls > 0);
  s.close();
});
test('full verification detects a fresh thread hidden after the cutoff and prevents checkpoint advance', async () => {
  const s = make();
  checkpoint(s, 'p', iso(10));
  const r = {
    ...reader({ 0: [thread('old', iso(1))], 1: [thread('hidden-new', iso(20))] }),
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'p', threads_enabled: true }] }),
    history: async () => ({ raw: { history: [] }, records: [], nextCursor: null }),
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  const result = await incrementalSync(s, r, { verifyCatalogue: true });
  assert.equal(result.verification.missing, 1);
  assert.equal(result.checkpointsAdvanced, false);
  assert.equal(s.getMeta('incremental_threads:p'), iso(10));
  assert.ok(s.state('hidden-new', 'refresh'));
  s.close();
});
test('cold cache scans every catalogue page instead of assuming a time boundary', async () => {
  const s = make();
  const r = reader({ 0: [thread('one', iso(20))], 1: [thread('two', iso(1))] });
  const result = await recentThreads(new Synchronizer(s, r), 'p');
  assert.equal(result.cutoff, null);
  assert.equal(result.pages, 3);
  assert.equal(result.status, 'exhausted');
  s.close();
});
test('thread catalogue requests overlap but respect the concurrency limit', async () => {
  const s = make();
  let active = 0,
    peak = 0;
  const r = {
    catalogue: async () => ({
      chat_list: ['a', 'b', 'c', 'd'].map((id) => ({ group_chat_id: id, threads_enabled: true })),
    }),
    threadPage: async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return { thread_list: [], generated_at: iso(30) };
    },
    history: async () => ({ raw: { history: [] }, records: [], nextCursor: null }),
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  const result = await incrementalSync(s, r, { threads: true, concurrency: 2 });
  assert.equal(result.failed, 0);
  assert.equal(peak, 2);
  assert.equal(result.threadCheckpointsAdvanced, 4);
  s.close();
});
test('one failed parent does not prevent the successful parent checkpoint advancing', async () => {
  const s = make();
  checkpoint(s, 'bad', iso(10));
  checkpoint(s, 'good', iso(10));
  const r = {
    catalogue: async () => ({
      chat_list: ['bad', 'good'].map((id) => ({ group_chat_id: id, threads_enabled: true })),
    }),
    threadPage: async (id) => {
      if (id === 'bad') throw Object.assign(new Error(), { code: 'NO_ACCESS' });
      return { thread_list: [], generated_at: iso(30) };
    },
    history: async () => ({ raw: { history: [] }, records: [], nextCursor: null }),
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  const result = await incrementalSync(s, r, { threads: true });
  assert.ok(result.failed);
  assert.equal(result.threadCheckpointsAdvanced, 1);
  assert.equal(s.getMeta('incremental_threads:bad'), iso(10));
  assert.equal(s.getMeta('incremental_threads:good'), iso(30));
  s.close();
});
test('bounded refresh continues from the committed cursor instead of restarting at the head', async () => {
  const s = make(),
    calls = [];
  const record = (id) => ({
    event: { sync_id: id, event_type: 'message_new', sender: 'u' },
    message: { id, at: 1000, text: id },
    body: { body: id },
  });
  const r = {
    history: async (id, { cursor }) => {
      calls.push(cursor);
      return cursor
        ? { records: [], nextCursor: null, raw: { history: [] } }
        : { records: [record('new')], nextCursor: 'new', raw: { history: [] } };
    },
  };
  const sync = new Synchronizer(s, r);
  assert.equal(
    (await sync.history('c', { mode: 'refresh', maxPages: 1, reactions: false, profiles: false }))
      .status,
    'bounded',
  );
  const resumed = await sync.history('c', {
    mode: 'refresh',
    maxPages: 1,
    reactions: false,
    profiles: false,
  });
  assert.equal(resumed.status, 'exhausted');
  assert.equal(resumed.resumed, true);
  assert.deepEqual(calls, [null, 'new']);
  s.close();
});
test('concurrent failed requests share a single reconnect', async () => {
  let connected = false,
    reconnects = 0;
  const reader = {
    close() {},
    async connect() {
      reconnects++;
      connected = true;
    },
  };
  const sync = new Synchronizer({}, reader);
  await Promise.all([
    sync.request(async () => {
      if (!connected) throw Object.assign(new Error(), { code: 'SOCKET_CLOSED' });
      return 1;
    }),
    sync.request(async () => {
      if (!connected) throw Object.assign(new Error(), { code: 'SOCKET_CLOSED' });
      return 2;
    }),
  ]);
  assert.equal(reconnects, 1);
});
test('thread delta is not used even when a committed cursor exists', async () => {
  const s = make();
  checkpoint(s, 'p', iso(10));
  let deltaCalls = 0;
  const r = {
    ...reader({ 0: [thread('fresh', iso(20)), thread('old', iso(1))] }),
    threadChanges: async () => {
      deltaCalls++;
      return { thread_list: [], generated_at: iso(30) };
    },
  };
  const scan = await recentThreads(new Synchronizer(s, r), 'p');
  assert.equal(deltaCalls, 0);
  assert.ok(scan.ids.includes('fresh'));
  s.close();
});
test('delta chat catalogue retains unchanged chats and applies null fields', async () => {
  const s = make();
  s.tx(() => {
    s.entity('chat', 'one', { group_chat_id: 'one', name: 'first', avatar: 'old' }, iso(1));
    s.entity('chat', 'two', { group_chat_id: 'two', name: 'second' }, iso(1));
    s.setMeta('catalogue_generated_at', iso(10));
  });
  const reader = {
    catalogue: async ({ since }) => {
      assert.equal(since, iso(10));
      return { chat_list: [{ group_chat_id: 'one', avatar: null }], generated_at: iso(30) };
    },
  };
  const sync = new Synchronizer(s, reader);
  const result = await sync.catalogue({ incremental: true });
  assert.equal(result.length, 2);
  assert.equal(result.find((c) => c.group_chat_id === 'one').name, 'first');
  assert.equal(result.find((c) => c.group_chat_id === 'one').avatar, null);
  assert.equal(s.getMeta('catalogue_generated_at'), iso(30));
  assert.deepEqual(sync.catalogueInfo, { mode: 'delta', returned: 1, total: 2 });
  s.close();
});
test('invalid delta catalogue never advances its watermark', async () => {
  const s = make();
  s.setMeta('catalogue_generated_at', iso(10));
  await assert.rejects(
    new Synchronizer(s, {
      catalogue: async () => ({ chat_list: [], generated_at: 'bad' }),
    }).catalogue({ incremental: true }),
    { code: 'INVALID_CATALOGUE_WATERMARK' },
  );
  assert.equal(s.getMeta('catalogue_generated_at'), iso(10));
  s.close();
});
test('partial chat delta retains private original keys and explicit tombstones', async () => {
  const s = make(),
    keys = ['original-public-key'];
  s.tx(() => {
    s.entity(
      'chat',
      'p',
      { group_chat_id: 'p', name: 'retained', keys, active: true, avatar: 'old' },
      iso(1),
    );
    s.setMeta('catalogue_generated_at', iso(10));
  });
  const sync = new Synchronizer(s, {
    catalogue: async () => ({
      chat_list: [{ group_chat_id: 'p', active: false, avatar: null }],
      generated_at: iso(30),
    }),
  });
  await sync.catalogue({ incremental: true });
  assert.deepEqual(s.original('chat', 'p').keys, keys);
  assert.equal(s.original('chat', 'p').active, false);
  assert.equal(s.original('chat', 'p').avatar, null);
  assert.notDeepEqual(s.getEntity('chat', 'p').data.keys, keys);
  s.close();
});
test('a watermark from an unverified strategy forces a full recovery scan', async () => {
  const s = make();
  s.setMeta('incremental_threads:p', iso(25));
  s.setMeta('incremental_threads_seed:p', iso(20));
  const r = reader({
    0: [thread('old', iso(1))],
    1: [thread('missed-before-bad-watermark', iso(15))],
  });
  const result = await recentThreads(new Synchronizer(s, r), 'p');
  assert.equal(result.cutoff, null);
  assert.equal(result.status, 'exhausted');
  assert.ok(result.ids.includes('missed-before-bad-watermark'));
  assert.equal(s.getMeta('incremental_threads:p'), iso(25));
  s.close();
});
test('cancelled in-flight histories drain and never advance thread checkpoints', async () => {
  const s = make(),
    controller = new AbortController();
  checkpoint(s, 'p', iso(10));
  let pending = 0;
  const r = {
    ...reader({ 0: [thread('t', iso(20)), thread('older', iso(1))] }),
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'p', threads_enabled: true }] }),
    history: async () => {
      pending++;
      await new Promise((r) => setTimeout(r, 10));
      pending--;
      controller.abort();
      throw Object.assign(new Error(), { code: 'CANCELLED' });
    },
  };
  await assert.rejects(incrementalSync(s, r, { threads: true, signal: controller.signal }), {
    code: 'CANCELLED',
  });
  assert.equal(pending, 0);
  assert.equal(s.getMeta('incremental_threads:p'), iso(10));
  s.close();
});
test('regressing chat watermark is rejected without changing data or cursor', async () => {
  const s = make();
  s.setMeta('catalogue_generated_at', iso(10));
  await assert.rejects(
    new Synchronizer(s, {
      catalogue: async () => ({ chat_list: [], generated_at: iso(5) }),
    }).catalogue({ incremental: true }),
    { code: 'INVALID_CATALOGUE_WATERMARK' },
  );
  assert.equal(s.getMeta('catalogue_generated_at'), iso(10));
  s.close();
});

test('reader serializes thread_list requests and rejects foreign-parent rows', async () => {
  const { ArchiveReader } = await import('../net/archive-reader.mjs');
  let active = 0,
    peak = 0;
  const reader = new ArchiveReader(
    { server: 'https://example.test', accountId: 'test' },
    {
      socket: {
        request: async (topic, event, payload) => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 10));
          active--;
          return {
            thread_list: [{ thread_id: 't', group_chat_id: payload.group_chat_id }],
            generated_at: iso(30),
          };
        },
      },
    },
  );
  await Promise.all(['a', 'b', 'c'].map((id) => reader.threadPage(id)));
  assert.equal(peak, 1);
  const bad = new ArchiveReader(
    { server: 'https://example.test', accountId: 'test' },
    {
      socket: {
        request: async () => ({ thread_list: [{ thread_id: 't', group_chat_id: 'foreign' }] }),
      },
    },
  );
  await assert.rejects(bad.threadPage('expected'), { code: 'THREAD_PARENT_MISMATCH' });
});

test('explicit thread scope refreshes that thread without scanning or checkpointing its parent', async () => {
  const s = make(),
    calls = [];
  s.entity('thread', 't', { thread_id: 't', parent_chat_id: 'p' });
  const r = {
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'p', threads_enabled: true }] }),
    history: async (id, options) => {
      calls.push({ id, thread: options.thread });
      return { records: [], raw: { history: [] }, nextCursor: null };
    },
    threadPage: async () => {
      throw Error('unexpected parent catalogue');
    },
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  try {
    const result = await incrementalSync(s, r, { chatIds: ['t'] });
    assert.equal(result.failed, 0);
    assert.equal(result.selected, 1);
    assert.deepEqual(calls, [{ id: 't', thread: true }]);
    assert.equal(result.threadCheckpointsAdvanced, 0);
    assert.equal(s.getMeta('incremental_threads:p'), null);
    await assert.rejects(incrementalSync(s, r, { chatIds: ['unknown'] }), {
      code: 'UNKNOWN_CHAT_OR_THREAD',
    });
  } finally {
    s.close();
  }
});

test('global incremental excludes left chats and calls, including pending child threads', async () => {
  const s = make(),
    calls = [];
  s.entity('thread', 't', { parent_chat_id: 'left' });
  s.start('t', 'refresh');
  s.finish('t', 'refresh', 'error', 'NO_ACCESS');
  const r = {
    catalogue: async () => ({
      chat_list: [
        { group_chat_id: 'left', left: true, threads_enabled: true },
        { group_chat_id: 'call', chat_type: 'voex_call' },
        { group_chat_id: 'ok' },
      ],
    }),
    history: async (id) => {
      calls.push(id);
      return { records: [], raw: { history: [] }, nextCursor: null };
    },
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  try {
    const result = await incrementalSync(s, r, { threads: true });
    assert.equal(result.failed, 0);
    assert.deepEqual(calls, ['ok']);
    await assert.rejects(incrementalSync(s, r, { chatIds: ['left'] }), {
      code: 'CHAT_NOT_READABLE',
    });
  } finally {
    s.close();
  }
});

test('cancellation during reconciliation never commits parent checkpoints', async () => {
  const s = make(),
    controller = new AbortController();
  checkpoint(s, 'p', iso(10));
  const r = {
    ...reader({}),
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'p', threads_enabled: true }] }),
    history: async () => ({ records: [], raw: { history: [] }, nextCursor: null }),
    changes: async () => {
      controller.abort();
      return { events_changes: [], generated_at: iso(31) };
    },
  };
  try {
    await assert.rejects(incrementalSync(s, r, { threads: true, signal: controller.signal }), {
      code: 'CANCELLED',
    });
    assert.equal(s.getMeta('incremental_threads:p'), iso(10));
  } finally {
    s.close();
  }
});

test('default incremental skips all thread catalogues and pending thread histories', async () => {
  const s = make(),
    calls = [];
  checkpoint(s, 'p', iso(10));
  s.entity('thread', 't', { parent_chat_id: 'p' });
  s.start('t', 'refresh');
  s.finish('t', 'refresh', 'error', 'NO_ACCESS');
  const r = {
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'p', threads_enabled: true }] }),
    threadPage: async () => {
      throw Error('default must not scan threads');
    },
    history: async (id) => {
      calls.push(id);
      return { records: [], raw: { history: [] }, nextCursor: null };
    },
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  try {
    const result = await incrementalSync(s, r);
    assert.equal(result.failed, 0);
    assert.deepEqual(calls, ['p']);
    assert.equal(result.threadPages, 0);
    assert.equal(result.scope.threadHistory, 'skipped');
    assert.equal(result.threadCheckpointsAdvanced, 0);
    assert.equal(s.getMeta('incremental_threads:p'), iso(10));
    assert.equal(s.state('t', 'refresh').error, 'NO_ACCESS');
  } finally {
    s.close();
  }
});

test('threads-only scans threads without loading parent chat history', async () => {
  const s = make(),
    calls = [];
  const r = {
    ...reader({ 0: [thread('t', iso(20))] }),
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'p', threads_enabled: true }] }),
    history: async (id, { thread }) => {
      calls.push({ id, thread });
      return { records: [], raw: { history: [] }, nextCursor: null };
    },
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  try {
    const result = await incrementalSync(s, r, { threadsOnly: true });
    assert.equal(result.failed, 0);
    assert.deepEqual(calls, [{ id: 't', thread: true }]);
    assert.equal(result.scope.chatHistory, false);
    assert.equal(result.scope.threadHistory, 'included');
    assert.equal(result.threadCheckpointsAdvanced, 1);
    assert.equal(s.state('p', 'refresh'), null);
  } finally {
    s.close();
  }
});

test('scoped threads-only checks only the selected parent and leaves unrelated checkpoints untouched', async () => {
  const s = make(),
    parents = [],
    histories = [];
  checkpoint(s, 'other', iso(10));
  const r = {
    catalogue: async () => ({
      chat_list: ['chosen', 'other'].map((id) => ({ group_chat_id: id, threads_enabled: true })),
    }),
    threadPage: async (id, { offset }) => {
      parents.push(id);
      return {
        thread_list: offset
          ? []
          : [{ thread_id: 'chosen-thread', group_chat_id: id, last_event_inserted_at: iso(20) }],
        generated_at: iso(30),
      };
    },
    history: async (id) => {
      histories.push(id);
      return { records: [], raw: { history: [] }, nextCursor: null };
    },
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  try {
    const result = await incrementalSync(s, r, { chatIds: ['chosen'], threadsOnly: true });
    assert.equal(result.failed, 0);
    assert.deepEqual(parents, ['chosen', 'chosen']);
    assert.deepEqual(histories, ['chosen-thread']);
    assert.equal(s.getMeta('incremental_threads:other'), iso(10));
  } finally {
    s.close();
  }
});

test('empty selection reads no histories or changes, even when catalogue contains chats', async () => {
  const s = make();
  const result = await incrementalSync(
    s,
    {
      catalogue: async () => ({ chat_list: [{ group_chat_id: 'p' }] }),
      history: async () => {
        throw Error('unexpected history');
      },
      changes: async () => {
        throw Error('unexpected changes');
      },
    },
    { chatIds: [] },
  );
  assert.equal(result.failed, 0);
  assert.equal(result.selected, 0);
  assert.equal(result.scope.changeJournal, 'skipped');
  s.close();
});

test('excluding a thread preserves parent checkpoint and later inclusion reads it', async () => {
  const s = make(),
    calls = [];
  s.entity('chat', 'p', { group_chat_id: 'p', name: 'Parent' });
  s.entity('thread', 't', { parent_chat_id: 'p', name: 'Excluded' });
  checkpoint(s, 'p', iso(10));
  const r = {
    ...reader({ 0: [thread('t', iso(20))] }),
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'p', threads_enabled: true }] }),
    history: async (id) => {
      calls.push(id);
      return { records: [], raw: { history: [] }, nextCursor: null };
    },
    changes: async () => ({ events_changes: [], generated_at: iso(31) }),
  };
  const { resolveSelection } = await import('../chat-selection.mjs');
  const result = await incrementalSync(s, r, {
    selection: resolveSelection(s, { chat: 'p', exclude: 't' }),
    threadsOnly: true,
  });
  assert.equal(result.failed, 0);
  assert.deepEqual(calls, []);
  assert.equal(s.getMeta('incremental_threads:p'), iso(10));
  await incrementalSync(s, r, { chatIds: ['p'], threadsOnly: true });
  assert.deepEqual(calls, ['t']);
  s.close();
});
