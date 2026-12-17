import WebSocket from 'ws';
import { configuration } from './config.mjs';
import { tlsOptions } from './http.mjs';
import { ExpressError, required, origin } from './errors.mjs';
const allowed = new Map([
  ['phoenix', new Set(['authenticate', 'heartbeat'])],
  [
    'system',
    new Set([
      'chat_list',
      'get_chat_list_base_changes',
      'get_chat_list_frequent_changes',
      'chat_info',
      'thread_list',
      'thread_info',
      'events_history',
      'events_changes',
      'event_info',
      'get_reactions_info',
      'get_reactions_by_users',
      'get_unread_counters',
      'poll_subscribe',
    ]),
  ],
]);
export class ReadSocket {
  #ws;
  #pending = new Map();
  #ref = 0;
  #heartbeat;
  #ready = false;
  constructor({
    WebSocketImpl = WebSocket,
    timeout = 15000,
    heartbeatMs = 30000,
    caPath,
    allowWrites = false,
  } = {}) {
    this.allowWrites = allowWrites;
    this.Socket = WebSocketImpl;
    this.timeout = timeout;
    this.heartbeatMs = heartbeatMs;
    this.caPath = caPath;
  }
  async connect(session) {
    if (this.#ws) throw new ExpressError('SOCKET_ALREADY_OPEN');
    const url = new URL('/socket/user/websocket', origin(session.server));
    url.protocol = 'wss:';
    url.search = new URLSearchParams({
      vsn: '1.0.0',
      auto_join: 'true',
      key_id: required(session.e2e.keyId),
      version: '6',
      background: 'false',
    }).toString();
    const ws = (this.#ws = new this.Socket(url, {
      ...tlsOptions(this.caPath),
      origin: configuration().webOrigin,
      headers: { 'User-Agent': configuration().userAgent },
      handshakeTimeout: this.timeout,
      maxPayload: 8 * 1024 * 1024,
      followRedirects: false,
    }));
    ws.on('message', (raw) => this.#receive(raw));
    ws.on('close', () => {
      if (this.#ws === ws) this.#abort('SOCKET_CLOSED');
    });
    ws.on('error', () => {
      if (this.#ws === ws) this.#abort('SOCKET_ERROR');
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => done(new ExpressError('CONNECT_TIMEOUT')), this.timeout);
        const opened = () => done();
        const error = () => done(new ExpressError('CONNECT_FAILED'));
        const done = (e) => {
          clearTimeout(timer);
          ws.off('open', opened);
          ws.off('error', error);
          ws.off('close', error);
          e ? reject(e) : resolve();
        };
        ws.once('open', opened);
        ws.once('error', error);
        ws.once('close', error);
      });
      await this.request('phoenix', 'authenticate', { token: required(session.token) });
      this.#ready = true;
      this.#heartbeat = setInterval(() => {
        this.request('phoenix', 'heartbeat', {}).catch(() => this.close());
      }, this.heartbeatMs);
    } catch (e) {
      this.close();
      throw e;
    }
  }
  request(topic, event, payload) {
    const valid =
      (this.allowWrites &&
        topic.startsWith('groupchat:') &&
        ['message_new', 'add_reaction', 'remove_reaction', 'thread_new'].includes(event)) ||
      (this.allowWrites && topic === 'system' && ['event_edit', 'delete_events'].includes(event)) ||
      allowed.get(topic)?.has(event) ||
      (topic.startsWith('groupchat:') &&
        ['events_history', 'get_reactions_info', 'get_reactions_by_users'].includes(event));
    if (!valid) return Promise.reject(new ExpressError('OPERATION_NOT_ALLOWED'));
    if (!this.#ready && !(topic === 'phoenix' && event === 'authenticate'))
      return Promise.reject(new ExpressError('NOT_AUTHENTICATED'));
    if (this.#ws?.readyState !== 1) return Promise.reject(new ExpressError('NOT_CONNECTED'));
    if (this.#pending.size >= 32) return Promise.reject(new ExpressError('TOO_MANY_REQUESTS'));
    const ref = String(++this.#ref);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(ref);
        reject(new ExpressError('REQUEST_TIMEOUT'));
      }, this.timeout);
      this.#pending.set(ref, { resolve, reject, timer });
      try {
        this.#ws.send(JSON.stringify({ topic, event, payload, ref: Number(ref) }), (err) => {
          if (err) {
            const p = this.#pending.get(ref);
            if (p) {
              clearTimeout(p.timer);
              this.#pending.delete(ref);
              p.reject(new ExpressError('SEND_FAILED'));
            }
          }
        });
      } catch {
        clearTimeout(timer);
        this.#pending.delete(ref);
        reject(new ExpressError('SEND_FAILED'));
      }
    });
  }
  #receive(raw) {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      this.close();
      return;
    }
    if (!m || typeof m !== 'object') {
      this.close();
      return;
    }
    if (m.event !== 'phx_reply' || m.ref == null) return;
    const p = this.#pending.get(String(m.ref));
    if (!p) return;
    clearTimeout(p.timer);
    this.#pending.delete(String(m.ref));
    if (m.payload?.status === 'ok') p.resolve(m.payload.response);
    else p.reject(new ExpressError('PROTOCOL_REQUEST_REJECTED'));
  }
  #abort(code) {
    this.#ready = false;
    clearInterval(this.#heartbeat);
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(new ExpressError(code));
    }
    this.#pending.clear();
  }
  close() {
    this.#abort('SOCKET_CLOSED');
    this.#ws?.terminate();
    this.#ws = null;
  }
}
