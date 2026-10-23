import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { readContext, historyCheck } from '../read-context.mjs';
import { resolveSelection } from '../chat-selection.mjs';
import { incrementalSync } from '../incremental.mjs';
import { Synchronizer } from '../sync.mjs';
import { outputRecords } from '../presentation.mjs';
import { validateInvocation } from '../cli-contract.mjs';
const at = '2026-10-16T01:00:00.000Z';
function fixture(t) {
  const store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
  t.after(() => store.close());
  store.entity('chat', 'c', { name: 'Parent', group_chat_id: 'c', threads_enabled: true });
  store.entity('chat', 'excluded', { name: 'Excluded', group_chat_id: 'excluded' });
  store.entity('thread', 't', { name: 'Comments', parent_chat_id: 'c' });
  return store;
}
test('catalogue and old backfill timestamps never pretend that chat histories are fresh', (t) => {
  const store = fixture(t);
  store.setMeta('catalogue_checked_at', at);
  store.start('c', 'backfill');
  store.finish('c', 'backfill', 'exhausted');
  const options = { chat: 'c' },
    selection = resolveSelection(store, options);
  assert.equal(readContext(store, 'messages', {}, options, selection).cache.status, 'unknown');
  store.setMeta('history_checked_at:c', at);
  assert.deepEqual(readContext(store, 'messages', {}, options, selection).cache, {
    status: 'checked',
    checkedAt: at,
  });
  assert.equal(
    readContext(store, 'messages', {}, { ...options, threads: true }, selection).cache.status,
    'mixed',
  );
  assert.equal(readContext(store, 'messages', {}, {}).cache.checkedAt, null);
  assert.equal(readContext(store, 'chats', {}).cache.checkedAt, at);
});
test('actions preserve selection, fixed pagination and private database paths without broadening an empty selection', (t) => {
  const store = fixture(t);
  const options = {
    chat: 'c',
    exclude: 'excluded',
    author: 'u',
    'show-actions': true,
    query: 'literal phrase',
    last: '1d',
    refresh: true,
    limit: '2',
    db: '/private/custom.sqlite',
    format: 'jsonl',
  };
  const selection = resolveSelection(store, options);
  const result = {
    range: { since: '2026-10-15T01:00:00.000Z', until: at },
    page: { hasMore: true, limit: 2, next: { offset: 2 } },
  };
  const context = readContext(store, 'search', result, options, selection);
  assert.deepEqual(context.actions.refresh.argv, [
    'express-cli',
    'sync',
    '--mode',
    'incremental',
    '--chat',
    'c',
    '--exclude',
    'excluded',
    '--db',
    '/private/custom.sqlite',
  ]);
  assert.equal(context.actions.refresh.scope, 'chat_history');
  const next = context.actions.next.argv;
  assert.equal(next.includes('--refresh'), false);
  assert.equal(next.includes('--last'), false);
  assert.equal(next.includes('--all'), false);
  assert.equal(next[next.indexOf('--author') + 1], 'u');
  assert.equal(next[next.indexOf('--until') + 1], at);
  assert.equal(next[next.indexOf('--offset') + 1], '2');
  assert.equal(context.actions.next.network, false);
  assert.equal(context.actions.withThreads.argv.includes('--threads'), true);
  const empty = resolveSelection(store, { types: 'bot' });
  const nothing = readContext(store, 'messages', {}, { types: 'bot' }, empty);
  assert.equal(nothing.actions, undefined);
  assert.equal(nothing.cache.status, 'empty_selection');
  assert.equal(
    readContext(store, 'search', result, { ...options, offset: 2 }, selection).actions.refresh,
    undefined,
  );
  // Every advertised action obeys the actual CLI contract, not a parallel command grammar.
  for (const { argv } of Object.values(context.actions)) {
    const { positionals, values } = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: Object.fromEntries(
        ['mode', 'chat', 'exclude', 'db', 'since', 'until', 'limit', 'offset', 'format', 'author']
          .map((k) => [k, { type: 'string' }])
          .concat([['threads', { type: 'boolean' }]]),
      ),
    });
    validateInvocation(positionals, values);
  }
});
test('message navigation stays contextual and JSONL advertises actions once', (t) => {
  const store = fixture(t);
  const context = readContext(store, 'message', {}, { chat: 't', id: 'm', 'show-actions': true });
  assert.deepEqual(Object.keys(context.actions), ['refresh', 'parent', 'reactions']);
  assert.equal(context.actions.refresh.scope, 'thread_history');
  assert.deepEqual(context.actions.parent.argv, ['express-cli', 'messages', '--chat', 'c']);
  assert.equal(context.actions.reactions.network, false);
  const records = [
    ...outputRecords({ rows: [{ id: 'm' }], page: { hasMore: false } }, null, {
      format: 'jsonl',
      command: 'messages',
      context,
    }),
  ];
  assert.equal(records.filter((r) => r.actions).length, 1);
  const reactions = readContext(
    store,
    'reactions',
    { info: { observedAt: at } },
    { chat: 'c', id: 'm', users: true, 'show-actions': true },
  );
  assert.equal(reactions.cache.checkedAt, at);
  assert.equal(reactions.actions.refresh.argv.at(-1), '--users');
});
test('successful no-change incremental checks advance only selected chat freshness, not threads-only parent freshness', async (t) => {
  const store = fixture(t);
  store.start('c', 'backfill');
  store.finish('c', 'backfill', 'exhausted');
  const reader = {
    catalogue: async () => ({
      chat_list: [{ group_chat_id: 'c', threads_enabled: true }],
      generated_at: at,
    }),
    changes: async () => ({ events_changes: [], generated_at: at }),
    threadPage: async () => ({ thread_list: [], generated_at: at }),
    history: async () => {
      throw new Error('No history request expected');
    },
  };
  await incrementalSync(store, reader, { chatIds: ['c'] });
  assert.ok(historyCheck(store, 'c'));
  assert.equal(historyCheck(store, 'excluded'), null);
  const prior = historyCheck(store, 'c');
  await incrementalSync(store, reader, { chatIds: ['c'], threadsOnly: true });
  assert.equal(historyCheck(store, 'c'), prior);
});
test('failed refresh and historical backfill never advance successful history checks', async (t) => {
  const store = fixture(t);
  store.setMeta('history_checked_at:c', at);
  const reader = {
    history: async () => {
      throw Object.assign(new Error(), { code: 'NO_ACCESS' });
    },
  };
  await assert.rejects(new Synchronizer(store, reader).refresh('c'));
  assert.equal(historyCheck(store, 'c'), at);
});

test('bounded history cannot turn an unknown cache into a freshly checked cache', async (t) => {
  const store = fixture(t);
  const reader = {
    history: async () => ({
      raw: { history: [] },
      records: [
        { event: { sync_id: 'm' }, body: { body: 'text' }, message: { at: 1000, text: 'text' } },
      ],
      nextCursor: 'm',
    }),
  };
  const result = await new Synchronizer(store, reader).refresh('c', {
    maxPages: 1,
    reactions: false,
    profiles: false,
  });
  assert.equal(result.status, 'bounded');
  assert.equal(historyCheck(store, 'c'), null);
});

test('unchanged threads receive checks without falsely refreshing their parent', async (t) => {
  const store = fixture(t);
  store.start('t', 'backfill');
  store.finish('t', 'backfill', 'exhausted');
  const reader = {
    catalogue: async () => ({
      chat_list: [{ group_chat_id: 'c', threads_enabled: true }],
      generated_at: at,
    }),
    changes: async () => ({ events_changes: [], generated_at: at }),
    threadPage: async (_, { offset }) => ({
      thread_list: offset ? [] : [{ thread_id: 't', group_chat_id: 'c', inserted_at: at }],
      generated_at: at,
    }),
    history: async () => {
      throw new Error('No history request expected');
    },
  };
  const result = await incrementalSync(store, reader, { chatIds: ['c'], threadsOnly: true });
  assert.equal(result.failed, 0);
  assert.ok(historyCheck(store, 't'));
  assert.equal(historyCheck(store, 'c'), null);
});

test('default output omits optional navigation without losing freshness or pagination in either format', (t) => {
  const store = fixture(t);
  const options = { chat: 'c' };
  const result = { rows: [{ id: 'm' }], page: { hasMore: true, limit: 1, next: { offset: 1 } } };
  const context = readContext(store, 'messages', result, options, resolveSelection(store, options));
  assert.equal(context.actions, undefined);
  assert.equal(context.cache.status, 'unknown');
  for (const format of ['json', 'jsonl']) {
    const records = [...outputRecords(result, null, { command: 'messages', format, context })];
    assert.ok(records[0].cache);
    assert.equal(
      records.some((r) => r.actions),
      false,
    );
    assert.equal(format === 'json' ? records[0].result.page.hasMore : records.at(-1).hasMore, true);
  }
  assert.equal(
    readContext(store, 'reactions', { info: null }, { chat: 'c', id: 'm' }).actions,
    undefined,
  );
  validateInvocation(['messages'], { 'show-actions': true });
  validateInvocation(['reactions'], { chat: 'c', id: 'm' });
});
