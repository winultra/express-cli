import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { syncPolls } from '../polls.mjs';
test('poll sync preserves dynamic state, paginates visible voters and does not request anonymous voters', async () => {
  const store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
  for (const id of ['public', 'anonymous'])
    store.tx(() =>
      store.putRecord(
        'c',
        {
          event: { sync_id: id },
          body: {
            type: 'poll',
            payload: {
              poll_id: id,
              poll_settings: { anonymous: id === 'anonymous' },
              variants: [{ variant_id: 1 }],
            },
          },
          message: { at: 1000, contentKind: 'poll' },
        },
        new Date().toISOString(),
      ),
    );
  const offsets = [];
  const reader = {
    poll: async () => ({ poll_state: { active: false, vote_counters: '1:2' } }),
    pollVoters: async (id, variant, { offset }) => {
      assert.equal(id, 'public');
      offsets.push(offset);
      return { result: { user_huids: [offset ? 'b' : 'a'], has_more_entries: !offset } };
    },
  };
  const result = await syncPolls(store, reader);
  assert.deepEqual(offsets, [0, 1]);
  assert.equal(result.results.length, 2);
  assert.deepEqual(store.getEntity('poll_voters', '["public",1]').data.users, ['a', 'b']);
  assert.equal(store.state('anonymous', 'poll').status, 'checked');
  store.close();
});
