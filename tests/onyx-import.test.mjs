import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cryptoReady } from '../net/codec.mjs';
import { loadSession } from '../net/session.mjs';
import {
  onyxSession,
  parseKeychainJSON,
  readOnyxKeychain,
  importOnyxSession,
} from '../net/onyx-import.mjs';
const config = { cts: 'https://cts.example.test', rts: 'https://rts.example.test' };
async function fixture() {
  const s = await cryptoReady(),
    box = s.crypto_box_keypair(),
    sign = s.crypto_sign_keypair(),
    b = (x) => s.to_base64(x, s.base64_variants.ORIGINAL);
  return {
    user: {
      authStatus: 'registered',
      active: true,
      ctsServer: 'cts.example.test',
      rtsHost: 'rts.example.test',
      ctsAuthToken: 'synthetic-token',
      huid: 'u',
      udid: 'device',
      refreshToken: 'DO_NOT_COPY',
      name: 'Синтетическое имя',
    },
    encryptionKeys: {
      user: {
        privateKeys: { cts: { body: b(box.privateKey), publicKeyId: 'key' } },
        publicKeys: { cts: { body: b(box.publicKey), id: 'key' } },
        signKeys: {
          keyType: 'ed25519',
          public: { id: 'sign', body: b(sign.publicKey) },
          private: { body: b(sign.privateKey) },
        },
      },
    },
  };
}

test('Keychain import reads only the two ONYX credential entries, accepting hex and UTF-8 JSON', async () => {
  const data = await fixture(),
    calls = [];
  const result = await readOnyxKeychain({
    platform: 'darwin',
    run: async (cmd, args, options) => {
      calls.push({ cmd, args });
      assert.equal(options.timeout, 25000);
      const name = args[args.indexOf('-a') + 1].slice(5);
      const json = JSON.stringify(data[name]);
      return { stdout: Buffer.from(name === 'user' ? Buffer.from(json).toString('hex') : json) };
    },
  });
  assert.deepEqual(result, data);
  assert.deepEqual(
    calls.map((x) => x.args[x.args.indexOf('-a') + 1]),
    ['auth.user', 'auth.encryptionKeys'],
  );
  assert.ok(
    calls.every(
      (x) =>
        x.cmd === 'security' &&
        x.args.includes('find-generic-password') &&
        x.args.includes('Onyx desktop'),
    ),
  );
  assert.throws(() => parseKeychainJSON('not JSON'), { code: 'INVALID_ONYX_CREDENTIALS' });
  await assert.rejects(readOnyxKeychain({ platform: 'linux' }), {
    code: 'ONYX_IMPORT_REQUIRES_MACOS',
  });
});

test('conversion verifies both key pairs and server binding, and keeps only minimal session data', async () => {
  const data = await fixture(),
    session = await onyxSession(data, config);
  assert.equal(session.signing.id, 'sign');
  assert.equal(session.e2e.keyId, 'key');
  assert.equal(session.token, 'synthetic-token');
  assert.equal(session.sharedDevice, true);
  assert.equal(session.refreshToken, undefined);
  assert.equal(session.name, undefined);
  assert.equal(session.user, undefined);
  await assert.rejects(onyxSession(data, { ...config, cts: 'https://other.example.test' }), {
    code: 'IMPORT_SERVER_MISMATCH',
  });
  data.encryptionKeys.user.privateKeys.cts.publicKeyId = 'other';
  await assert.rejects(onyxSession(data, config), { code: 'ONYX_KEY_PAIR_MISMATCH' });
});

test('different signing key and non-ready source sessions are rejected', async () => {
  const data = await fixture(),
    other = await fixture();
  data.encryptionKeys.user.signKeys.public = other.encryptionKeys.user.signKeys.public;
  await assert.rejects(onyxSession(data, config), { code: 'ONYX_KEY_PAIR_MISMATCH' });
  data.user.authStatus = 'logged_out';
  await assert.rejects(onyxSession(data, config), { code: 'ONYX_SESSION_NOT_READY' });
});

test('import creates a private ready session without modifying source or overwriting an existing session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'express-import-')),
    file = join(dir, 'session.json'),
    data = await fixture(),
    before = JSON.stringify(data);
  let reads = 0;
  try {
    const options = {
      config,
      readCredentials: async () => {
        reads++;
        return data;
      },
    };
    const result = await importOnyxSession(file, options);
    assert.equal(result.liveVerified, false);
    assert.equal(result.sharedDevice, true);
    assert.equal((await loadSession(file)).phase, 'ready');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(data), before);
    await assert.rejects(importOnyxSession(file, options), { code: 'SESSION_ALREADY_EXISTS' });
    assert.equal(reads, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('source read failures never leak secret error text', async () => {
  await assert.rejects(
    readOnyxKeychain({
      platform: 'darwin',
      run: async () => {
        throw new Error('SECRET');
      },
    }),
    (e) => e.code === 'ONYX_KEYCHAIN_ACCESS_FAILED' && !e.message.includes('SECRET'),
  );
});

test('CLI exposes explicit import while HTTP command gateway rejects it', async () => {
  const { validateInvocation } = await import('../cli-contract.mjs');
  const { validateRequest } = await import('../client.mjs');
  assert.doesNotThrow(() => validateInvocation(['auth', 'import-onyx'], {}));
  assert.throws(() => validateInvocation(['auth', 'import-onyx'], { chat: 'c' }), {
    code: 'OPTION_NOT_SUPPORTED',
  });
  assert.throws(() => validateRequest(['auth', 'import-onyx']), {
    code: 'API_COMMAND_NOT_ALLOWED',
  });
});
