import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { reconcile } from '../reconcile.mjs';
test('explicit server deletion creates tombstone, keeps revision and removes search entry', async () => {
  const store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
  store.tx(() =>
    store.putRecord(
      'c',
      {
        event: { sync_id: 'm', group_chat_id: 'c', event_type: 'message_new' },
        body: { body: 'original' },
        message: { id: 'm', at: 1000, text: 'original' },
      },
      '2026-10-14T01:00:00Z',
    ),
  );
  store.reindex();
  const reader = {
    changes: async () => ({
      generated_at: '2026-10-14T02:00:00Z',
      events_changes: [
        {
          change_type: 'delete_events',
          group_chat_id: 'c',
          change_data: { sync_ids: ['m'], deleted_at: '2026-10-14T02:00:00Z' },
        },
      ],
    }),
  };
  const result = await reconcile(store, reader);
  assert.equal(result.pending, 0);
  assert.equal(store.query({ query: 'original' }).length, 0);
  assert.equal(store.status().counts.revisions, 2);
  assert.equal(store.db.prepare('SELECT deleted FROM messages').get().deleted, 1);
  store.close();
});
test('unknown changes remain pending with original preserved and observed watermark', async () => {
  const store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
  const change = {
    change_type: 'future_event',
    group_chat_id: 'c',
    change_data: { unknown: 'data' },
  };
  const reader = {
    changes: async () => ({ generated_at: '2026-10-14T02:00:00Z', events_changes: [change] }),
  };
  const result = await reconcile(store, reader);
  assert.equal(result.pending, 1);
  assert.equal(store.entities('pending_change').length, 1);
  assert.equal(store.getMeta('changes_since'), '2026-10-14T02:00:00Z');
  store.close();
});

test('deletion without a chat never guesses between colliding local message IDs', async () => {
  const store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
  for (const chat of ['a', 'b'])
    store.tx(() =>
      store.putRecord(
        chat,
        {
          event: { sync_id: 'same', group_chat_id: chat },
          body: { body: 'present' },
          message: { at: 1000, text: 'present' },
        },
        '2026-10-14T01:00:00Z',
      ),
    );
  const result = await reconcile(store, {
    changes: async () => ({
      generated_at: '2026-10-14T02:00:00Z',
      events_changes: [{ change_type: 'delete_events', change_data: { sync_ids: ['same'] } }],
    }),
  });
  assert.equal(result.pending, 1);
  assert.equal(store.query().length, 2);
  assert.equal(store.entities('pending_change')[0].data.reason, 'AMBIGUOUS_MESSAGE_ID');
  store.close();
});
