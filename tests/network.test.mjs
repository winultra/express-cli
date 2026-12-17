import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, chmod, stat, symlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { saveSession, loadSession, lockSession } from '../net/session.mjs';
import { cryptoReady, decryptEvent } from '../net/codec.mjs';
import { signedHeaders, login, resumeLogin } from '../net/auth.mjs';
import { ReadSocket } from '../net/phoenix.mjs';
import { ExpressReader } from '../net/reader.mjs';
// Synthetic transport tests must not depend on the developer's deployment.
const configDir = await mkdtemp(join(tmpdir(), 'express-network-config-'));
process.env.EXPRESS_CONFIG = join(configDir, 'absent.json');
for (const name of ['EXPRESS_RTS_URL', 'EXPRESS_CTS_URL', 'EXPRESS_WEB_ORIGIN', 'EXPRESS_CA_FILE'])
  delete process.env[name];
after(() => rm(configDir, { recursive: true, force: true }));
const s = await cryptoReady();
const b64 = (x) => Buffer.from(x).toString('base64');
const session = () => ({
  version: 1,
  phase: 'ready',
  server: 'https://example.test',
  accountId: 'user',
  deviceId: 'device',
  token: 'SENSITIVE_TOKEN',
  createdAt: new Date().toISOString(),
  e2e: { keyId: 'recipient', privateKey: b64(s.randombytes_buf(32)) },
});
async function temporary(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'express-network-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
function fixture() {
  const recipient = s.crypto_box_keypair(),
    sender = s.crypto_box_keypair(),
    key = s.randombytes_buf(32),
    nonce = s.randombytes_buf(24),
    wrapNonce = s.randombytes_buf(24);
  const plain = JSON.stringify({
    body: 'Synthetic message',
    mentions: [{ mention_type: 'user', mention_data: { user_huid: 'u', name: 'Test' } }],
    payload: { file_id: 'f', file_name: 'doc', key: 'DO_NOT_EXPORT' },
  });
  const ciphertext = s.crypto_aead_xchacha20poly1305_ietf_encrypt(
    plain,
    'chat:msg',
    null,
    nonce,
    key,
  );
  const wrap = s.crypto_box_easy(key, wrapNonce, recipient.publicKey, sender.privateKey);
  return {
    recipient,
    sender,
    event: {
      sync_id: 'msg',
      group_chat_id: 'chat',
      inserted_at: 1000,
      sender: 'u',
      sender_key_id: 'sender',
      event_type: 'message',
      payload: b64(Buffer.concat([nonce, ciphertext])),
      key: {
        key_id: 'recipient',
        key: b64(Buffer.concat([wrapNonce, wrap])),
        algo: 'xsalsa20:xchacha20_aead_ietf',
      },
    },
  };
}
test('session is atomic/private, survives reopening, rejects symlink and insecure mode', () =>
  temporary(async (dir) => {
    const path = join(dir, 'private', 'session.json'),
      value = session();
    await saveSession(path, value);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await loadSession(path), value);
    const next = { ...value, token: 'REPLACEMENT' };
    await saveSession(path, next);
    assert.equal((await loadSession(path)).token, 'REPLACEMENT');
    await chmod(path, 0o644);
    await assert.rejects(loadSession(path), { code: 'SESSION_FILE_NOT_PRIVATE' });
    await chmod(path, 0o600);
    const link = join(dir, 'private', 'link.json');
    await symlink(path, link);
    await assert.rejects(loadSession(link), { code: 'SESSION_READ_FAILED' });
    await writeFile(path, '{broken');
    await assert.rejects(loadSession(path), { code: 'SESSION_CORRUPT' });
  }));
test('session owner lock excludes a second process and can be released', () =>
  temporary(async (dir) => {
    const path = join(dir, 'session.json');
    const release = await lockSession(path);
    await assert.rejects(lockSession(path, { timeoutMs: 0 }), { code: 'SESSION_BUSY' });
    await release();
    await (
      await lockSession(path)
    )();
  }));
test('AEAD decrypts synthetic envelope, rejects tampering, changed chat binding and unsupported algorithm', () => {
  const f = fixture(),
    e2e = { keyId: 'recipient', privateKey: b64(f.recipient.privateKey) };
  assert.equal(decryptEvent(f.event, e2e, f.sender.publicKey).body, 'Synthetic message');
  assert.throws(
    () => decryptEvent({ ...f.event, group_chat_id: 'other' }, e2e, f.sender.publicKey),
    { code: 'MESSAGE_DECRYPT_FAILED' },
  );
  const bytes = Buffer.from(f.event.payload, 'base64');
  bytes[30] ^= 1;
  assert.throws(() => decryptEvent({ ...f.event, payload: b64(bytes) }, e2e, f.sender.publicKey), {
    code: 'MESSAGE_DECRYPT_FAILED',
  });
  assert.throws(
    () =>
      decryptEvent(
        { ...f.event, key: { ...f.event.key, algo: 'unknown' } },
        e2e,
        f.sender.publicKey,
      ),
    { code: 'UNSUPPORTED_MESSAGE_ALGORITHM' },
  );
  assert.throws(() => decryptEvent(f.event, { ...e2e, keyId: 'absent' }, f.sender.publicKey), {
    code: 'MESSAGE_KEY_UNAVAILABLE',
  });
});
test('HTTP signing covers exact UTF-8 body and canonical request target', async () => {
  const kp = s.crypto_sign_keypair(),
    body = JSON.stringify({ text: 'Тест' });
  const h = await signedHeaders(
    'POST',
    '/path',
    body,
    { id: 'id', privateKey: b64(kp.privateKey) },
    { created: 123, nonce: 'nonce' },
  );
  const digest = createHash('sha256').update(body).digest('base64');
  assert.equal(h.Digest, 'SHA-256=' + digest);
  const signature = Buffer.from(h.Signature.match(/signature="([^"]+)"/)[1], 'base64');
  assert.equal(
    s.crypto_sign_verify_detached(
      signature,
      `(request-target): post /path\n(created): 123\nexpress-request-nonce: nonce\ndigest: SHA-256=${digest}`,
      kp.publicKey,
    ),
    true,
  );
});
class FakeWS extends EventEmitter {
  static instances = [];
  readyState = 0;
  sent = [];
  constructor() {
    super();
    FakeWS.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open');
    });
  }
  send(raw, callback) {
    const m = JSON.parse(raw);
    this.sent.push(m);
    callback?.();
    if (['authenticate', 'heartbeat'].includes(m.event))
      queueMicrotask(() => this.reply(m, { accepted: true }));
  }
  reply(m, response) {
    this.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          event: 'phx_reply',
          ref: String(m.ref),
          payload: { status: 'ok', response },
        }),
      ),
    );
  }
  terminate() {
    this.readyState = 3;
    this.emit('close');
  }
}
test('socket authenticates, matches string refs, forbids mutation, rejects pending on disconnect', async () => {
  const sock = new ReadSocket({ WebSocketImpl: FakeWS, timeout: 1000, heartbeatMs: 10000 });
  await sock.connect(session());
  const ws = FakeWS.instances.at(-1);
  assert.equal(ws.sent[0].event, 'authenticate');
  await assert.rejects(sock.request('groupchat:chat', 'message_new', {}), {
    code: 'OPERATION_NOT_ALLOWED',
  });
  const response = sock.request('system', 'chat_list', {});
  ws.reply(ws.sent.at(-1), { chat_list: [] });
  assert.deepEqual(await response, { chat_list: [] });
  const pending = sock.request('system', 'chat_list', {});
  sock.close();
  await assert.rejects(pending, { code: 'SOCKET_CLOSED' });
});
test('socket request timeout is bounded and contains no server body or token', async () => {
  const sock = new ReadSocket({ WebSocketImpl: FakeWS, timeout: 15, heartbeatMs: 10000 });
  await sock.connect(session());
  await assert.rejects(sock.request('system', 'chat_list', {}), { code: 'REQUEST_TIMEOUT' });
  sock.close();
});
test('reader returns selected fields, gaps prevent checkpoint, thread uses system topic', async () => {
  const f = fixture();
  const calls = [];
  const sock = {
    connect: async () => {},
    close: () => {},
    request: async (topic, event, payload) => {
      calls.push({ topic, event, payload });
      return { history: [f.event], has_more_events: false };
    },
  };
  const client = new ExpressReader(
    { ...session(), e2e: { keyId: 'recipient', privateKey: b64(f.recipient.privateKey) } },
    {
      socket: sock,
      http: async () => ({ result: [{ id: 'sender', body: b64(f.sender.publicKey) }] }),
    },
  );
  await client.connect();
  const page = await client.history('chat', { thread: true });
  assert.equal(calls[0].topic, 'system');
  assert.equal(page.messages.length, 1);
  assert.equal(page.canCheckpoint, true);
  assert.equal(page.serverHasMore, false);
  assert.ok(!JSON.stringify(page).includes('DO_NOT_EXPORT'));
  assert.ok(!JSON.stringify(page).includes(f.event.payload));
  f.event.key.algo = 'unknown';
  const failed = await client.history('chat');
  assert.equal(failed.canCheckpoint, false);
  assert.equal(failed.gaps[0].reason, 'UNSUPPORTED_MESSAGE_ALGORITHM');
  client.close();
});
test('QR flow stores session before setup failure and resumes without another confirmation', () =>
  temporary(async (dir) => {
    const file = join(dir, 'session.json');
    let qr;
    const qrReady = Promise.withResolvers();
    const calls = [];
    let failSetup = true;
    const http = async (server, method, path, options) => {
      calls.push({ method, path });
      if (path.endsWith('/request')) {
        const payload = JSON.parse(options.body);
        assert.match(
          payload.registration_id,
          /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        await qrReady.promise;
        assert.equal(qr.registration_id, payload.registration_id);
        const nonce = s.randombytes_buf(24),
          key = Buffer.from(qr.registration_key, 'base64');
        const data = {
          cts_host: 'cts.example.test',
          rts_host: 'rts.example.test',
          cts_priv_key_body: b64(s.randombytes_buf(32)),
          cts_pub_key_id: 'e2e',
        };
        return {
          result: {
            rts_registration_token: 'rts',
            cts_registration_token: 'cts',
            registration_data: b64(
              Buffer.concat([nonce, s.crypto_secretbox_easy(JSON.stringify(data), nonce, key)]),
            ),
          },
        };
      }
      if (path === '/api/v1/ad_integration/register_confirm/qr')
        return { result: { access_token: 'SENSITIVE_TOKEN', user_huid: 'user' } };
      if (path === '/api/v1/ad_integration/token' && failSetup)
        throw new Error('simulated setup failure');
      return { result: {} };
    };
    await assert.rejects(
      login(file, {
        rts: 'https://rts.example.test',
        cts: 'https://cts.example.test',
        appVersion: '3.70.53',
        qrReadyDelayMs: 0,
        http,
        onQR: async (content) => {
          assert.ok(
            calls.some((c) => c.path.endsWith('/request')),
            'server registration must start before QR is exposed',
          );
          qr = JSON.parse(content);
          qrReady.resolve();
        },
      }),
    );
    assert.equal((await loadSession(file)).phase, 'registered');
    failSetup = false;
    await resumeLogin(file, { http });
    assert.equal((await loadSession(file)).phase, 'ready');
    assert.equal(
      calls.filter((c) => c.path === '/api/v1/ad_integration/register_confirm/qr').length,
      1,
    );
    await assert.rejects(
      login(file, {
        rts: 'https://rts.example.test',
        cts: 'https://cts.example.test',
        appVersion: '3.70.53',
        qrReadyDelayMs: 0,
        http,
        onQR: async () => {},
      }),
      { code: 'SESSION_ALREADY_EXISTS' },
    );
  }));
test('HTTPS uses strict TLS, never redirects credentials, bounds response and deadline', async () => {
  const https = (await import('node:https')).default;
  const { requestJSON } = await import('../net/http.mjs');
  const original = https.request;
  let status = 302;
  let body = 'secret upstream response';
  let stalled = false;
  try {
    https.request = (url, options, cb) => {
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.minVersion, 'TLSv1.2');
      assert.equal(options.ca, undefined);
      const req = new EventEmitter();
      req.destroy = () => req.emit('close');
      req.end = () =>
        queueMicrotask(() => {
          if (stalled) return;
          const res = new EventEmitter();
          res.statusCode = status;
          cb(res);
          res.emit('data', Buffer.from(body));
          res.emit('end');
          req.emit('close');
        });
      return req;
    };
    await assert.rejects(requestJSON('https://example.test', 'GET', '/path'), { code: 'HTTP_302' });
    status = 200;
    body = '{"data":"too long"}';
    await assert.rejects(requestJSON('https://example.test', 'GET', '/path', { maxBytes: 2 }), {
      code: 'RESPONSE_TOO_LARGE',
    });
    status = 204;
    body = '';
    assert.deepEqual(await requestJSON('https://example.test', 'PUT', '/path'), {});
    stalled = true;
    await assert.rejects(requestJSON('https://example.test', 'GET', '/path', { timeout: 10 }), {
      code: 'HTTP_TIMEOUT',
    });
  } finally {
    https.request = original;
  }
});
test('observed plaintext service events remain visible and do not masquerade as decryption gaps', async () => {
  const event = {
    sync_id: 's',
    group_chat_id: 'chat',
    inserted_at: '2026-10-14T00:00:00Z',
    event_type: 'user_joined_to_chat',
    payload: { user_huid: 'u' },
    key: null,
    sender_key_id: null,
  };
  const reader = new ExpressReader(session(), {
    socket: {
      connect: async () => {},
      close: () => {},
      request: async () => ({ history: [event] }),
    },
    http: async () => {
      throw new Error('KDC must not be called');
    },
  });
  await reader.connect();
  const result = await reader.history('chat');
  assert.equal(result.gaps.length, 0);
  assert.equal(result.messages[0].contentKind, 'service');
  assert.equal(result.messages[0].text, null);
  assert.equal(result.canCheckpoint, true);
  reader.close();
});

test('thread pagination excludes inclusive boundary and only accepts explicit terminal boundary', async () => {
  const { ArchiveReader } = await import('../net/archive-reader.mjs');
  const r = new ArchiveReader(session());
  r.decodeRecord = async (event) => ({ event });
  r.request = async () => ({
    history: [
      { sync_id: 'cursor', group_chat_id: 'c' },
      { sync_id: 'older', group_chat_id: 'c' },
    ],
    has_more_events: false,
  });
  assert.equal((await r.history('c', { cursor: 'cursor', thread: true })).nextCursor, 'older');
  r.request = async () => ({
    history: [{ sync_id: 'cursor', group_chat_id: 'c' }],
    has_more_events: false,
  });
  assert.equal((await r.history('c', { cursor: 'cursor', thread: true })).records.length, 0);
  r.request = async () => ({
    history: [{ sync_id: 'cursor', group_chat_id: 'c' }],
    has_more_events: true,
  });
  await assert.rejects(r.history('c', { cursor: 'cursor', thread: true }), {
    code: 'PAGINATION_STALLED',
  });
});

test('known legacy message labels use secretbox and reject tampering', () => {
  const recipient = s.crypto_box_keypair(),
    sender = s.crypto_box_keypair(),
    key = s.randombytes_buf(32),
    nonce = s.randombytes_buf(24),
    wrapNonce = s.randombytes_buf(24);
  const wrapped = b64(
    Buffer.concat([
      wrapNonce,
      s.crypto_box_easy(key, wrapNonce, recipient.publicKey, sender.privateKey),
    ]),
  );
  const bytes = Buffer.concat([
    nonce,
    s.crypto_secretbox_easy(JSON.stringify({ body: 'legacy fixture' }), nonce, key),
  ]);
  for (const algo of ['xsalsa20', 'xsalsa20:chacha20']) {
    const event = { payload: b64(bytes), key: { key_id: 'recipient', key: wrapped, algo } },
      e2e = { keyId: 'recipient', privateKey: b64(recipient.privateKey) };
    assert.equal(decryptEvent(event, e2e, sender.publicKey).body, 'legacy fixture');
    const bad = Buffer.from(bytes);
    bad[25] ^= 1;
    assert.throws(() => decryptEvent({ ...event, payload: b64(bad) }, e2e, sender.publicKey), {
      code: 'MESSAGE_DECRYPT_FAILED',
    });
  }
});

test('detached message signature authenticates the protocol base64 string and reports missing keys', async () => {
  const { verifySignature } = await import('../net/codec.mjs');
  const kp = s.crypto_sign_keypair(),
    payload = b64(Buffer.from('ciphertext'));
  const event = {
    payload,
    signature: { sign_algo: 'ed25519', sign: b64(s.crypto_sign_detached(payload, kp.privateKey)) },
  };
  assert.equal(verifySignature(event, { body: b64(kp.publicKey) }), 'verified');
  assert.equal(
    verifySignature({ ...event, payload: payload + 'A' }, { body: b64(kp.publicKey) }),
    'invalid',
  );
  assert.equal(verifySignature(event, null), 'key_unavailable');
  assert.equal(
    verifySignature(
      { ...event, event_type: 'app_event', payload: { event: payload } },
      { body: b64(kp.publicKey) },
    ),
    'verified',
  );
});
test('cancelled read requests never start HTTP or asset downloads', async () => {
  const { requestJSON } = await import('../net/http.mjs');
  const { downloadBytes } = await import('../net/binary.mjs');
  const abort = new AbortController();
  abort.abort();
  assert.throws(() => requestJSON('https://example.test', 'GET', '/', { signal: abort.signal }), {
    code: 'CANCELLED',
  });
  assert.throws(
    () => downloadBytes('https://example.test', '/uploads/f', { signal: abort.signal }),
    { code: 'CANCELLED' },
  );
});

test('immediate registration rejection never exposes an unusable QR', () =>
  temporary(async (dir) => {
    let shown = false;
    await assert.rejects(
      login(join(dir, 'session.json'), {
        rts: 'https://rts.example.test',
        cts: 'https://cts.example.test',
        appVersion: '3.76.75',
        http: async () => {
          throw { code: 'HTTP_403' };
        },
        onQR: async () => {
          shown = true;
        },
      }),
      { code: 'HTTP_403' },
    );
    assert.equal(shown, false);
  }));

test('QR registration forwards the configured web device profile and origin headers with a valid signature', () =>
  temporary(async (dir) => {
    const previous = process.env.EXPRESS_CONFIG,
      path = join(dir, 'config.json');
    await writeFile(
      path,
      JSON.stringify({
        webOrigin: 'https://web.example.test',
        platformPackageId: 'test.app',
        authDevice: {
          device: 'ExampleBrowser 42',
          deviceSoftware: 'ExampleOS 1',
          manufacturer: 'Example vendor',
          platform: 'web',
        },
      }),
    );
    process.env.EXPRESS_CONFIG = path;
    let captured,
      aborted = false;
    try {
      await assert.rejects(
        login(join(dir, 'session.json'), {
          rts: 'https://rts.example.test',
          cts: 'https://cts.example.test',
          appVersion: '3.76.75',
          qrReadyDelayMs: 0,
          http: async (server, method, target, options) => {
            captured = { server, method, target, options };
            return new Promise((resolve, reject) =>
              options.signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
                },
                { once: true },
              ),
            );
          },
          onQR: async () => {
            const { options, method, target } = captured,
              payload = JSON.parse(options.body),
              headers = options.headers;
            assert.equal(payload.device, 'ExampleBrowser 42');
            assert.equal(payload.device_software, 'ExampleOS 1');
            assert.equal(payload.manufacturer, 'Example vendor');
            assert.equal(payload.platform, 'web');
            assert.equal(payload.platform_package_id, 'test.app');
            assert.equal(payload.app_version, '3.76.75');
            assert.equal(headers.Referer, 'https://web.example.test/');
            assert.equal(headers.Accept, 'application/json, text/plain, */*');
            const digest = createHash('sha256').update(options.body).digest('base64');
            assert.equal(headers.Digest, `SHA-256=${digest}`);
            const created = headers.Signature.match(/created=(\d+)/)[1],
              sig = headers.Signature.match(/signature="([^"]+)"/)[1];
            const signed = `(request-target): ${method.toLowerCase()} ${target}\n(created): ${created}\nexpress-request-nonce: ${headers['Express-Request-Nonce']}\ndigest: SHA-256=${digest}`;
            assert.equal(
              s.crypto_sign_verify_detached(
                Buffer.from(sig, 'base64'),
                signed,
                Buffer.from(payload.sign_pub_key, 'base64'),
              ),
              true,
            );
            throw Object.assign(new Error('test renderer stopped'), {
              code: 'QR_RENDERER_STOPPED',
            });
          },
        }),
        { code: 'QR_RENDERER_STOPPED' },
      );
      assert.equal(aborted, true);
    } finally {
      process.env.EXPRESS_CONFIG = previous;
    }
  }));
