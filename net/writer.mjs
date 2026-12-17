import { randomUUID } from 'node:crypto';
import { ArchiveReader } from './archive-reader.mjs';
import { ReadSocket } from './phoenix.mjs';
import { cryptoReady, decode } from './codec.mjs';
import { ExpressError, required } from './errors.mjs';

// Wire format reconstructed from the official client. No plaintext fallback.
export async function encryptText(session, chatId, syncId, body, recipientKeys) {
  const s = await cryptoReady(),
    b64 = (x) => s.to_base64(x, s.base64_variants.ORIGINAL),
    pack = (a, b) => new Uint8Array([...a, ...b]);
  if (!recipientKeys.length) throw new ExpressError('RECIPIENT_KEYS_REQUIRED');
  const key = s.randombytes_buf(32),
    privateKey = decode(session.e2e.privateKey, 32),
    signKey = decode(session.signing.privateKey, 64);
  try {
    const nonce = s.randombytes_buf(24),
      payload = b64(
        pack(
          nonce,
          s.crypto_aead_xchacha20poly1305_ietf_encrypt(
            JSON.stringify(body),
            `${chatId}:${syncId}`,
            null,
            nonce,
            key,
          ),
        ),
      );
    const keys = recipientKeys.map((k) => {
      const n = s.randombytes_buf(24);
      return {
        key_id: required(k.id),
        algo: 'xsalsa20:xchacha20_aead_ietf',
        key: b64(pack(n, s.crypto_box_easy(key, n, decode(k.body, 32), privateKey))),
      };
    });
    return {
      group_chat_id: chatId,
      sync_id: syncId,
      payload,
      keys,
      signature: {
        sign: b64(s.crypto_sign_detached(payload, signKey)),
        sign_key_id: required(session.signing.id),
        sign_algo: 'ed25519',
      },
    };
  } finally {
    s.memzero(key);
    s.memzero(privateKey);
    s.memzero(signKey);
  }
}
export class Writer extends ArchiveReader {
  #session;
  constructor(session, options = {}) {
    super(session, { ...options, socket: options.socket ?? new ReadSocket({ allowWrites: true }) });
    this.#session = session;
  }
  async target(chatId, id) {
    const r = await this.eventsInfo(chatId, [id]);
    const event = r.info?.find((e) => e.sync_id === id && e.group_chat_id === chatId);
    if (!event || event.deleted_at) throw new ExpressError('TARGET_UNAVAILABLE');
    return event;
  }
  async prepare(data) {
    const chatId = required(data.chatId);
    if (
      !['message', 'reaction', 'remove-reaction', 'edit', 'delete', 'thread'].includes(data.action)
    )
      throw new ExpressError('UNSUPPORTED_DRAFT_ACTION');
    const r = data.thread
      ? await this.request('thread_info', { thread_id: chatId })
      : await this.info(chatId);
    const chat = data.thread ? r.thread_info : r.chat_info;
    if (!chat || (chat.group_chat_id !== chatId && chat.thread_id !== chatId))
      throw new ExpressError('CHAT_INFO_MISMATCH');
    if (chat.active === false || chat.left || chat.deleted_at)
      throw new ExpressError('CHAT_NOT_WRITABLE');
    if (chat.chat_type === 'global' || chat.stealth_enabled)
      throw new ExpressError('UNSUPPORTED_OUTBOUND_CHAT');
    if (['edit', 'delete', 'thread'].includes(data.action)) {
      const targetId = required(data.targetId);
      const event = await this.target(chatId, targetId);
      if (data.action === 'delete')
        return {
          chatId: null,
          event: 'delete_events',
          payload: { group_chat_id: chatId, sync_ids: [targetId] },
        };
      if (data.action === 'thread') {
        if (data.thread || !chat.threads_enabled || event.stealth)
          throw new ExpressError('THREAD_NOT_ALLOWED');
        return { chatId, event: 'thread_new', payload: { sync_id: targetId } };
      }
      if (event.sender !== this.#session.accountId) throw new ExpressError('EDIT_AUTHOR_MISMATCH');
      const decoded = await this.decodeRecord(event);
      if (decoded.error || decoded.body?.type !== 'text')
        throw new ExpressError('EDIT_TEXT_REQUIRED');
      if (typeof data.body !== 'string' || !data.body.trim()) throw new ExpressError('EMPTY_DRAFT');
      const body = { ...decoded.body, body: data.body };
      const key = await this.fileKey(event);
      try {
        return {
          chatId: null,
          event: 'event_edit',
          payload: await encryptEdit(this.#session, event, body, key),
        };
      } finally {
        (await cryptoReady()).memzero(key);
      }
    }
    if (['reaction', 'remove-reaction'].includes(data.action)) {
      const event = await this.target(chatId, required(data.targetId));
      return {
        chatId,
        event: data.action === 'reaction' ? 'add_reaction' : 'remove_reaction',
        payload: {
          reaction: required(data.emoji),
          event_sync_id: data.targetId,
          event_sender: required(event.sender),
        },
      };
    }
    const keys = chat.keys;
    if (!Array.isArray(keys) || !keys.length || keys.some((k) => typeof k !== 'string'))
      throw new ExpressError('RECIPIENT_KEYS_REQUIRED');
    const body = {
      type: 'text',
      body: data.body,
      msg_id: randomUUID(),
      from: this.#session.accountId,
      timestamp: new Date().toISOString(),
      group_chat_id: chatId,
      lat: 0,
      lng: 0,
      link_meta_disabled: true,
    };
    if (data.replyId) {
      const event = await this.target(chatId, data.replyId),
        decoded = await this.decodeRecord(event);
      if (decoded.error || !decoded.body) throw new ExpressError('REPLY_UNREADABLE');
      // Text-only quotation: never download/forward attachment bytes or secrets.
      body.reply = {
        sync_id: data.replyId,
        group_chat_id: chatId,
        reply_type: data.thread ? 'thread' : required(chat.chat_type),
        sender_conn_type: event.sender_conn_type ?? event.conn_type ?? 'cts',
        source_name: chat.name ?? '',
        payload: { type: 'text', body: decoded.body.body ?? '', from: event.sender },
      };
    }
    const recipients = [];
    for (const id of new Set(keys)) recipients.push(await this.key(id));
    return {
      chatId,
      event: 'message_new',
      payload: await encryptText(this.#session, chatId, required(data.syncId), body, recipients),
    };
  }
  async deliver(prepared) {
    const response = await this.request(prepared.event, prepared.payload, prepared.chatId);
    if (response?.status === 'error' || response?.errors?.length)
      throw new ExpressError('PROTOCOL_REQUEST_REJECTED');
    if (
      prepared.event === 'event_edit' &&
      response?.event_edit?.sync_id !== prepared.payload.sync_id
    )
      throw new ExpressError('INVALID_OUTBOUND_RECEIPT');
    if (
      prepared.event === 'delete_events' &&
      !prepared.payload.sync_ids.every((id) => response?.delete_events?.includes(id))
    )
      throw new ExpressError('INVALID_OUTBOUND_RECEIPT');
    if (
      prepared.event === 'thread_new' &&
      (!response?.thread_new?.thread_id || response.thread_new.group_chat_id !== prepared.chatId)
    )
      throw new ExpressError('INVALID_OUTBOUND_RECEIPT');
    return response;
  }
  async checkMessage(data) {
    const e = await this.target(data.chatId, data.syncId);
    if (e.sender !== this.#session.accountId) throw new ExpressError('OUTBOX_AUTHOR_MISMATCH');
    return { syncId: e.sync_id, insertedAt: e.inserted_at };
  }
}

// An edit retains the original symmetric key and message identity. Only its
// nonce and signature change; recipients already hold the original wrapped key.
export async function encryptEdit(session, event, body, key) {
  const s = await cryptoReady();
  const nonce = s.randombytes_buf(24);
  const algo = (
    event.key?.key_id === session.e2e.keyId
      ? event.key
      : event.keys?.find((k) => k.key_id === session.e2e.keyId)
  )?.algo;
  if (!['xsalsa20:xchacha20_aead_ietf', 'xsalsa20', 'xsalsa20:chacha20'].includes(algo))
    throw new ExpressError('UNSUPPORTED_MESSAGE_ALGORITHM');
  const bytes =
    algo === 'xsalsa20:xchacha20_aead_ietf'
      ? s.crypto_aead_xchacha20poly1305_ietf_encrypt(
          JSON.stringify(body),
          `${required(event.group_chat_id)}:${required(event.sync_id)}`,
          null,
          nonce,
          key,
        )
      : s.crypto_secretbox_easy(JSON.stringify(body), nonce, key);
  const payload = s.to_base64(new Uint8Array([...nonce, ...bytes]), s.base64_variants.ORIGINAL);
  const signKey = decode(session.signing.privateKey, 64);
  try {
    return {
      group_chat_id: event.group_chat_id,
      sync_id: event.sync_id,
      payload,
      signature: {
        sign: s.to_base64(s.crypto_sign_detached(payload, signKey), s.base64_variants.ORIGINAL),
        sign_key_id: required(session.signing.id),
        sign_algo: 'ed25519',
      },
    };
  } finally {
    s.memzero(signKey);
  }
}
