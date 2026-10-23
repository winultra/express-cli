import { ReadSocket } from './phoenix.mjs';
import { requestJSON } from './http.mjs';
import { cryptoReady, decode, decryptEvent, normalize } from './codec.mjs';
import { ExpressError, required } from './errors.mjs';
export class ExpressReader {
  #session;
  #socket;
  #keys = new Map();
  constructor(session, { socket = new ReadSocket(), http = requestJSON } = {}) {
    this.#session = session;
    this.#socket = socket;
    this.http = http;
  }
  async connect() {
    if (this.#session.phase !== 'ready') throw new ExpressError('SESSION_SETUP_INCOMPLETE');
    await cryptoReady();
    await this.#socket.connect(this.#session);
  }
  close() {
    this.#socket.close();
  }
  async chats() {
    const r = await this.#socket.request('system', 'chat_list', {
      since: null,
      request_version: 6,
    });
    if (!Array.isArray(r?.chat_list)) throw new ExpressError('INVALID_CHAT_LIST');
    return {
      observedAt: new Date().toISOString(),
      coverage: 'catalog_response',
      chats: r.chat_list.map((c) => ({
        id: required(c.group_chat_id),
        name: typeof c.name === 'string' ? c.name : null,
        type: c.chat_type,
        parent: c.parent_chat_id ?? null,
        lastEventAt:
          typeof c.last_event_inserted_at === 'number'
            ? c.last_event_inserted_at
            : Date.parse(c.last_event_inserted_at) || null,
        active: !!c.active,
        left: !!c.left,
        threadsEnabled: !!c.threads_enabled,
      })),
    };
  }
  async threads(chatId) {
    const r = await this.#socket.request('system', 'thread_list', {
      group_chat_id: required(chatId),
      since: null,
      request_version: 6,
      limit: 100,
    });
    if (!Array.isArray(r?.thread_list)) throw new ExpressError('INVALID_THREAD_LIST');
    return {
      coverage: 'single_page',
      threads: r.thread_list.map((t) => ({
        id: required(t.sync_id ?? t.thread_id),
        parent: chatId,
      })),
    };
  }
  async #key(keyId) {
    required(keyId);
    if (this.#keys.has(keyId)) return this.#keys.get(keyId);
    const r = await this.http(
      this.#session.server,
      'GET',
      '/api/v1/kdc/keys/?ids=' + encodeURIComponent(keyId),
      { headers: { Authorization: `Bearer ${this.#session.token}` } },
    );
    if (!Array.isArray(r?.result)) throw new ExpressError('INVALID_KDC_RESPONSE');
    const k = r.result.find((k) => k.id === keyId);
    if (!k) throw new ExpressError('SENDER_KEY_UNAVAILABLE');
    const bytes = decode(k.body, 32);
    this.#keys.set(keyId, bytes);
    return bytes;
  }
  async history(chatId, { cursor = null, limit = 50, thread = false } = {}) {
    required(chatId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new ExpressError('INVALID_LIMIT');
    if (cursor !== null) required(cursor);
    const payload = {
      direction: 'backward',
      group_chat_id: chatId,
      limit,
      skip_non_affecting_rc: true,
      skip_to_sync_id_event: true,
      last_ignore_messages_at: null,
      ...(cursor ? { sync_id: cursor } : {}),
    };
    const r = await this.#socket.request(
      thread ? 'system' : `groupchat:${chatId}`,
      'events_history',
      payload,
    );
    if (!Array.isArray(r?.history)) throw new ExpressError('INVALID_HISTORY_RESPONSE');
    const messages = [],
      gaps = [];
    for (const event of r.history) {
      const messageId = required(event.sync_id);
      if (event.group_chat_id !== chatId) throw new ExpressError('HISTORY_CHAT_MISMATCH');
      try {
        if (
          ['user_joined_to_chat', 'kicked_by_cts_logout'].includes(event.event_type) &&
          event.payload &&
          typeof event.payload === 'object' &&
          !event.key &&
          !event.sender_key_id
        ) {
          messages.push({
            ...normalize(event, {}),
            contentKind: 'service',
            decryption: 'not_applicable',
          });
        } else {
          const body = decryptEvent(event, this.#session.e2e, await this.#key(event.sender_key_id));
          messages.push({
            ...normalize(event, body),
            contentKind: 'message',
            decryption: 'authenticated',
          });
        }
      } catch (e) {
        if (!(e instanceof ExpressError)) throw e;
        gaps.push({ id: messageId, reason: e.code });
      }
    }
    const nextCursor = r.history.length ? required(r.history.at(-1).sync_id) : null;
    if (nextCursor && nextCursor === cursor) throw new ExpressError('PAGINATION_STALLED');
    return {
      chatId,
      observedAt: new Date().toISOString(),
      messages,
      gaps,
      nextCursor,
      serverHasMore: r.has_more_events ?? null,
      coverage: 'single_page',
      signatureVerification: 'not_implemented',
      decryptAuthentication: 'AEAD_and_box',
      canCheckpoint: gaps.length === 0 && r.history.length > 0,
    };
  }
}
