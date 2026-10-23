import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { hash, publicSource } from './vault.mjs';
import { ExpressError, required } from '../net/errors.mjs';
const APP = 0x4f4e5958,
  VERSION = 2;
const json = (v) => JSON.stringify(v ?? null);
export class Store {
  constructor(path, { vault = null, account = null, readOnly = false } = {}) {
    this.vault = vault;
    this.readOnly = readOnly;
    const exists = path !== ':memory:' && existsSync(path);
    if (!readOnly && path !== ':memory:') {
      path = resolve(path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(path, { readOnly });
    const application = this.db.prepare('PRAGMA application_id').get().application_id;
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    const tables = this.db
      .prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'")
      .get().n;
    if (
      (application !== APP && tables > 0) ||
      version > VERSION ||
      (readOnly && application !== APP)
    ) {
      this.db.close();
      throw new ExpressError('WRONG_DATABASE_FORMAT');
    }
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    if (!readOnly) {
      if (!vault) {
        this.db.close();
        throw new ExpressError('ARCHIVE_KEY_REQUIRED');
      }
      if (path !== ':memory:') chmodSync(path, 0o600);
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS entities(kind TEXT,id TEXT,json TEXT NOT NULL,observed_at TEXT NOT NULL,PRIMARY KEY(kind,id));
    CREATE TABLE IF NOT EXISTS sources(kind TEXT,id TEXT,hash TEXT,sealed BLOB NOT NULL,observed_at TEXT NOT NULL,PRIMARY KEY(kind,id,hash));
    CREATE TABLE IF NOT EXISTS source_heads(kind TEXT,id TEXT,hash TEXT,observed_at TEXT,PRIMARY KEY(kind,id));
    CREATE TABLE IF NOT EXISTS messages(chat_id TEXT,id TEXT,at INTEGER,author_id TEXT,text TEXT,kind TEXT,deleted INTEGER NOT NULL DEFAULT 0,reply_id TEXT,parent_id TEXT,json TEXT,content_hash TEXT,observed_at TEXT,PRIMARY KEY(chat_id,id));
    CREATE INDEX IF NOT EXISTS message_time ON messages(chat_id,at,id);
    CREATE INDEX IF NOT EXISTS message_global_time ON messages(at DESC,id);
    CREATE INDEX IF NOT EXISTS message_author ON messages(author_id,at);
    CREATE TABLE IF NOT EXISTS revisions(chat_id TEXT,id TEXT,hash TEXT,json TEXT,observed_at TEXT,PRIMARY KEY(chat_id,id,hash));
    CREATE TABLE IF NOT EXISTS gaps(chat_id TEXT,id TEXT,reason TEXT,attempts INTEGER NOT NULL DEFAULT 1,last_attempt TEXT,resolved_at TEXT,PRIMARY KEY(chat_id,id));
    CREATE TABLE IF NOT EXISTS sync_state(scope TEXT,stream TEXT,cursor TEXT,status TEXT,pages INTEGER NOT NULL DEFAULT 0,records INTEGER NOT NULL DEFAULT 0,started_at TEXT,checked_at TEXT,error TEXT,PRIMARY KEY(scope,stream));
    CREATE TABLE IF NOT EXISTS page_log(scope TEXT,stream TEXT,cursor TEXT,next_cursor TEXT,count INTEGER,observed_at TEXT);
    CREATE TABLE IF NOT EXISTS dirty(chat_id TEXT,id TEXT,PRIMARY KEY(chat_id,id));
    CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(chat_id UNINDEXED,id UNINDEXED,author,text);
    CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY,kind TEXT,name TEXT,mime TEXT,size INTEGER,status TEXT NOT NULL,reason TEXT,hash TEXT,path TEXT,observed_at TEXT,json TEXT);
    CREATE TABLE IF NOT EXISTS asset_links(asset_id TEXT,owner_kind TEXT,owner_id TEXT,role TEXT,PRIMARY KEY(asset_id,owner_kind,owner_id,role));
    CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY,json TEXT,revision INTEGER,status TEXT,hash TEXT,updated_at TEXT);
    PRAGMA application_id=${APP}; PRAGMA user_version=${VERSION};`);
      try {
        this.tx(() => {
          this.bind('vault', vault.fingerprint);
          if (account) this.bind('account', account);
          if (!exists) this.setMeta('created_at', new Date().toISOString());
        });
      } catch (e) {
        this.db.close();
        throw e;
      }
    } else if (account && this.getMeta('account') !== account) {
      this.db.close();
      throw new ExpressError('ACCOUNT_MISMATCH');
    }
    this.hasHeads = !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_heads'")
      .get();
  }
  close() {
    this.db.close();
  }
  getMeta(k) {
    return this.db.prepare('SELECT value FROM metadata WHERE key=?').get(k)?.value ?? null;
  }
  setMeta(k, v) {
    this.db
      .prepare(
        'INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(k, v);
  }
  bind(k, v) {
    const old = this.getMeta(k);
    if (old && old !== v)
      throw new ExpressError(k === 'account' ? 'ACCOUNT_MISMATCH' : 'ARCHIVE_KEY_MISMATCH');
    this.setMeta(k, v);
  }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const v = fn();
      this.db.exec('COMMIT');
      return v;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  source(kind, id, value, at) {
    required(kind);
    required(id);
    const digest = hash(value);
    if (
      !this.db
        .prepare('SELECT 1 FROM sources WHERE kind=? AND id=? AND hash=?')
        .get(kind, id, digest)
    )
      this.db
        .prepare('INSERT INTO sources VALUES(?,?,?,?,?)')
        .run(
          kind,
          id,
          digest,
          this.vault.seal(value, json([this.getMeta('account'), kind, id, digest])),
          at,
        );
    this.db
      .prepare(
        'INSERT INTO source_heads VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET hash=excluded.hash,observed_at=excluded.observed_at WHERE excluded.observed_at>=source_heads.observed_at',
      )
      .run(kind, id, digest, at);
    return digest;
  }
  original(kind, id) {
    const r =
      (this.hasHeads
        ? this.db
            .prepare(
              'SELECT s.* FROM sources s JOIN source_heads h USING(kind,id,hash) WHERE s.kind=? AND s.id=?',
            )
            .get(kind, id)
        : null) ??
      this.db
        .prepare(
          'SELECT * FROM sources WHERE kind=? AND id=? ORDER BY observed_at DESC,rowid DESC LIMIT 1',
        )
        .get(kind, id);
    return r ? this.vault.open(r.sealed, json([this.getMeta('account'), kind, id, r.hash])) : null;
  }
  entity(kind, id, raw, at = new Date().toISOString()) {
    this.source(kind, id, raw, at);
    const safe = publicSource(raw);
    this.db
      .prepare(
        'INSERT INTO entities VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET json=excluded.json,observed_at=excluded.observed_at WHERE excluded.observed_at>=entities.observed_at',
      )
      .run(kind, id, json(safe), at);
    if (kind === 'profile')
      this.db
        .prepare('INSERT OR IGNORE INTO dirty SELECT chat_id,id FROM messages WHERE author_id=?')
        .run(id);
  }
  entities(kind, limit = 100, offset = 0) {
    return this.db
      .prepare('SELECT id,json,observed_at FROM entities WHERE kind=? ORDER BY id LIMIT ? OFFSET ?')
      .all(kind, limit, offset)
      .map((r) => ({ id: r.id, data: JSON.parse(r.json), observedAt: r.observed_at }));
  }
  getEntity(kind, id) {
    const r = this.db
      .prepare('SELECT json,observed_at FROM entities WHERE kind=? AND id=?')
      .get(kind, id);
    return r ? { data: JSON.parse(r.json), observedAt: r.observed_at } : null;
  }
  state(scope, stream) {
    return (
      this.db.prepare('SELECT * FROM sync_state WHERE scope=? AND stream=?').get(scope, stream) ??
      null
    );
  }
  start(scope, stream, { reset = false } = {}) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sync_state(scope,stream,cursor,status,started_at) VALUES(?,?,NULL,'running',?) ON CONFLICT(scope,stream) DO UPDATE SET status='running',error=NULL`,
      )
      .run(scope, stream, now);
    if (reset)
      this.db
        .prepare(
          'UPDATE sync_state SET cursor=NULL,pages=0,records=0,started_at=?,checked_at=NULL WHERE scope=? AND stream=?',
        )
        .run(now, scope, stream);
  }
  finish(scope, stream, status, error = null) {
    this.db
      .prepare('UPDATE sync_state SET status=?,error=?,checked_at=? WHERE scope=? AND stream=?')
      .run(status, error, new Date().toISOString(), scope, stream);
  }
  putRecord(chatId, record, at) {
    const id = required(record.event.sync_id),
      sourceId = json([chatId, id]);
    this.source('event', sourceId, record, at);
    if (record.error) {
      this.db
        .prepare(
          'INSERT INTO gaps(chat_id,id,reason,last_attempt) VALUES(?,?,?,?) ON CONFLICT(chat_id,id) DO UPDATE SET reason=excluded.reason,attempts=gaps.attempts+1,last_attempt=excluded.last_attempt,resolved_at=NULL',
        )
        .run(chatId, id, record.error, at);
      return;
    }
    const m = record.message;
    if (!m || !Number.isSafeInteger(m.at)) throw new ExpressError('INVALID_MESSAGE');
    const prior = this.db
      .prepare('SELECT deleted,json FROM messages WHERE chat_id=? AND id=?')
      .get(chatId, id);
    // A delayed historical page cannot resurrect a confirmed server deletion.
    if (prior?.deleted && !m.deleted) return;
    const oldEdit = prior ? Date.parse(JSON.parse(prior.json).event?.edited_at) : NaN;
    const newEdit = Date.parse(record.event.edited_at);
    if (!m.deleted && Number.isFinite(oldEdit) && (!Number.isFinite(newEdit) || newEdit < oldEdit))
      return;
    const safe = publicSource({
      event: record.event,
      body: record.body,
      message: m,
      verification: record.verification,
    });
    // Revision identity includes actual content/edit/delete, not read counters or reception timestamps.
    const content = hash({
      body: safe.body,
      text: m.text,
      editedAt: record.event.edited_at,
      deletedAt: record.event.deleted_at,
      event: record.event.event_type,
    });
    this.db
      .prepare('INSERT OR IGNORE INTO revisions VALUES(?,?,?,?,?)')
      .run(chatId, id, content, json(safe), at);
    this.db
      .prepare(
        `INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chat_id,id) DO UPDATE SET at=excluded.at,author_id=excluded.author_id,text=excluded.text,kind=excluded.kind,deleted=excluded.deleted,reply_id=excluded.reply_id,parent_id=COALESCE(excluded.parent_id,messages.parent_id),json=excluded.json,content_hash=excluded.content_hash,observed_at=excluded.observed_at WHERE excluded.observed_at>=messages.observed_at`,
      )
      .run(
        chatId,
        id,
        m.at,
        m.authorId ?? null,
        m.deleted ? null : (m.text ?? null),
        m.contentKind ?? 'message',
        m.deleted ? 1 : 0,
        m.replyId ?? null,
        m.parentChatId ?? null,
        json(safe),
        content,
        at,
      );
    this.db.prepare('INSERT OR IGNORE INTO dirty VALUES(?,?)').run(chatId, id);
    this.db.prepare('UPDATE gaps SET resolved_at=? WHERE chat_id=? AND id=?').run(at, chatId, id);
  }
  commitPage(
    chatId,
    stream,
    {
      expectedCursor = null,
      nextCursor = null,
      records,
      observedAt = new Date().toISOString(),
      raw = null,
      onRecord = null,
    },
  ) {
    return this.tx(() => {
      const state = this.state(chatId, stream);
      if (!state || state.cursor !== expectedCursor) throw new ExpressError('STALE_CURSOR');
      if (records.length && (!nextCursor || nextCursor === expectedCursor))
        throw new ExpressError('PAGINATION_STALLED');
      if (
        nextCursor &&
        this.db
          .prepare(
            'SELECT 1 FROM page_log WHERE scope=? AND stream=? AND next_cursor=? AND observed_at>=?',
          )
          .get(chatId, stream, nextCursor, state.started_at)
      )
        throw new ExpressError('PAGINATION_CYCLE');
      for (const r of records) {
        this.putRecord(chatId, r, observedAt);
        onRecord?.(r);
      }
      if (raw) this.source('page', json([chatId, stream, expectedCursor]), raw, observedAt);
      this.db
        .prepare('INSERT INTO page_log VALUES(?,?,?,?,?,?)')
        .run(chatId, stream, expectedCursor, nextCursor, records.length, observedAt);
      this.db
        .prepare(
          'UPDATE sync_state SET cursor=COALESCE(?,cursor),pages=pages+1,records=records+?,checked_at=? WHERE scope=? AND stream=?',
        )
        .run(nextCursor, records.length, observedAt, chatId, stream);
    });
  }
  asset(descriptor, ownerKind, ownerId, role = 'attachment') {
    const id = hash(descriptor),
      at = new Date().toISOString();
    this.source('asset', id, descriptor, at);
    this.db
      .prepare(
        `INSERT INTO assets(id,kind,name,mime,size,status,observed_at,json) VALUES(?,?,?,?,?,'pending',?,?) ON CONFLICT(id) DO UPDATE SET observed_at=excluded.observed_at`,
      )
      .run(
        id,
        descriptor.kind ?? role,
        descriptor.name ?? null,
        descriptor.mime ?? null,
        descriptor.size ?? null,
        at,
        json(publicSource(descriptor)),
      );
    this.db
      .prepare('INSERT OR IGNORE INTO asset_links VALUES(?,?,?,?)')
      .run(id, ownerKind, ownerId, role);
    return id;
  }
  reindex(limit = 10000) {
    return this.tx(() => {
      const rows = this.db.prepare('SELECT * FROM dirty LIMIT ?').all(limit);
      for (const d of rows) {
        const m = this.db
          .prepare('SELECT rowid,* FROM messages WHERE chat_id=? AND id=?')
          .get(d.chat_id, d.id);
        if (m) {
          this.db.prepare('DELETE FROM search WHERE rowid=?').run(m.rowid);
          if (!m.deleted) {
            const p = this.getEntity('profile', m.author_id ?? '')?.data;
            this.db
              .prepare('INSERT INTO search(rowid,chat_id,id,author,text) VALUES(?,?,?,?,?)')
              .run(m.rowid, m.chat_id, m.id, p?.name ?? m.author_id, m.text);
          }
        }
        this.db.prepare('DELETE FROM dirty WHERE chat_id=? AND id=?').run(d.chat_id, d.id);
      }
      return {
        indexed: rows.length,
        pending: this.db.prepare('SELECT count(*) n FROM dirty').get().n,
      };
    });
  }
  query({
    chat = null,
    chatIds = null,
    excludedChatIds = [],
    author = null,
    mentioned = null,
    kind = null,
    since = 0,
    until = Number.MAX_SAFE_INTEGER,
    limit = 50,
    query = null,
    offset = 0,
    count = false,
    lookahead = false,
  } = {}) {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 500 ||
      !Number.isInteger(offset) ||
      offset < 0
    )
      throw new ExpressError('INVALID_LIMIT');
    const where =
      "m.deleted=0 AND (? IS NULL OR m.chat_id IN (SELECT value FROM json_each(?))) AND m.chat_id NOT IN (SELECT value FROM json_each(?)) AND (? IS NULL OR m.chat_id=?) AND (? IS NULL OR m.author_id=?) AND (? IS NULL OR m.kind=?) AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(m.json,'$.message.mentions') mention WHERE json_extract(mention.value,'$.userId')=?)) AND m.at>=? AND m.at<=?";
    const selected = chatIds === null ? null : JSON.stringify(chatIds);
    const args = [
      selected,
      selected,
      JSON.stringify(excludedChatIds),
      chat,
      chat,
      author,
      author,
      kind,
      kind,
      mentioned,
      mentioned,
      since,
      until,
    ];
    const from = query
      ? `search JOIN messages m ON m.rowid=search.rowid WHERE search MATCH ? AND ${where}`
      : `messages m WHERE ${where}`;
    const parameters = query ? ['"' + query.replaceAll('"', '""') + '"', ...args] : args;
    if (count) return this.db.prepare(`SELECT count(*) n FROM ${from}`).get(...parameters).n;
    const rows = this.db
      .prepare(`SELECT m.* FROM ${from} ORDER BY m.at DESC,m.id,m.chat_id LIMIT ? OFFSET ?`)
      .all(...parameters, limit + (lookahead ? 1 : 0), offset);
    return rows.map(({ json: raw, ...r }) => ({ ...r, data: JSON.parse(raw) }));
  }
  status() {
    return {
      schemaVersion: this.db.prepare('PRAGMA user_version').get().user_version,
      threadCoverage: this.db
        .prepare(
          "SELECT count(*) catalogued,COALESCE(sum(CASE WHEN EXISTS(SELECT 1 FROM sync_state s WHERE s.scope=e.id AND s.stream IN ('backfill','refresh')) THEN 1 ELSE 0 END),0) withHistory FROM entities e WHERE kind='thread'",
        )
        .get(),
      accountBound: !!this.getMeta('account'),
      catalogueCheckedAt: this.getMeta('catalogue_checked_at'),
      changesCheckedThrough: this.getMeta('changes_since'),
      counts: Object.fromEntries(
        ['messages', 'revisions', 'entities', 'sources', 'assets', 'dirty'].map((t) => [
          t,
          this.db.prepare(`SELECT count(*) n FROM ${t}`).get().n,
        ]),
      ),
      unresolvedGaps: this.db.prepare('SELECT count(*) n FROM gaps WHERE resolved_at IS NULL').get()
        .n,
      pendingChanges: this.db
        .prepare(
          "SELECT count(*) n FROM entities WHERE kind='pending_change' AND COALESCE(json_extract(json,'$.status'),'pending')!='resolved'",
        )
        .get().n,
      reactionUserIncomplete: this.db
        .prepare(
          "SELECT count(*) n FROM entities WHERE kind='reaction_users' AND json_extract(json,'$.status') NOT IN ('exhausted','not_present')",
        )
        .get().n,
      auxiliaryErrors: this.db
        .prepare(
          "SELECT count(*) n FROM entities WHERE kind='sync_error' AND COALESCE(json_extract(json,'$.status'),'error')!='resolved'",
        )
        .get().n,
      assets: this.db.prepare('SELECT status,count(*) count FROM assets GROUP BY status').all(),
      sync: this.db.prepare('SELECT * FROM sync_state ORDER BY scope,stream').all(),
      coverage: 'per_stream_only',
    };
  }
  backup(path) {
    this.db.prepare('VACUUM INTO ?').run(resolve(path));
    chmodSync(resolve(path), 0o600);
    return { backup: resolve(path), archiveKeyRequired: true };
  }
}
