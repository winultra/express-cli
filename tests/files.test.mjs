import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { syncFiles } from '../files.mjs';
test('file service catalogue resumes, keeps metadata and own wrapped keys sealed, exposes message links', async () => {
  const store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' }),
    seen = [];
  const reader = {
    files: async (chat, { after }) => {
      seen.push(after);
      return {
        result: {
          files: after
            ? []
            : [
                {
                  id: 'f',
                  content: 'https://example.test/uploads/f',
                  file_name: 'a.png',
                  meta: { sync_id: 'm', kind: 'image', key: { key: 'KEY' }, sender_key_id: 's' },
                  content_shapes: { preview: 'https://example.test/uploads/p' },
                },
              ],
          pagination: { after: after ? null : 'next' },
        },
      };
    },
  };
  assert.equal((await syncFiles(store, reader, 'c', { maxPages: 1 })).status, 'bounded');
  assert.equal(
    store.db.prepare('SELECT count(*) n FROM asset_links WHERE owner_id=?').get('["c","m"]').n,
    2,
  );
  assert.equal((await syncFiles(store, reader, 'c', { maxPages: 1 })).status, 'exhausted');
  assert.deepEqual(seen, [null, 'next']);
  assert.ok(!store.getEntity('file', '["c","f"]').data.meta.key.includes('KEY'));
  assert.equal(store.original('file', '["c","f"]').meta.key.key, 'KEY');
  store.close();
});
