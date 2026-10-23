import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Vault } from '../storage/vault.mjs';
import { Store } from '../storage/store.mjs';
import {
  saveDraft,
  approveDraft,
  getDraft,
  sendDraft,
  checkDraft,
  discardDraft,
  prepareDraft,
} from '../outbox.mjs';
import { encryptText, Writer } from '../net/writer.mjs';
import { ReadSocket } from '../net/phoenix.mjs';
import { cryptoReady, decryptEvent, verifySignature } from '../net/codec.mjs';
const make = () => new Store(':memory:', { vault: new Vault(randomBytes(32)), account: 'test' });
const draft = (db) => saveDraft(db, { chatId: 'chat', body: 'Hello', replyId: 'target' });
const approved = (db) => {
  const d = draft(db);
  approveDraft(db, d.id, d.hash);
  return d;
};
test('approval binds exact content, rewrite resets approval, sent drafts cannot be rewritten', async () => {
  const db = make(),
    d = approved(db);
  const changed = saveDraft(db, { id: d.id, chatId: 'elsewhere', body: 'changed' });
  assert.equal(getDraft(db, d.id).status, 'draft');
  assert.notEqual(d.syncId, changed.syncId);
  assert.throws(() => approveDraft(db, d.id, d.hash), { code: 'DRAFT_HASH_MISMATCH' });
  await assert.rejects(sendDraft(db, {}, d.id), { code: 'DRAFT_NOT_APPROVED' });
  approveDraft(db, d.id, changed.hash);
  let sends = 0;
  const writer = {
    prepare: async (d) => d,
    deliver: async () => {
      sends++;
      return { inserted_at: 'now' };
    },
  };
  await sendDraft(db, writer, d.id);
  await sendDraft(db, writer, d.id);
  assert.equal(sends, 1);
  assert.throws(() => saveDraft(db, { id: d.id, chatId: 'chat', body: 'new' }), {
    code: 'DRAFT_FROZEN',
  });
  assert.throws(() => discardDraft(db, d.id), { code: 'DRAFT_FROZEN' });
  db.close();
});
test('timeout and process-interrupted sending state cannot automatically retry; check is read only', async () => {
  const db = make(),
    d = approved(db);
  let sends = 0;
  const writer = {
    prepare: async (x) => x,
    deliver: async () => {
      sends++;
      throw { code: 'REQUEST_TIMEOUT' };
    },
    checkMessage: async () => ({ syncId: d.syncId }),
  };
  await assert.rejects(sendDraft(db, writer, d.id), { code: 'OUTBOX_DELIVERY_UNCERTAIN' });
  assert.equal(getDraft(db, d.id).status, 'uncertain');
  await assert.rejects(sendDraft(db, writer, d.id), { code: 'DRAFT_NOT_APPROVED' });
  assert.equal(sends, 1);
  assert.equal((await checkDraft(db, writer, d.id)).status, 'sent');
  db.close();
});
test('preflight failure keeps approval; concurrent rewrite during preflight cancels send', async () => {
  const db = make(),
    d = approved(db);
  await assert.rejects(
    sendDraft(
      db,
      {
        prepare: async () => {
          throw Error('offline');
        },
      },
      d.id,
    ),
  );
  assert.equal(getDraft(db, d.id).status, 'approved');
  let calls = 0;
  await assert.rejects(
    sendDraft(
      db,
      {
        prepare: async () => {
          saveDraft(db, { id: d.id, chatId: 'chat', body: 'new' });
          return {};
        },
        deliver: async () => {
          calls++;
        },
      },
      d.id,
    ),
    { code: 'DRAFT_CHANGED' },
  );
  assert.equal(calls, 0);
  db.close();
});
test('reaction approval identifies target and emoji; rejected delivery never claims success', async () => {
  const db = make(),
    d = saveDraft(db, { chatId: 'chat', emoji: '👍', targetId: 'target' });
  approveDraft(db, d.id, d.hash);
  await assert.rejects(
    sendDraft(
      db,
      {
        prepare: async (d) => d,
        deliver: async () => {
          throw { code: 'PROTOCOL_REQUEST_REJECTED' };
        },
      },
      d.id,
    ),
    { code: 'OUTBOX_REJECTED' },
  );
  assert.equal(getDraft(db, d.id).status, 'rejected');
  db.close();
});
test('outbound crypto decrypts for every recipient, signs base64 payload, authenticates chat and ID', async () => {
  const s = await cryptoReady(),
    b = (x) => s.to_base64(x, s.base64_variants.ORIGINAL),
    sender = s.crypto_box_keypair(),
    sig = s.crypto_sign_keypair(),
    a = s.crypto_box_keypair(),
    c = s.crypto_box_keypair();
  const session = {
    e2e: { privateKey: b(sender.privateKey), keyId: 'sender' },
    signing: { id: 'sign', privateKey: b(sig.privateKey) },
  };
  const body = { type: 'text', body: 'Test reply', reply: { sync_id: 'original' } };
  const envelope = await encryptText(session, 'chat', 'msg', body, [
    { id: 'a', body: b(a.publicKey) },
    { id: 'c', body: b(c.publicKey) },
  ]);
  for (const [id, k] of [
    ['a', a],
    ['c', c],
  ])
    assert.deepEqual(
      decryptEvent(envelope, { keyId: id, privateKey: b(k.privateKey) }, sender.publicKey),
      body,
    );
  assert.equal(verifySignature(envelope, { body: b(sig.publicKey) }), 'verified');
  assert.throws(
    () =>
      decryptEvent(
        { ...envelope, group_chat_id: 'other' },
        { keyId: 'a', privateKey: b(a.privateKey) },
        sender.publicKey,
      ),
    { code: 'MESSAGE_DECRYPT_FAILED' },
  );
  assert.throws(
    () =>
      decryptEvent(
        { ...envelope, sync_id: 'other' },
        { keyId: 'a', privateKey: b(a.privateKey) },
        sender.publicKey,
      ),
    { code: 'MESSAGE_DECRYPT_FAILED' },
  );
});
test('read socket still rejects writes, opt-in writer permits only supported actions', async () => {
  const read = new ReadSocket(),
    write = new ReadSocket({ allowWrites: true });
  await assert.rejects(read.request('groupchat:chat', 'message_new', {}), {
    code: 'OPERATION_NOT_ALLOWED',
  });
  await assert.rejects(write.request('groupchat:chat', 'message_delete', {}), {
    code: 'OPERATION_NOT_ALLOWED',
  });
  await assert.rejects(write.request('groupchat:chat', 'message_new', {}), {
    code: 'NOT_AUTHENTICATED',
  });
});
test('reaction wire format checks target sender and never sends during prepare', async () => {
  const calls = [],
    writer = new Writer(
      { server: 'https://example.test', accountId: 'me' },
      {
        socket: {
          request: async (topic, event, payload) => {
            calls.push(event);
            if (event === 'chat_info')
              return { chat_info: { group_chat_id: 'chat', active: true, chat_type: 'chat' } };
            if (event === 'event_info')
              return { info: [{ sync_id: 'target', group_chat_id: 'chat', sender: 'author' }] };
            throw Error('unexpected');
          },
        },
      },
    );
  const p = await writer.prepare({
    action: 'reaction',
    chatId: 'chat',
    targetId: 'target',
    emoji: '👍',
  });
  assert.deepEqual(p, {
    chatId: 'chat',
    event: 'add_reaction',
    payload: { reaction: '👍', event_sync_id: 'target', event_sender: 'author' },
  });
  assert.deepEqual(calls, ['chat_info', 'event_info']);
});
test('restart preserves sending and missing server result does not permit resend', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs'),
    { tmpdir } = await import('node:os'),
    { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'express-outbox-')),
    file = join(dir, 'db.sqlite'),
    vault = new Vault(randomBytes(32));
  let db = new Store(file, { vault, account: 'test' });
  try {
    const d = approved(db);
    db.db.prepare("UPDATE drafts SET status='sending' WHERE id=?").run(d.id);
    db.close();
    db = new Store(file, { vault, account: 'test' });
    const r = await checkDraft(
      db,
      {
        checkMessage: async () => {
          throw { code: 'TARGET_UNAVAILABLE' };
        },
      },
      d.id,
    );
    assert.equal(r.status, 'sending');
    assert.equal(r.verified, false);
    await assert.rejects(sendDraft(db, {}, d.id), { code: 'DRAFT_NOT_APPROVED' });
  } finally {
    db.close();
    vault.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('CLI can create, inspect, approve and rewrite reply/reaction drafts offline', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs'),
    { tmpdir } = await import('node:os'),
    { join } = await import('node:path'),
    { spawnSync } = await import('node:child_process'),
    { fileURLToPath } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'express-drafts-')),
    file = join(dir, 'db.sqlite'),
    key = randomBytes(32),
    vault = new Vault(key),
    db = new Store(file, { vault, account: 'test' });
  db.close();
  writeFileSync(join(dir, 'archive.key'), key, { mode: 0o600 });
  writeFileSync(join(dir, 'reply.txt'), 'Synthetic reply');
  const run = (args) => {
    const p = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../cli.mjs', import.meta.url)),
        '--db',
        file,
        '--vault-key',
        join(dir, 'archive.key'),
        ...args,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout).result;
  };
  try {
    const d = run([
      'draft',
      'create',
      '--chat',
      'chat',
      '--reply-to',
      'original',
      '--body-file',
      join(dir, 'reply.txt'),
    ]);
    assert.equal(d.replyId, 'original');
    const shown = run(['draft', 'show', '--id', d.id]);
    assert.equal(shown.body, 'Synthetic reply');
    assert.equal(shown.hash, d.hash);
    assert.equal(run(['draft', 'approve', '--id', d.id, '--hash', shown.hash]).status, 'approved');
    const r = run([
      'draft',
      'rewrite',
      '--id',
      d.id,
      '--chat',
      'chat',
      '--target',
      'original',
      '--emoji',
      '👍',
    ]);
    assert.equal(r.status, 'draft');
    assert.equal(r.action, 'reaction');
  } finally {
    vault.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepare validates a draft without claiming, approving or sending it; output contains no envelope', async () => {
  const db = make(),
    d = draft(db);
  let sends = 0;
  const writer = {
    prepare: async () => ({
      event: 'message_new',
      payload: { keys: [{ key: 'SECRET' }], payload: 'CIPHERTEXT' },
    }),
    deliver: async () => {
      sends++;
    },
  };
  const result = await prepareDraft(db, writer, d.id);
  assert.equal(result.ready, true);
  assert.equal(result.sent, false);
  assert.equal(result.recipientKeys, 1);
  assert.equal(getDraft(db, d.id).status, 'draft');
  assert.equal(sends, 0);
  assert.ok(!JSON.stringify(result).includes('SECRET'));
  assert.ok(!JSON.stringify(result).includes('CIPHERTEXT'));
  assert.equal(
    db.db.prepare("SELECT count(*) n FROM sources WHERE kind='outbox_request'").get().n,
    0,
  );
  await assert.rejects(sendDraft(db, writer, d.id), { code: 'DRAFT_NOT_APPROVED' });
  db.close();
});
test('prepare rejects a draft rewritten while waiting for network reads', async () => {
  const db = make(),
    d = draft(db);
  await assert.rejects(
    prepareDraft(
      db,
      {
        prepare: async () => {
          saveDraft(db, { id: d.id, chatId: 'other', body: 'changed' });
          return { event: 'message_new', payload: { keys: [] } };
        },
      },
      d.id,
    ),
    { code: 'DRAFT_CHANGED' },
  );
  db.close();
});
test('failed delivery leaves a safe durable diagnostic and check updates it', async () => {
  const db = make(),
    d = approved(db);
  await assert.rejects(
    sendDraft(
      db,
      {
        prepare: async (x) => x,
        deliver: async () => {
          const e = new Error('private exception details');
          e.code = 'SOCKET_CLOSED';
          throw e;
        },
      },
      d.id,
    ),
    { code: 'OUTBOX_DELIVERY_UNCERTAIN' },
  );
  const detail = db.getEntity('outbox_attempt', d.id).data;
  assert.equal(detail.code, 'SOCKET_CLOSED');
  assert.equal(detail.status, 'uncertain');
  assert.ok(!JSON.stringify(detail).includes('private exception'));
  await checkDraft(db, { checkMessage: async () => ({ syncId: d.syncId }) }, d.id);
  assert.equal(db.getEntity('outbox_attempt', d.id).data.status, 'sent');
  db.close();
});

test('cancellation during read-only preflight keeps approval and never claims delivery', async () => {
  const db = make(),
    d = approved(db),
    controller = new AbortController();
  let delivered = false;
  const writer = {
    signal: controller.signal,
    prepare: async () => {
      controller.abort();
      return {};
    },
    deliver: async () => {
      delivered = true;
    },
  };
  try {
    await assert.rejects(sendDraft(db, writer, d.id), { code: 'CANCELLED' });
    assert.equal(getDraft(db, d.id).status, 'approved');
    assert.equal(delivered, false);
    assert.equal(
      db.db.prepare("SELECT count(*) n FROM sources WHERE kind='outbox_request'").get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test('archiving an uncertain reaction hides it locally without permitting a retry', async () => {
  const { archiveDraft } = await import('../outbox.mjs');
  const db = make();
  const d = saveDraft(db, { chatId: 'chat', emoji: '👍', targetId: 'target' });
  approveDraft(db, d.id, d.hash);
  try {
    await assert.rejects(
      sendDraft(
        db,
        {
          prepare: async () => ({}),
          deliver: async () => {
            throw { code: 'REQUEST_TIMEOUT' };
          },
        },
        d.id,
      ),
    );
    assert.throws(() => archiveDraft(db, d.id, 'bad'), { code: 'DRAFT_HASH_MISMATCH' });
    assert.equal(archiveDraft(db, d.id, d.hash).status, 'uncertain');
    assert.ok(db.getEntity('outbox_archive', d.id));
    await assert.rejects(sendDraft(db, {}, d.id), { code: 'DRAFT_NOT_APPROVED' });
    assert.throws(() => saveDraft(db, { id: d.id, chatId: 'chat', body: 'retry' }), {
      code: 'DRAFT_FROZEN',
    });
  } finally {
    db.close();
  }
});
