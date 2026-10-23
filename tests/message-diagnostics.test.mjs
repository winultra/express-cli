import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { messageDiagnostics } from '../message-diagnostics.mjs';
import { incrementalSync } from '../incremental.mjs';
const make = () => new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
const unreadable = (id) => ({ event: { sync_id: id }, error: 'MESSAGE_DECRYPT_FAILED' });
const put = (s, record) => s.tx(() => s.putRecord('c', record, new Date().toISOString()));

test('replaying historical errors is quiet; newly unreadable messages are reported once', async () => {
  const s = make();
  put(s, unreadable('old'));
  const reader = {
    catalogue: async () => ({ chat_list: [{ group_chat_id: 'c', last_event_sync_id: 'new' }] }),
    history: async (id, { cursor }) =>
      cursor
        ? { records: [], raw: { history: [] }, nextCursor: null }
        : {
            records: [unreadable('old'), unreadable('new')],
            raw: { history: [] },
            nextCursor: 'new',
          },
    changes: async () => ({ events_changes: [], generated_at: '2026-10-16T10:00:00Z' }),
  };
  try {
    const first = await incrementalSync(s, reader);
    assert.equal(first.newMessageErrors.count, 1);
    assert.equal(first.newMessageErrors.items[0].messageId, 'new');
    assert.equal(first.failed, 1);
    const second = await incrementalSync(s, reader);
    assert.equal(second.newMessageErrors.count, 0);
    assert.equal(second.failed, 0);
    assert.equal(s.status().unresolvedGaps, 2);
  } finally {
    s.close();
  }
});

test('resolved errors are not warned about; a newly unreadable previously readable message is reported', () => {
  const s = make();
  try {
    let report = messageDiagnostics(s);
    put(s, unreadable('new'));
    put(s, { event: { sync_id: 'new' }, body: {}, message: { at: 1, text: 'readable' } });
    assert.equal(report().count, 0);
    report = messageDiagnostics(s);
    put(s, unreadable('new'));
    assert.equal(report().count, 1);
  } finally {
    s.close();
  }
});
