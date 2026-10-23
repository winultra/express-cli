import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Vault, publicSource } from '../storage/vault.mjs';
import { Store } from '../storage/store.mjs';
import { Synchronizer } from '../sync.mjs';
const make = () => new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
const record = (id = 'm', text = 'message') => ({
  event: { sync_id: id, group_chat_id: 'c', event_type: 'message_new', key: { secret: 'KEY' } },
  body: { body: text, payload: { symmetric_key: 'SECRET' } },
  message: { id, at: 1000, text, authorId: 'u' },
});
test('source retains complete object encrypted; query projection excludes crypto fields', () => {
  const db = make(),
    r = record();
  db.tx(() => db.putRecord('c', r, new Date().toISOString()));
  assert.deepEqual(db.original('event', JSON.stringify(['c', 'm'])), r);
  assert.ok(!JSON.stringify(db.query()).includes('SECRET'));
  assert.ok(!JSON.stringify(db.query()).includes('KEY'));
  const sealed = db.db.prepare('SELECT sealed FROM sources').get().sealed;
  assert.ok(!Buffer.from(sealed).includes(Buffer.from('SECRET')));
  assert.equal(
    publicSource({ privateKey: 'secret', token: 'token', name: 'public' }).name,
    'public',
  );
  db.close();
});
test('page/data/gaps/cursor commit atomically and historical revisions remain', () => {
  const db = make();
  db.start('c', 'backfill');
  assert.throws(() =>
    db.commitPage('c', 'backfill', {
      records: [record(), { event: { sync_id: 'bad' }, message: { at: null } }],
      nextCursor: 'bad',
    }),
  );
  assert.equal(db.status().counts.messages, 0);
  assert.equal(db.state('c', 'backfill').cursor, null);
  db.commitPage('c', 'backfill', {
    records: [record(), { event: { sync_id: 'gap' }, error: 'KEY_MISSING' }],
    nextCursor: 'gap',
  });
  assert.equal(db.status().unresolvedGaps, 1);
  assert.equal(db.state('c', 'backfill').cursor, 'gap');
  db.tx(() => db.putRecord('c', record('m', 'edited'), new Date().toISOString()));
  assert.equal(db.status().counts.revisions, 2);
  db.tx(() => db.putRecord('c', record('gap', 'fixed'), new Date().toISOString()));
  assert.equal(db.status().unresolvedGaps, 0);
  db.reindex();
  assert.equal(db.query({ query: 'edited' }).length, 1);
  db.close();
});
test('vault authenticates ciphertext and binds it to the object/account', () => {
  const v = new Vault(randomBytes(32)),
    b = v.seal({ key: 'value' }, 'account/object');
  assert.deepEqual(v.open(b, 'account/object'), { key: 'value' });
  assert.throws(() => v.open(b, 'other/account'), { code: 'ARCHIVE_DECRYPT_FAILED' });
  b[15] ^= 1;
  assert.throws(() => v.open(b, 'account/object'), { code: 'ARCHIVE_DECRYPT_FAILED' });
});
test('sync resumes from committed cursor and does not trust false has_more as EOF', async () => {
  const db = make();
  const requested = [];
  const fake = {
    history: async (id, { cursor }) => {
      requested.push(cursor);
      const records = cursor === null ? [record('1')] : cursor === '1' ? [record('2')] : [];
      return {
        records,
        nextCursor: records.at(-1)?.event.sync_id ?? null,
        raw: { history: records, has_more_events: false },
      };
    },
  };
  const sync = new Synchronizer(db, fake);
  await sync.history('c', { maxPages: 1, reactions: false, profiles: false });
  assert.equal(db.state('c', 'backfill').status, 'bounded');
  await sync.history('c', { maxPages: 5, reactions: false, profiles: false });
  assert.deepEqual(requested, [null, '1', '2']);
  assert.equal(db.status().counts.messages, 2);
  assert.equal(db.state('c', 'backfill').status, 'exhausted');
  db.close();
});
test('thread list identity uses thread_id; group_chat_id is the parent', async () => {
  const db = make();
  let calls = 0;
  const reader = {
    threadPage: async () => ({
      thread_list: calls++
        ? []
        : [
            { group_chat_id: 'parent', thread_id: 'one' },
            { group_chat_id: 'parent', thread_id: 'two' },
          ],
    }),
  };
  const ids = await new Synchronizer(db, reader).threads('parent');
  assert.deepEqual(ids, ['one', 'two']);
  assert.equal(db.getEntity('thread', 'one').data.parent_chat_id, 'parent');
  assert.equal(db.getEntity('thread', 'one').data.group_chat_id, 'one');
  db.close();
});

test('late historical pages cannot overwrite an edit or resurrect a deleted message', () => {
  const db = make(),
    edited = record('m', 'edited');
  edited.event.edited_at = '2026-10-14T00:00:00Z';
  db.tx(() => db.putRecord('c', edited, '2026-10-14T01:00:00Z'));
  db.tx(() => db.putRecord('c', record('m', 'old'), '2026-10-14T02:00:00Z'));
  assert.equal(db.query()[0].text, 'edited');
  const deleted = record('m', null);
  deleted.message.deleted = true;
  deleted.event.deleted_at = '2026-10-14T03:00:00Z';
  db.tx(() => db.putRecord('c', deleted, '2026-10-14T03:00:00Z'));
  db.tx(() => db.putRecord('c', edited, '2026-10-14T04:00:00Z'));
  assert.equal(db.query().length, 0);
  db.close();
});

test('deduplicated originals follow the latest observation when content reverts', () => {
  const db = make(),
    at = '2026-10-14T00:00:00Z';
  db.tx(() => db.entity('chat', 'c', { description: 'first' }, at));
  db.tx(() => db.entity('chat', 'c', { description: 'second' }, at));
  db.tx(() => db.entity('chat', 'c', { description: 'first' }, at));
  assert.equal(db.original('chat', 'c').description, 'first');
  assert.equal(db.status().counts.sources, 2);
  db.close();
});
test('reaction removal clears current user projection while retaining original snapshots', async () => {
  const db = make(),
    id = JSON.stringify(['c', 'm', '👍']);
  db.tx(() =>
    db.entity('reaction_users', id, { reaction: '👍', users: ['u'], status: 'exhausted' }),
  );
  await new Synchronizer(db, { reactions: async () => ({ reactions_info: [] }) }).reactions('c', [
    'm',
  ]);
  assert.deepEqual(db.getEntity('reaction_users', id).data.users, []);
  assert.equal(
    db.db.prepare("SELECT count(*) n FROM sources WHERE kind='reaction_users'").get().n,
    2,
  );
  db.close();
});

test('auxiliary failures can be retried independently from the committed history cursor', async () => {
  const db = make();
  db.start('c', 'backfill');
  db.commitPage('c', 'backfill', {
    records: [record()],
    nextCursor: 'm',
    raw: { history: [{ event_type: 'message_new', sync_id: 'm', sender: 'u' }] },
  });
  const errorId = JSON.stringify(['c', 'reactions', null]);
  db.tx(() => db.entity('sync_error', errorId, { code: 'REQUEST_TIMEOUT' }));
  let ids;
  const reader = {
    reactions: async (chat, requested) => {
      ids = requested;
      return { reactions_info: [] };
    },
  };
  const result = await new Synchronizer(db, reader).retryAuxiliary();
  assert.equal(result.resolved, 1);
  assert.deepEqual(ids, ['m']);
  assert.equal(db.state('c', 'backfill').cursor, 'm');
  assert.equal(db.status().auxiliaryErrors, 0);
  db.close();
});

test('known unreadable excludes only the confirmed exact message and reason from retry', async () => {
  const db = make();
  for (const [chat, id] of [
    ['c', 'known'],
    ['other', 'known'],
    ['c', 'new'],
  ])
    db.tx(() =>
      db.putRecord(
        chat,
        { event: { sync_id: id, group_chat_id: chat }, error: 'MESSAGE_DECRYPT_FAILED' },
        new Date().toISOString(),
      ),
    );
  const called = [];
  const reader = {
    eventsInfo: async (chat, ids) => {
      called.push([chat, ids[0]]);
      return { info: [] };
    },
    decodeRecord: async (event) => ({ event, error: 'MESSAGE_DECRYPT_FAILED' }),
  };
  const annotations = [
    {
      status: 'known_unreadable',
      verification: 'web_client_confirmed',
      chatId: 'c',
      messageId: 'known',
      reason: 'MESSAGE_DECRYPT_FAILED',
    },
    {
      status: 'known_unreadable',
      verification: 'web_client_confirmed',
      chatId: 'c',
      messageId: 'new',
      reason: 'DIFFERENT_ERROR',
    },
  ];
  const result = await new Synchronizer(db, reader).retryGaps({ knownUnreadable: annotations });
  assert.equal(result.skippedKnownUnreadable, 1);
  assert.equal(result.attempted, 2);
  assert.equal(result.resolved, 0);
  assert.deepEqual(called, [
    ['other', 'known'],
    ['c', 'new'],
  ]);
  assert.equal(db.status().unresolvedGaps, 3);
  assert.ok(db.original('event', JSON.stringify(['c', 'known'])));
  db.close();
});
