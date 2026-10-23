import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { queryMessages } from '../queries.mjs';
const make = () => new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
const put = (s, id, at) =>
  s.tx(() =>
    s.putRecord(
      'c',
      { event: { sync_id: id }, body: { body: 'needle' }, message: { at, text: 'needle' } },
      new Date().toISOString(),
    ),
  );
test('relative recent window is anchored after refresh and explicit until stays fixed', async () => {
  const s = make();
  let clock = 100000;
  const refresh = async () => {
    clock = 120000;
    put(s, 'during', 110000);
    return { failed: 0 };
  };
  try {
    let result = await queryMessages(
      s,
      'recent',
      { last: '1m', limit: 50, offset: 0 },
      { now: () => clock, refresh },
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.range.until, new Date(120000).toISOString());
    assert.equal(result.range.since, new Date(60000).toISOString());
    result = await queryMessages(
      s,
      'recent',
      { last: '1m', until: '100000', limit: 50, offset: 0 },
      { now: () => clock, refresh },
    );
    assert.equal(result.rows.length, 0);
    assert.equal(result.range.until, new Date(100000).toISOString());
  } finally {
    s.close();
  }
});
test('messages and search have no implicit upper bound; explicit windows still filter', async () => {
  const s = make();
  put(s, 'ahead', Date.now() + 120000);
  s.reindex();
  try {
    for (const command of ['messages', 'search']) {
      const result = await queryMessages(s, command, { query: 'needle', limit: 50, offset: 0 });
      assert.equal(result.rows.length, 1);
      assert.equal(result.range.until, null);
      const bounded = await queryMessages(s, command, {
        query: 'needle',
        until: String(Date.now()),
        limit: 50,
        offset: 0,
      });
      assert.equal(bounded.rows.length, 0);
    }
  } finally {
    s.close();
  }
});
