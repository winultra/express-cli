import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { exportCache } from '../export.mjs';
test('native backup reopens independently, retains encrypted originals and rejects wrong account/key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'express-backup-')),
    vault = new Vault(randomBytes(32));
  let db, copy;
  try {
    db = new Store(join(dir, 'source.sqlite'), { vault, account: 'a' });
    const record = {
      event: { sync_id: 'm', group_chat_id: 'c' },
      body: { body: 'synthetic', key: 'PRIVATE' },
      message: { at: 1000, text: 'synthetic' },
    };
    db.tx(() => db.putRecord('c', record, new Date().toISOString()));
    db.reindex();
    const backup = join(dir, 'backup.sqlite');
    db.backup(backup);
    copy = new Store(backup, { vault, account: 'a' });
    assert.equal(copy.query({ query: 'synthetic' }).length, 1);
    assert.deepEqual(copy.original('event', '["c","m"]'), record);
    copy.close();
    copy = null;
    assert.throws(() => new Store(backup, { vault, account: 'b' }), { code: 'ACCOUNT_MISMATCH' });
    assert.throws(() => new Store(backup, { vault: new Vault(randomBytes(32)), account: 'a' }), {
      code: 'ARCHIVE_KEY_MISMATCH',
    });
    assert.equal((await stat(backup)).mode & 0o777, 0o600);
  } finally {
    copy?.close();
    db?.close();
    vault.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});
test('JSONL export is private, excludes secret originals, and never overwrites an existing target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'express-export-')),
    vault = new Vault(randomBytes(32)),
    db = new Store(':memory:', { vault, account: 'a' });
  try {
    db.tx(() =>
      db.putRecord(
        'c',
        {
          event: { sync_id: 'm', key: { key: 'SYNTHETIC_SECRET' } },
          body: { body: 'public' },
          message: { at: 1000, text: 'public' },
        },
        new Date().toISOString(),
      ),
    );
    const target = join(dir, 'export.jsonl');
    const result = await exportCache(db, target);
    assert.equal(result.messages, 1);
    const text = await readFile(target, 'utf8');
    assert.ok(!text.includes('SYNTHETIC_SECRET'));
    assert.ok(text.includes('public'));
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    await writeFile(target, 'existing');
    await assert.rejects(exportCache(db, target), { code: 'EXPORT_EXISTS' });
    assert.equal(await readFile(target, 'utf8'), 'existing');
  } finally {
    db.close();
    vault.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});
