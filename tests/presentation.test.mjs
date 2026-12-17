import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { Synchronizer } from '../sync.mjs';
import { present, outputRecords } from '../presentation.mjs';
import { queryMessages } from '../queries.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'express-output-'));
  const file = join(directory, 'cache.sqlite');
  const store = new Store(file, { vault: new Vault(randomBytes(32)), account: 'fixture' });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.tx(() => {
    store.entity('chat', 'c', {
      name: 'Example',
      chat_type: 'group_chat',
      avatar: 'NOISE',
      member_huids: ['u'],
    });
    store.entity('profile', 'u', { name: 'Alice' });
    for (let i = 0; i < 501; i++)
      store.putRecord(
        'c',
        {
          event: { sync_id: `m${String(i).padStart(3, '0')}`, event_type: 'message_new' },
          body: { body: `needle ${i}`, extra: 'PROTOCOL_ONLY' },
          message: {
            at: 1000 + i,
            text: `needle ${i}\n${'x'.repeat(512)}`,
            authorId: 'u',
            mentions: [{ userId: 'u' }],
          },
        },
        new Date().toISOString(),
      );
  });
  store.reindex(1000);
  const run = (...args) =>
    spawnSync(process.execPath, ['cli.mjs', '--db', file, ...args], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
  return { store, run, file };
}

test('compact JSON retains message semantics; verbose restores originals without changing selection', (t) => {
  const { run } = fixture(t);
  const compact = run('messages', '--limit', '1');
  assert.equal(compact.status, 0, compact.stdout);
  assert.equal(compact.stderr, '');
  const data = JSON.parse(compact.stdout);
  assert.equal(data.schemaVersion, 3);
  assert.equal(data.result.rows[0].author.name, 'Alice');
  assert.equal(data.result.rows[0].chat.name, 'Example');
  assert.equal(data.result.rows[0].at, new Date(1500).toISOString());
  assert.doesNotMatch(compact.stdout, /PROTOCOL_ONLY|content_hash/);
  const verbose = run('messages', '--limit', '1', '--verbose');
  assert.equal(JSON.parse(verbose.stdout).result.rows[0].id, data.result.rows[0].id);
  assert.match(verbose.stdout, /PROTOCOL_ONLY/);
  assert.equal(JSON.parse(run('messages', '--count').stdout).result.count, 501);
  assert.equal(
    JSON.parse(run('search', 'needle', '--mentioned', 'u', '--count').stdout).result.count,
    501,
  );
  assert.equal(
    JSON.parse(run('messages', '--exclude', 'Example', '--count').stdout).result.count,
    0,
  );
});

test('exact lookahead at maximum page size, final full page and empty pages', async (t) => {
  const { store } = fixture(t);
  let result = await queryMessages(store, 'messages', { limit: 500, offset: 0 });
  assert.equal(result.rows.length, 500);
  assert.equal(result.page.hasMore, true);
  assert.equal(result.page.next.offset, 500);
  result = await queryMessages(store, 'messages', { limit: 1, offset: 500 });
  assert.equal(result.rows.length, 1);
  assert.equal(result.page.hasMore, false);
  assert.equal(result.page.next, null);
  result = await queryMessages(store, 'messages', { limit: 1, offset: 501 });
  assert.equal(result.rows.length, 0);
  assert.equal(result.page.hasMore, false);
});

test('JSONL is parseable line by line, supports jq and early head without EPIPE noise', (t) => {
  const { run, file } = fixture(t);
  const result = run('messages', '--format', 'jsonl', '--limit', '2');
  const lines = result.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    lines.map((r) => r.type),
    ['meta', 'message', 'message', 'page'],
  );
  assert.equal(lines[3].hasMore, true);
  const pipe = spawnSync(
    'bash',
    [
      '-c',
      'set -o pipefail; "$1" cli.mjs --db "$2" messages --format jsonl --limit 500 | head -n 2',
      'test',
      process.execPath,
      file,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(pipe.status, 0, pipe.stderr);
  assert.equal(pipe.stderr, '');
  assert.equal(pipe.stdout.trim().split('\n').map(JSON.parse).length, 2);
  const jq = spawnSync('jq', ['-r', 'select(.type == "message") | .author.name'], {
    input: result.stdout,
    encoding: 'utf8',
  });
  assert.equal(jq.status, 0, jq.stderr);
  assert.equal(jq.stdout, 'Alice\nAlice\n');
  const bad = run('messages', '--format', 'jsonl', '--limit', '999');
  assert.equal(bad.status, 2);
  assert.equal(bad.stderr, '');
  assert.equal(JSON.parse(bad.stdout).type, 'error');
  assert.equal(JSON.parse(bad.stdout).max, 500);
  assert.equal(run('messages', '--count', '--limit', '1').status, 2);
});

test('all paginated entity lists expose completion and preserve useful concise fields', (t) => {
  const { run } = fixture(t);
  const compact = run('chats', '--limit', '1');
  const result = JSON.parse(compact.stdout).result;
  assert.equal(result.items[0].name, 'Example');
  assert.equal(result.page.hasMore, false);
  assert.doesNotMatch(compact.stdout, /NOISE/);
  assert.match(run('chats', '--verbose').stdout, /NOISE/);
  const lines = run('chats', '--format', 'jsonl').stdout.trim().split('\n').map(JSON.parse);
  assert.equal(lines[1].item.name, 'Example');
  assert.equal(lines.at(-1).hasMore, false);
});

test('targeted reaction refresh batches only requested message; user lists are opt-in', async (t) => {
  const { store } = fixture(t);
  const requests = [];
  const reader = {
    reactions: async (chat, ids) => {
      requests.push([chat, ids]);
      return {
        reactions_info: [
          { event_sync_id: 'm000', reaction_counters: '👍:2', user_reactions: { emoji: ['👍'] } },
        ],
      };
    },
    reactionUsers: async () => {
      requests.push('users');
      return { user_huids: ['u', 'v'], has_more_entries: false };
    },
  };
  const sync = new Synchronizer(store, reader);
  await sync.reactions('c', ['m000'], { users: false });
  assert.deepEqual(requests, [['c', ['m000']]]);
  const info = store.getEntity('reactions', '["c","m000"]');
  const result = present('reactions', null, { info, users: [] }, { chat: 'c', id: 'm000' }, store);
  assert.deepEqual(result.reactions, [{ emoji: '👍', count: 2, mine: true }]);
  assert.equal(result.loaded, true);
  assert.equal(present('reactions', null, { info: null, users: [] }).reactions, null);
  await sync.reactions('c', ['m000'], { users: true });
  assert.equal(requests.at(-1), 'users');
  assert.equal(store.getEntity('reaction_users', '["c","m000","👍"]').data.status, 'exhausted');
  reader.reactions = async () => ({ reactions_info: [] });
  await sync.reactions('c', ['m000'], { users: false });
  assert.deepEqual(
    present('reactions', null, { info: store.getEntity('reactions', '["c","m000"]'), users: [] })
      .reactions,
    [],
  );
});

test('compact output preserves draft approval and partial failure evidence', () => {
  const draft = { id: 'd', hash: 'h', chatId: 'c', emoji: '👍', targetId: 'm', status: 'draft' };
  assert.deepEqual(present('draft', 'show', draft), draft);
  const sync = {
    failed: 1,
    processed: 2,
    scope: { chatHistory: false },
    errors: [{ code: 'FAILED' }],
    newMessageErrors: { count: 1, items: ['m'] },
    stages: { historyMs: 10 },
  };
  const result = present('sync', null, sync);
  assert.equal(result.failed, 1);
  assert.equal(result.updatedStreams, 2);
  assert.equal(result.scope.chatHistory, false);
  assert.equal(result.newMessageErrors.count, 1);
  assert.equal(result.stages, undefined);
  const single = [...outputRecords(result, null, { format: 'jsonl' })];
  assert.equal(single[0].type, 'result');
});

test('bad reaction response does not replace known counters; user errors stay explicit', async (t) => {
  const { store } = fixture(t);
  store.entity('reactions', '["c","m000"]', { event_sync_id: 'm000', reaction_counters: '👍:1' });
  const reader = {
    reactions: async () => ({
      reactions_info: [{ event_sync_id: 'foreign', reaction_counters: '👍:2' }],
    }),
  };
  await assert.rejects(new Synchronizer(store, reader).reactions('c', ['m000'], { users: false }), {
    code: 'INVALID_REACTIONS_RESPONSE',
  });
  assert.equal(store.getEntity('reactions', '["c","m000"]').data.reaction_counters, '👍:1');
  reader.reactions = async () => ({
    reactions_info: [{ event_sync_id: 'm000', reaction_counters: '👍:2' }],
  });
  reader.reactionUsers = async () => ({ user_huids: [], has_more_entries: true });
  await new Synchronizer(store, reader).reactions('c', ['m000'], { users: true });
  const user = store.getEntity('reaction_users', '["c","m000","👍"]').data;
  assert.equal(user.status, 'REACTION_USERS_STALLED');
  const view = present(
    'reactions',
    null,
    { info: store.getEntity('reactions', '["c","m000"]'), users: [user] },
    { users: true },
    store,
  );
  assert.equal(view.reactions[0].usersStatus, 'REACTION_USERS_STALLED');
});

test('metadata, polls, stickers, diagnostics and successful refresh remain concise and meaningful', () => {
  assert.equal(
    present('polls', 'list', [
      {
        id: 'p',
        data: {
          static: { question: 'Question', variants: [{ variant_id: 1, text: 'Yes' }] },
          dynamic: { poll_state: { active: false, vote_counters: '1:3' } },
        },
      },
    ])[0].vote_counters,
    '1:3',
  );
  assert.deepEqual(
    present('stickers', 'list', [
      {
        id: 's',
        data: { catalogue: { name: 'Pack', cover: 'NOISE' }, detail: { stickers: [{ id: 'x' }] } },
      },
    ]),
    [{ id: 's', name: 'Pack', stickers: 1 }],
  );
  assert.equal(
    present('metadata', null, {
      results: [
        { status: 'checked', chatId: 'c' },
        { chatId: 'd', error: 'FAILED' },
      ],
    }).incomplete.length,
    1,
  );
  assert.deepEqual(
    present('sync', null, {
      results: [{ status: 'overlap_reached' }],
      coverage: 'bounded_per_stream',
    }).incomplete,
    [],
  );
  assert.equal(
    present('doctor', null, {
      integrity: { quick_check: 'ok' },
      status: { counts: { messages: 1, dirty: 0 }, sync: Array(100).fill({ cursor: 'INTERNAL' }) },
    }).status.messages,
    1,
  );
});

test('parse errors respect JSONL and empty search explains the supported alternative', () => {
  const run = (...args) => spawnSync(process.execPath, ['cli.mjs', ...args], { encoding: 'utf8' });
  const bad = run('messages', '--format', 'jsonl', '--not-a-real-option');
  assert.equal(bad.status, 2);
  assert.equal(JSON.parse(bad.stdout).type, 'error');
  const empty = run('search', '', '--author', 'u');
  assert.match(JSON.parse(empty.stdout).hint, /express-cli messages.*--author/);
  const warning = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "process.argv=['node','version']; await import('./cli.mjs'); process.emitWarning('preserve other warnings', 'ExperimentalWarning');",
    ],
    { encoding: 'utf8' },
  );
  assert.equal(warning.status, 0);
  assert.match(warning.stderr, /preserve other warnings/);
});

test('command-specific help and version bypass result projection and never access data', () => {
  for (const command of [
    'message',
    'reactions',
    'sync',
    'status',
    'chats',
    'messages',
    'versions',
  ]) {
    const result = spawnSync(
      process.execPath,
      ['cli.mjs', command, '--help', '--db', '/no/database', '--format', 'jsonl'],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stdout);
    assert.ok(JSON.parse(result.stdout).result.commands.includes('version'));
  }
  const version = spawnSync(process.execPath, ['cli.mjs', 'sync', '--version'], {
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(version.stdout).result.version, '0.2.0');
});
