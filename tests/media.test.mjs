import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cryptoReady } from '../net/codec.mjs';
import { decryptFile } from '../net/file-codec.mjs';
import { assetURL } from '../net/binary.mjs';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
import { fetchAssets, verifyAssets } from '../assets.mjs';
const s = await cryptoReady();
test('stream attachments verify final tag, hash and size, reject truncated/corrupt data', async () => {
  const key = s.randombytes_buf(32),
    state = s.crypto_secretstream_xchacha20poly1305_init_push(key),
    plain = Buffer.from('test file contents');
  const encrypted = Buffer.concat([
    state.header,
    s.crypto_secretstream_xchacha20poly1305_push(
      state.state,
      plain,
      null,
      s.crypto_secretstream_xchacha20poly1305_TAG_FINAL,
    ),
  ]);
  const opts = {
    algorithm: 'stream',
    expectedSize: plain.length,
    expectedHash: Buffer.from(s.crypto_generichash(32, plain)).toString('base64'),
  };
  assert.deepEqual(await decryptFile(encrypted, key, opts), plain);
  await assert.rejects(decryptFile(encrypted.subarray(0, -1), key, opts), {
    code: 'FILE_DECRYPT_FAILED',
  });
  await assert.rejects(decryptFile(encrypted, key, { ...opts, expectedSize: 1 }), {
    code: 'FILE_SIZE_MISMATCH',
  });
  const unfinished = s.crypto_secretstream_xchacha20poly1305_init_push(key),
    incomplete = Buffer.concat([
      unfinished.header,
      s.crypto_secretstream_xchacha20poly1305_push(unfinished.state, plain, null, 0),
    ]);
  await assert.rejects(decryptFile(incomplete, key, opts), { code: 'FILE_FINAL_TAG_MISSING' });
});
test('legacy chunked secretbox attachments decrypt all blocks and reject corruption', async () => {
  const key = s.randombytes_buf(32),
    nonce = s.randombytes_buf(24),
    plain = Buffer.from('abcdefghijklmnop'),
    chunks = [];
  for (let i = 0; i < plain.length; i += 5)
    chunks.push(s.crypto_secretbox_easy(plain.subarray(i, i + 5), nonce, key));
  const encrypted = Buffer.concat([nonce, ...chunks]);
  assert.deepEqual(
    await decryptFile(encrypted, key, { algorithm: 'generic', chunkSize: 5, expectedSize: 16 }),
    plain,
  );
  encrypted[30] ^= 1;
  await assert.rejects(decryptFile(encrypted, key, { algorithm: 'generic', chunkSize: 5 }), {
    code: 'FILE_DECRYPT_FAILED',
  });
});
test('asset URL policy rejects remote hosts, cleartext and non-file endpoints', () => {
  assert.equal(assetURL('https://example.test', 'uploads/a.png').pathname, '/uploads/a.png');
  for (const url of [
    'https://evil.test/uploads/a',
    'http://example.test/uploads/a',
    'https://user:pass@example.test/uploads/a',
    '/api/v1/authentication/token',
  ])
    assert.throws(() => assetURL('https://example.test', url));
});
test('download completion, contour refusal and integrity recovery are explicit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'express-assets-')),
    store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
  try {
    store.tx(() => {
      store.asset({ kind: 'avatar', url: '/uploads/a', encrypted: false }, 'profile', 'u');
      store.asset({ kind: 'image', url: '/uploads/restricted', encrypted: false }, 'message', 'm');
    });
    const reader = {
      download: async (url) => {
        if (url.includes('restricted')) {
          const e = new Error();
          e.code = 'ASSET_RESTRICTED_CONTOUR';
          throw e;
        }
        return { bytes: Buffer.from('synthetic image'), mime: 'image/test' };
      },
    };
    assert.deepEqual(await fetchAssets(store, reader, dir), {
      downloaded: 1,
      restricted: 1,
      deleted: 0,
      failed: 0,
      limited: 0,
    });
    const downloaded = store.db.prepare("SELECT path FROM assets WHERE status='downloaded'").get();
    assert.equal((await readFile(downloaded.path)).toString(), 'synthetic image');
    assert.equal((await verifyAssets(store)).ok, 1);
    await rm(downloaded.path);
    assert.equal((await verifyAssets(store)).failed, 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('media relocation verifies every file before changing any stored path', async () => {
  const { cp } = await import('node:fs/promises');
  const { relocateAssets } = await import('../assets.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'express-relocate-')),
    store = new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
  try {
    store.tx(() => {
      store.asset({ kind: 'avatar', url: '/uploads/a', encrypted: false }, 'profile', 'u');
      store.asset({ kind: 'avatar', url: '/uploads/b', encrypted: false }, 'profile', 'v');
    });
    await fetchAssets(
      store,
      { download: async (url) => ({ bytes: Buffer.from(url), mime: 'image/test' }) },
      join(dir, 'old'),
    );
    await cp(join(dir, 'old'), join(dir, 'new'), { recursive: true });
    const rows = store.db.prepare('SELECT id,path,hash FROM assets').all();
    await rm(join(dir, 'new', rows[1].hash.slice(0, 2), rows[1].hash));
    await assert.rejects(relocateAssets(store, join(dir, 'new')), {
      code: 'MEDIA_RELOCATION_INCOMPLETE',
    });
    assert.deepEqual(store.db.prepare('SELECT id,path,hash FROM assets').all(), rows);
    await cp(join(dir, 'old'), join(dir, 'new'), { recursive: true });
    assert.equal((await relocateAssets(store, join(dir, 'new'))).updated, 2);
    assert.equal((await verifyAssets(store)).ok, 2);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
