import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Vault } from '../storage/vault.mjs';
import { Store } from '../storage/store.mjs';
import { saveDraft, approveDraft, sendDraft, getDraft } from '../outbox.mjs';
import { Writer, encryptText, encryptEdit } from '../net/writer.mjs';
import { cryptoReady, decryptEvent, unwrapEventKey, verifySignature } from '../net/codec.mjs';
import { ReadSocket } from '../net/phoenix.mjs';

test('all new actions bind approval to their target and content, invalid combinations fail', () => {
  const vault = new Vault(randomBytes(32));
  const db = new Store(':memory:', { vault, account: 'test' });
  try {
    for (const action of ['edit', 'delete', 'thread', 'remove-reaction']) {
      const fields = {
        chatId: 'chat',
        targetId: 'original',
        action,
        ...(action === 'edit' ? { body: 'edited' } : {}),
        ...(action === 'remove-reaction' ? { emoji: '👍' } : {}),
      };
      const d = saveDraft(db, fields);
      approveDraft(db, d.id, d.hash);
      assert.equal(getDraft(db, d.id).data.action, action);
      const rewritten = saveDraft(db, { ...fields, id: d.id, targetId: 'other' });
      assert.notEqual(rewritten.hash, d.hash);
      assert.throws(() => approveDraft(db, d.id, d.hash), { code: 'DRAFT_HASH_MISMATCH' });
    }
    for (const fields of [
      { action: 'edit', targetId: 'm' },
      { action: 'delete', targetId: 'm', body: 'text' },
      { action: 'thread', targetId: 'm', thread: true },
      { action: 'delete' },
      { action: 'message', body: 'text', targetId: 'm' },
      { action: 'unknown', targetId: 'm' },
      { action: 'reaction', targetId: 'm', emoji: 3 },
    ])
      assert.throws(() => saveDraft(db, { chatId: 'c', ...fields }));
  } finally {
    db.close();
    vault.destroy();
  }
});

test('edit preserves the original message key, identity and body metadata for every recipient', async () => {
  const s = await cryptoReady(),
    b = (x) => s.to_base64(x, s.base64_variants.ORIGINAL);
  const sender = s.crypto_box_keypair(),
    recipient = s.crypto_box_keypair(),
    sig = s.crypto_sign_keypair();
  const session = {
    accountId: 'me',
    e2e: { keyId: 'me-key', privateKey: b(sender.privateKey) },
    signing: { id: 'sig', privateKey: b(sig.privateKey) },
  };
  const body = {
    type: 'text',
    body: 'before',
    msg_id: 'original-client-id',
    reply: { sync_id: 'quoted' },
    timestamp: '2026-01-01T00:00:00Z',
  };
  const event = {
    ...(await encryptText(session, 'chat', 'm', body, [
      { id: 'me-key', body: b(sender.publicKey) },
      { id: 'r', body: b(recipient.publicKey) },
    ])),
    sender: 'me',
  };
  const key = unwrapEventKey(event, session.e2e, sender.publicKey);
  try {
    const edit = await encryptEdit(session, event, { ...body, body: 'after' }, key);
    assert.equal(edit.sync_id, 'm');
    assert.equal(edit.keys, undefined);
    for (const [keyId, pair] of [
      ['me-key', sender],
      ['r', recipient],
    ]) {
      const decoded = decryptEvent(
        { ...event, ...edit },
        { keyId, privateKey: b(pair.privateKey) },
        sender.publicKey,
      );
      assert.deepEqual(decoded, { ...body, body: 'after' });
    }
    assert.equal(verifySignature(edit, { body: b(sig.publicKey) }), 'verified');
  } finally {
    s.memzero(key);
  }
});

const writerFor = (sender = 'me', chat = {}) => {
  const calls = [];
  const writer = new Writer(
    { accountId: 'me' },
    {
      socket: {
        request: async (topic, event, payload) => {
          calls.push({ topic, event, payload });
          if (event === 'chat_info')
            return {
              chat_info: {
                group_chat_id: 'c',
                active: true,
                chat_type: 'group_chat',
                threads_enabled: true,
                ...chat,
              },
            };
          if (event === 'event_info')
            return { info: [{ group_chat_id: 'c', sync_id: 'm', sender }] };
          throw Error('unexpected write during prepare');
        },
      },
    },
  );
  return { writer, calls };
};
test('delete and edit use system topic; thread uses parent topic; preflight never writes', async () => {
  const { writer, calls } = writerFor('another-user');
  const deletion = await writer.prepare({ action: 'delete', chatId: 'c', targetId: 'm' });
  assert.deepEqual(deletion, {
    chatId: null,
    event: 'delete_events',
    payload: { group_chat_id: 'c', sync_ids: ['m'] },
  });
  const thread = await writer.prepare({ action: 'thread', chatId: 'c', targetId: 'm' });
  assert.deepEqual(thread, { chatId: 'c', event: 'thread_new', payload: { sync_id: 'm' } });
  await assert.rejects(
    writer.prepare({ action: 'edit', chatId: 'c', targetId: 'm', body: 'edit' }),
    { code: 'EDIT_AUTHOR_MISMATCH' },
  );
  assert.ok(calls.every((c) => ['chat_info', 'event_info'].includes(c.event)));
  const disabled = writerFor('me', { threads_enabled: false }).writer;
  await assert.rejects(disabled.prepare({ action: 'thread', chatId: 'c', targetId: 'm' }), {
    code: 'THREAD_NOT_ALLOWED',
  });
  const reaction = await writer.prepare({
    action: 'remove-reaction',
    chatId: 'c',
    targetId: 'm',
    emoji: '👍',
  });
  assert.equal(reaction.event, 'remove_reaction');
});

test('writer verifies edit, delete and thread receipts; server semantic refusal is rejected', async () => {
  let response;
  const writer = new Writer({}, { socket: { request: async () => response } });
  const edits = { event: 'event_edit', chatId: null, payload: { sync_id: 'm' } };
  response = { event_edit: { sync_id: 'm' } };
  await writer.deliver(edits);
  response = { event_edit: { sync_id: 'other' } };
  await assert.rejects(writer.deliver(edits), { code: 'INVALID_OUTBOUND_RECEIPT' });
  response = { errors: [{ reason: 'no_permission' }] };
  await assert.rejects(writer.deliver({ event: 'delete_events', payload: { sync_ids: ['m'] } }), {
    code: 'PROTOCOL_REQUEST_REJECTED',
  });
  response = { delete_events: ['m'] };
  await writer.deliver({ event: 'delete_events', payload: { sync_ids: ['m'] } });
  response = { thread_new: { thread_id: 't', group_chat_id: 'c' } };
  await writer.deliver({ event: 'thread_new', chatId: 'c', payload: { sync_id: 'm' } });
  response = { thread_new: { thread_id: 't', group_chat_id: 'foreign' } };
  await assert.rejects(
    writer.deliver({ event: 'thread_new', chatId: 'c', payload: { sync_id: 'm' } }),
    { code: 'INVALID_OUTBOUND_RECEIPT' },
  );
});

test('uncertain deletion stays frozen and cannot be retried', async () => {
  const vault = new Vault(randomBytes(32)),
    db = new Store(':memory:', { vault, account: 'test' });
  try {
    const d = saveDraft(db, { action: 'delete', chatId: 'c', targetId: 'm' });
    approveDraft(db, d.id, d.hash);
    const writer = {
      prepare: async () => ({}),
      deliver: async () => {
        throw { code: 'REQUEST_TIMEOUT' };
      },
    };
    await assert.rejects(sendDraft(db, writer, d.id), { code: 'OUTBOX_DELIVERY_UNCERTAIN' });
    await assert.rejects(sendDraft(db, writer, d.id), { code: 'DRAFT_NOT_APPROVED' });
    assert.equal(getDraft(db, d.id).status, 'uncertain');
  } finally {
    db.close();
    vault.destroy();
  }
});

test('all new wire events remain unavailable to ordinary readers', async () => {
  for (const [topic, event] of [
    ['system', 'event_edit'],
    ['system', 'delete_events'],
    ['groupchat:c', 'thread_new'],
    ['groupchat:c', 'remove_reaction'],
  ]) {
    await assert.rejects(new ReadSocket().request(topic, event, {}), {
      code: 'OPERATION_NOT_ALLOWED',
    });
    await assert.rejects(new ReadSocket({ allowWrites: true }).request(topic, event, {}), {
      code: 'NOT_AUTHENTICATED',
    });
  }
});

test('edit preflight reads, decrypts and re-encrypts the original event without sending', async () => {
  const s = await cryptoReady(),
    b = (x) => s.to_base64(x, s.base64_variants.ORIGINAL);
  const keys = s.crypto_box_keypair(),
    sig = s.crypto_sign_keypair();
  const session = {
    accountId: 'me',
    e2e: { keyId: 'my-key', privateKey: b(keys.privateKey) },
    signing: { id: 'sig', privateKey: b(sig.privateKey) },
  };
  const body = {
    type: 'text',
    body: 'before',
    timestamp: '2026-01-01T00:00:00Z',
    reply: { sync_id: 'quote' },
  };
  const event = {
    ...(await encryptText(session, 'c', 'm', body, [{ id: 'my-key', body: b(keys.publicKey) }])),
    sender: 'me',
    sender_key_id: 'my-key',
    event_type: 'message_new',
    inserted_at: '2026-01-01T00:00:00Z',
  };
  const calls = [];
  const writer = new Writer(session, {
    socket: {
      request: async (topic, name) => {
        calls.push(name);
        if (name === 'chat_info')
          return { chat_info: { group_chat_id: 'c', active: true, chat_type: 'group_chat' } };
        if (name === 'event_info') return { info: [event] };
        throw Error('unexpected write');
      },
    },
    http: async () => ({
      result: [
        { id: 'my-key', body: b(keys.publicKey), user_huid: 'me' },
        { id: 'sig', body: b(sig.publicKey), user_huid: 'me' },
      ],
    }),
  });
  const prepared = await writer.prepare({
    action: 'edit',
    chatId: 'c',
    targetId: 'm',
    body: 'after',
  });
  assert.equal(prepared.chatId, null);
  assert.equal(prepared.event, 'event_edit');
  assert.deepEqual(decryptEvent({ ...event, ...prepared.payload }, session.e2e, keys.publicKey), {
    ...body,
    body: 'after',
  });
  assert.deepEqual(calls, ['chat_info', 'event_info']);
});

test('thread ID survives repeated sends of the same delivered draft', async () => {
  const vault = new Vault(randomBytes(32)),
    db = new Store(':memory:', { vault, account: 'test' });
  try {
    const d = saveDraft(db, { action: 'thread', chatId: 'c', targetId: 'm' });
    approveDraft(db, d.id, d.hash);
    let sends = 0;
    const writer = {
      prepare: async () => ({}),
      deliver: async () => {
        sends++;
        return { thread_new: { thread_id: 't', group_chat_id: 'c' } };
      },
    };
    assert.equal((await sendDraft(db, writer, d.id)).threadId, 't');
    const repeated = await sendDraft(db, writer, d.id);
    assert.equal(repeated.threadId, 't');
    assert.equal(repeated.alreadySent, true);
    assert.equal(sends, 1);
  } finally {
    db.close();
    vault.destroy();
  }
});
