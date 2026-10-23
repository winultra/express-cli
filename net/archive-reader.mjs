import { downloadBytes } from './binary.mjs';
import { ReadSocket } from './phoenix.mjs';
import { requestJSON } from './http.mjs';
import {
  cryptoReady,
  decode,
  decryptEvent,
  normalize,
  verifySignature,
  unwrapEventKey,
} from './codec.mjs';
import { ExpressError, required } from './errors.mjs';
import { publicSource } from '../storage/vault.mjs';
export class ArchiveReader {
  #session;
  #socket;
  #keys = new Map();
  #threadQueue = Promise.resolve();
  constructor(session, { socket = new ReadSocket(), http = requestJSON, signal } = {}) {
    this.#session = session;
    this.#socket = socket;
    this.signal = signal;
    this.http = http;
    this.account = JSON.stringify([session.server, session.accountId]);
    this.server = session.server;
  }
  async connect() {
    if (this.#session.phase !== 'ready') throw new ExpressError('SESSION_SETUP_INCOMPLETE');
    await cryptoReady();
    await this.#socket.connect(this.#session);
  }
  close() {
    this.#socket.close();
  }
  async request(event, payload = {}, chat = null) {
    if (this.signal?.aborted) throw new ExpressError('CANCELLED');
    return this.#socket.request(chat ? `groupchat:${chat}` : 'system', event, payload);
  }
  async rest(path, { body, method = 'GET' } = {}) {
    return this.http(this.#session.server, method, path, {
      body,
      signal: this.signal,
      headers: { Authorization: `Bearer ${this.#session.token}` },
    });
  }
  async catalogue({ since = null } = {}) {
    const r = await this.request('chat_list', { since, request_version: 6 });
    if (!Array.isArray(r?.chat_list)) throw new ExpressError('INVALID_CHAT_LIST');
    return r;
  }
  async info(chatId) {
    return this.request('chat_info', { group_chat_id: required(chatId), request_version: 6 });
  }
  // The deployed server did not isolate concurrent thread_list requests:
  // foreign-parent rows/timeouts were observed. Keep this method serial per socket.
  async #threadList(payload) {
    const run = this.#threadQueue.then(async () => {
      const raw = await this.request('thread_list', payload);
      if (!Array.isArray(raw?.thread_list)) throw new ExpressError('INVALID_THREAD_LIST');
      if (raw.thread_list.some((t) => t.group_chat_id !== payload.group_chat_id))
        throw new ExpressError('THREAD_PARENT_MISMATCH');
      return raw;
    });
    this.#threadQueue = run.catch(() => {});
    return run;
  }
  async threadChanges(chatId, { since } = {}) {
    return this.#threadList({
      group_chat_id: required(chatId),
      since: required(since),
      request_version: 2,
    });
  }
  async threadPage(chatId, { offset = 0, since = null } = {}) {
    return this.#threadList({
      group_chat_id: required(chatId),
      ...(offset ? { offset } : {}),
      request_version: 2,
      limit: 100,
    });
  }
  async reactions(chatId, ids) {
    return this.request('get_reactions_info', { event_sync_ids: ids }, chatId);
  }
  async reactionUsers(chatId, id, reaction, { offset = 0, limit = 100 } = {}) {
    return this.request(
      'get_reactions_by_users',
      { event_sync_id: id, reaction, limit, offset },
      chatId,
    );
  }
  async profiles(ids) {
    if (!ids.length) return { result: [] };
    return this.rest('/api/v1/phonebook/cts_profiles/query', {
      method: 'POST',
      body: { huids: ids },
    });
  }
  async stickers(after = null) {
    return this.rest(
      '/api/v2/stickers/packs' + (after ? '?after=' + encodeURIComponent(after) : ''),
    );
  }
  async stickerPack(id) {
    return this.rest('/api/v2/stickers/packs/' + encodeURIComponent(id));
  }
  async files(chatId, { fileId = null, after = null } = {}) {
    const path =
      '/api/v2/file_service/files/groupchat_file/' +
      encodeURIComponent(required(chatId)) +
      (fileId ? '/' + encodeURIComponent(fileId) : '');
    const query = new URLSearchParams({ key_id: this.#session.e2e.keyId });
    if (after) query.set('after', after);
    return this.rest(path + '?' + query);
  }
  async eventsInfo(chatId, ids) {
    return this.request('event_info', {
      ...(chatId ? { group_chat_id: chatId } : {}),
      sync_ids: ids,
    });
  }
  async changes(since) {
    return this.request('events_changes', { since });
  }
  async poll(id, sourceServerId) {
    return this.request('poll_subscribe', {
      poll_id: required(id),
      ...(sourceServerId ? { source_server_id: sourceServerId } : {}),
    });
  }
  async pollVoters(id, variant, { offset = 0, limit = 100 } = {}) {
    const query = new URLSearchParams({
      variant_id: String(variant),
      offset: String(offset),
      limit: String(limit),
    });
    return this.rest('/api/v1/polls/' + encodeURIComponent(required(id)) + '/user_votes?' + query);
  }
  async key(id) {
    required(id);
    if (this.#keys.has(id)) return this.#keys.get(id);
    const r = await this.rest('/api/v1/kdc/keys/?ids=' + encodeURIComponent(id));
    if (!Array.isArray(r?.result)) throw new ExpressError('INVALID_KDC_RESPONSE');
    for (const k of r.result) if (k.id) this.#keys.set(k.id, k);
    const key = this.#keys.get(id);
    if (!key) throw new ExpressError('SENDER_KEY_UNAVAILABLE');
    return key;
  }
  async download(url, options = {}) {
    return downloadBytes(this.#session.server, url, {
      ...options,
      signal: this.signal,
      token: this.#session.token,
    });
  }
  async fileKey(event) {
    const key = await this.key(event.sender_key_id);
    return unwrapEventKey(event, this.#session.e2e, decode(key.body, 32));
  }
  async decodeRecord(event) {
    const record = { event };
    try {
      if (event.deleted_at && !event.payload) {
        record.body = {};
        record.message = { ...normalize(event, {}), contentKind: 'deleted', deleted: true };
        record.verification = 'not_applicable';
        return record;
      }
      if (
        event.payload &&
        typeof event.payload === 'object' &&
        !event.key &&
        !event.sender_key_id &&
        event.event_type !== 'message_new'
      ) {
        record.body = event.payload;
        record.message = { ...normalize(event, event.payload), contentKind: 'service' };
        record.verification = 'not_applicable';
        return record;
      }
      const sender = await this.key(event.sender_key_id);
      if (sender.user_huid && sender.user_huid !== event.sender && !event.shared && !event.global)
        throw new ExpressError('SENDER_KEY_OWNER_MISMATCH');
      const cryptoEvent =
        event.event_type === 'app_event' && typeof event.payload?.event === 'string'
          ? { ...event, payload: event.payload.event }
          : event;
      const decoded = decryptEvent(cryptoEvent, this.#session.e2e, decode(sender.body, 32));
      record.body = cryptoEvent === event ? decoded : { ...event.payload, event: decoded };
      let signing = null;
      if (event.signature?.sign_key_id) {
        try {
          signing = await this.key(event.signature.sign_key_id);
        } catch (e) {
          if (e.code !== 'SENDER_KEY_UNAVAILABLE') throw e;
        }
      }
      record.verification = verifySignature(event, signing);
      if (
        signing?.user_huid &&
        signing.user_huid !== event.sender &&
        !event.shared &&
        !event.global
      )
        throw new ExpressError('SIGNATURE_OWNER_MISMATCH');
      if (record.verification === 'invalid') throw new ExpressError('INVALID_MESSAGE_SIGNATURE');
      record.message = {
        ...normalize(event, record.body),
        contentKind: record.body.type ?? 'message',
        decryption: 'authenticated',
      };
      return record;
    } catch (e) {
      if (!(e instanceof ExpressError)) throw e;
      record.error = e.code;
      return record;
    }
  }
  async history(chatId, { cursor = null, limit = 50, thread = false } = {}) {
    required(chatId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new ExpressError('INVALID_LIMIT');
    const raw = await this.request(
      'events_history',
      {
        direction: 'backward',
        group_chat_id: chatId,
        limit,
        skip_non_affecting_rc: false,
        skip_to_sync_id_event: true,
        last_ignore_messages_at: null,
        ...(cursor ? { sync_id: cursor } : {}),
      },
      thread ? null : chatId,
    );
    if (!Array.isArray(raw?.history)) throw new ExpressError('INVALID_HISTORY_RESPONSE');
    const records = [];
    for (const event of raw.history) {
      required(event.sync_id);
      if (event.group_chat_id !== chatId) throw new ExpressError('HISTORY_CHAT_MISMATCH');
      if (event.sync_id === cursor) continue;
      records.push(await this.decodeRecord(event));
    }
    // Thread history may include its boundary even with skip_to_sync_id_event.
    // Only an explicitly terminal boundary-only page is equivalent to EOF.
    if (cursor && raw.history.length && !records.length && raw.has_more_events !== false)
      throw new ExpressError('PAGINATION_STALLED');
    return {
      raw,
      records,
      nextCursor: records.length ? records.at(-1).event.sync_id : null,
      observedAt: new Date().toISOString(),
    };
  }
  // For query/API output use publicSource, never raw snapshots or session.
  public(value) {
    return publicSource(value);
  }
}
