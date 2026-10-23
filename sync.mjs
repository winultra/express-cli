import { messageDiagnostics } from './message-diagnostics.mjs';
import { refreshHistory } from './refresh.mjs';
import { ExpressError, required } from './net/errors.mjs';
import { entityAssets, recordAssets } from './storage/discovery.mjs';
const now = () => new Date().toISOString();
export class Synchronizer {
  constructor(store, reader, { progress = () => {}, signal = null } = {}) {
    this.store = store;
    this.reader = reader;
    this.progress = progress;
    this.signal = signal;
  }
  check() {
    if (this.signal?.aborted) throw new ExpressError('CANCELLED');
  }
  async request(fn) {
    for (let attempt = 0; ; attempt++) {
      this.check();
      if (this.reconnecting) await this.reconnecting;
      const epoch = this.connectionEpoch ?? 0;
      try {
        return await fn();
      } catch (e) {
        if (
          attempt >= 2 ||
          ![
            'SOCKET_CLOSED',
            'SOCKET_ERROR',
            'NOT_CONNECTED',
            'NOT_AUTHENTICATED',
            'CONNECT_FAILED',
            'CONNECT_TIMEOUT',
            'REQUEST_TIMEOUT',
            'HTTP_TIMEOUT',
            'HTTP_CONNECTION_FAILED',
            'HTTP_502',
            'HTTP_503',
            'HTTP_504',
          ].includes(e.code)
        )
          throw e;
        if (epoch === (this.connectionEpoch ?? 0)) {
          this.connectionEpoch = epoch + 1;
          this.reconnecting = (async () => {
            this.reader.close();
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
            this.check();
            await this.reader.connect();
          })().finally(() => {
            this.reconnecting = null;
          });
        }
        if (this.reconnecting) await this.reconnecting;
      }
    }
  }
  async catalogue({ incremental = false } = {}) {
    let since = null;
    if (incremental) {
      since = this.store.getMeta('catalogue_generated_at');
      if (!since) {
        const prior = this.store.original('catalogue', 'all');
        if (prior?.chat_list?.length && Number.isFinite(Date.parse(prior.generated_at)))
          since = prior.generated_at;
      }
    }
    const raw = await this.request(() => this.reader.catalogue({ since }));
    const at = now();
    if (!Array.isArray(raw.chat_list)) throw new ExpressError('INVALID_CHAT_LIST');
    if (
      since &&
      (!Number.isFinite(Date.parse(raw.generated_at)) ||
        Date.parse(raw.generated_at) < Date.parse(since))
    )
      throw new ExpressError('INVALID_CATALOGUE_WATERMARK');
    this.store.tx(() => {
      this.store.source(since ? 'catalogue_delta' : 'catalogue', since ?? 'all', raw, at);
      for (const patch of raw.chat_list) {
        const id = required(patch.group_chat_id);
        const chat = since
          ? {
              ...(this.store.original('chat', id) ?? this.store.getEntity('chat', id)?.data ?? {}),
              ...patch,
            }
          : patch;
        this.store.entity('chat', id, chat, at);
        entityAssets(this.store, 'chat', id, chat);
      }
      this.store.setMeta('catalogue_checked_at', at);
      if (Number.isFinite(Date.parse(raw.generated_at)))
        this.store.setMeta('catalogue_generated_at', raw.generated_at);
    });
    const chats = since ? this.store.entities('chat', 100000).map((e) => e.data) : raw.chat_list;
    this.catalogueInfo = {
      mode: since ? 'delta' : 'full',
      returned: raw.chat_list.length,
      total: chats.length,
    };
    return chats;
  }
  async profileBatch(ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    let count = 0;
    for (let offset = 0; offset < unique.length; offset += 100) {
      const raw = await this.request(() =>
        this.reader.profiles(unique.slice(offset, offset + 100)),
      );
      const at = now();
      if (!Array.isArray(raw.result)) throw new ExpressError('INVALID_PROFILE_RESPONSE');
      this.store.tx(() => {
        this.store.source(
          'profile_response',
          JSON.stringify(unique.slice(offset, offset + 100)),
          raw,
          at,
        );
        for (const server of raw.result) {
          for (const p of server.cts_profiles ?? []) {
            const id = required(p.user_huid ?? p.huid);
            this.store.entity('profile', id, p, at);
            entityAssets(this.store, 'profile', id, p);
            count++;
          }
        }
      });
    }
    return count;
  }
  async metadata(chatIds = null) {
    const catalog = await this.catalogue(),
      results = [],
      seenProfiles = new Set();
    for (const c of catalog.filter((c) => !chatIds || chatIds.includes(c.group_chat_id))) {
      const id = c.group_chat_id;
      this.check();
      this.store.start(id, 'metadata', { reset: true });
      try {
        const raw = await this.request(() => this.reader.info(id));
        this.store.tx(() => {
          this.store.entity('chat_info', id, raw);
          entityAssets(this.store, 'chat', id, raw.chat_info);
        });
        const ids = [
          ...new Set([
            ...(c.member_huids ?? []),
            ...(c.admin_huids ?? []),
            ...(raw.chat_info?.member_huids ?? []),
            ...(raw.chat_info?.admin_huids ?? []),
            c.creator,
          ]),
        ].filter((x) => typeof x === 'string' && !seenProfiles.has(x));
        const profiles = await this.profileBatch(ids);
        ids.forEach((id) => seenProfiles.add(id));
        if (c.message_pinned_sync_id) {
          const response = await this.request(() =>
            this.reader.eventsInfo(id, [c.message_pinned_sync_id]),
          );
          this.store.tx(() => this.store.entity('pinned_info', id, response));
          for (const event of response.info ?? []) {
            if (event.group_chat_id !== id) throw new ExpressError('HISTORY_CHAT_MISMATCH');
            const record = await this.reader.decodeRecord(event);
            this.store.tx(() => {
              this.store.putRecord(id, record, now());
              recordAssets(this.store, id, record);
            });
          }
        }
        results.push({ chatId: id, profiles, status: 'checked' });
        this.store.finish(id, 'metadata', 'checked');
      } catch (e) {
        this.store.finish(id, 'metadata', 'error', e.code ?? 'FAILED');
        results.push({ chatId: id, status: 'error', code: e.code ?? 'FAILED' });
      }
      this.progress(results.at(-1));
    }
    let indexed;
    do {
      indexed = this.store.reindex();
    } while (indexed.pending);
    return { results, checkedAt: now() };
  }
  async reactions(chatId, ids, { users: includeUsers = true } = {}) {
    if (!ids.length) return;
    const result = await this.request(() => this.reader.reactions(chatId, ids));
    const at = now();
    if (
      !Array.isArray(result?.reactions_info) ||
      result.reactions_info.some(
        (info) =>
          !info ||
          !ids.includes(info.event_sync_id) ||
          (info.reaction_counters != null &&
            (typeof info.reaction_counters !== 'string' ||
              info.reaction_counters
                .split(';')
                .filter(Boolean)
                .some((entry) => !/^.+:[0-9]+$/.test(entry)))) ||
          (info.user_reactions?.emoji != null && !Array.isArray(info.user_reactions.emoji)),
      )
    )
      throw new ExpressError('INVALID_REACTIONS_RESPONSE');
    this.store.tx(() => {
      this.store.entity('reactions_page', JSON.stringify([chatId, ids]), result, at);
      for (const id of ids) {
        const info = result.reactions_info.find((r) => r.event_sync_id === id) ?? {
          event_sync_id: id,
          reaction_counters: null,
          user_reactions: null,
        };
        this.store.entity('reactions', JSON.stringify([chatId, id]), info, at);
      }
      for (const id of ids) {
        const info = result.reactions_info.find((r) => r.event_sync_id === id),
          active = new Set(
            (info?.reaction_counters ?? '')
              .split(';')
              .filter(Boolean)
              .map((x) => x.slice(0, x.lastIndexOf(':'))),
          );
        for (const row of this.store.db
          .prepare(
            "SELECT id,json FROM entities WHERE kind='reaction_users' AND json_extract(id,'$[0]')=? AND json_extract(id,'$[1]')=?",
          )
          .all(chatId, id)) {
          const reaction = JSON.parse(row.id)[2];
          if (!active.has(reaction))
            this.store.entity(
              'reaction_users',
              row.id,
              { reaction, users: [], status: 'not_present' },
              at,
            );
        }
      }
    });
    if (!includeUsers) return result;
    for (const info of result.reactions_info) {
      for (const entry of (info.reaction_counters ?? '').split(';').filter(Boolean)) {
        const split = entry.lastIndexOf(':'),
          reaction = entry.slice(0, split);
        if (split < 1) continue;
        const users = [],
          rawPages = [];
        let offset = 0,
          status = 'bounded';
        try {
          for (let page = 0; page < 100; page++) {
            const raw = await this.request(() =>
              this.reader.reactionUsers(chatId, info.event_sync_id, reaction, { offset }),
            );
            rawPages.push(raw);
            if (!Array.isArray(raw.user_huids) || typeof raw.has_more_entries !== 'boolean')
              throw new ExpressError('INVALID_REACTION_USERS');
            const added = raw.user_huids.filter((id) => !users.includes(id));
            users.push(...added);
            offset += raw.user_huids.length;
            if (!raw.has_more_entries) {
              status = 'exhausted';
              break;
            }
            if (!added.length) throw new ExpressError('REACTION_USERS_STALLED');
          }
        } catch (e) {
          status = e.code ?? 'FAILED';
        }
        this.store.tx(() =>
          this.store.entity(
            'reaction_users',
            JSON.stringify([chatId, info.event_sync_id, reaction]),
            { reaction, users, rawPages, status },
            at,
          ),
        );
      }
    }
    return result;
  }
  async threads(chatId, { maxPages = 100 } = {}) {
    const stream = 'threads';
    this.store.start(chatId, stream, { reset: true });
    let offset = 0;
    const ids = new Set();
    try {
      for (let p = 0; p < maxPages; p++) {
        const raw = await this.request(() => this.reader.threadPage(chatId, { offset }));
        if (!Array.isArray(raw?.thread_list)) throw new ExpressError('INVALID_THREAD_LIST');
        const at = now();
        let added = 0;
        this.store.tx(() => {
          this.store.source('thread_list', JSON.stringify([chatId, offset]), raw, at);
          for (const thread of raw.thread_list) {
            const id = required(thread.thread_id ?? thread.sync_id ?? thread.group_chat_id);
            if (!ids.has(id)) {
              ids.add(id);
              added++;
            }
            this.store.entity(
              'thread',
              id,
              {
                ...thread,
                group_chat_id: id,
                parent_chat_id: chatId,
                source_group_chat_id: thread.group_chat_id,
              },
              at,
            );
            entityAssets(this.store, 'thread', id, thread);
          }
        });
        if (!raw.thread_list.length) {
          this.store.finish(chatId, stream, 'exhausted');
          return [...ids];
        }
        if (!added) throw new ExpressError('THREAD_PAGINATION_STALLED');
        offset += raw.thread_list.length;
        this.store.db
          .prepare(
            'UPDATE sync_state SET cursor=?,pages=pages+1,records=?,checked_at=? WHERE scope=? AND stream=?',
          )
          .run(String(offset), ids.size, at, chatId, stream);
      }
      this.store.finish(chatId, stream, 'bounded');
      return [...ids];
    } catch (e) {
      this.store.finish(chatId, stream, 'error', e.code ?? 'FAILED');
      throw e;
    }
  }
  async history(
    chatId,
    {
      maxPages = 10,
      pageSize = 50,
      thread = false,
      parentId = null,
      mode = 'backfill',
      stream = mode,
      stopAt = null,
      resumeErrors = true,
      reactions = true,
      profiles = true,
    } = {},
  ) {
    const old = this.store.state(chatId, stream);
    if (mode === 'backfill' && old?.status === 'exhausted')
      return { chatId, pages: 0, status: 'already_exhausted' };
    const resumed =
      mode === 'refresh' &&
      !!old?.cursor &&
      (['bounded', 'running'].includes(old.status) || (resumeErrors && old.status === 'error'));
    this.store.start(chatId, stream, { reset: mode === 'refresh' && !resumed });
    let cursor = this.store.state(chatId, stream).cursor;
    let pages = 0,
      records = 0;
    const seen = new Set();
    try {
      for (; pages < maxPages; pages++) {
        const page = await this.request(() =>
          this.reader.history(chatId, { cursor, limit: pageSize, thread }),
        );
        const known = stopAt
          ? page.records.some((r) => r.event.sync_id === stopAt)
          : page.records.length &&
            page.records.every((r) =>
              this.store.db
                .prepare('SELECT 1 FROM messages WHERE chat_id=? AND id=?')
                .get(chatId, r.event.sync_id),
            );
        const newUnreadable = page.records.filter(
          (r) =>
            r.error &&
            !this.store.db
              .prepare('SELECT 1 FROM gaps WHERE chat_id=? AND id=? AND resolved_at IS NULL')
              .get(chatId, r.event.sync_id),
        ).length;
        for (const r of page.records) if (r.message) r.message.parentChatId = parentId;
        this.store.commitPage(chatId, stream, {
          expectedCursor: cursor,
          ...page,
          onRecord: (r) => {
            recordAssets(this.store, chatId, r);
            if (mode === 'refresh' && cursor === null && r === page.records[0])
              this.store.setMeta(stream + '_anchor:' + chatId, r.event.sync_id);
          },
        });
        records += page.records.length;
        if (reactions && page.records.length) {
          try {
            await this.reactions(
              chatId,
              page.records
                .filter((r) => r.event.event_type === 'message_new')
                .map((r) => r.event.sync_id),
            );
          } catch (e) {
            this.store.tx(() =>
              this.store.entity(
                'sync_error',
                JSON.stringify([chatId, 'reactions', cursor, stream]),
                {
                  code: e.code ?? 'FAILED',
                  checkedAt: now(),
                },
              ),
            );
          }
        }
        if (profiles) {
          const ids = page.records
            .map((r) => r.event.sender)
            .filter((id) => id && !this.store.getEntity('profile', id));
          try {
            await this.profileBatch(ids);
          } catch (e) {
            this.store.tx(() =>
              this.store.entity(
                'sync_error',
                JSON.stringify([chatId, 'profiles', cursor, stream]),
                {
                  code: e.code ?? 'FAILED',
                  checkedAt: now(),
                },
              ),
            );
          }
        }
        this.progress({
          chatId,
          stream,
          page: pages + 1,
          records: page.records.length,
          newUnreadable,
        });
        if (!page.records.length) {
          this.store.finish(chatId, stream, 'exhausted');
          return { chatId, pages: pages + 1, records, status: 'exhausted', resumed };
        }
        if (mode === 'refresh' && known && (stopAt || pages >= 1 || resumed)) {
          this.store.finish(chatId, stream, 'overlap_reached');
          return { chatId, pages: pages + 1, records, status: 'overlap_reached', resumed };
        }
        if (seen.has(page.nextCursor)) throw new ExpressError('PAGINATION_CYCLE');
        seen.add(page.nextCursor);
        cursor = page.nextCursor;
      }
      this.store.finish(chatId, stream, 'bounded');
      return { chatId, pages, records, status: 'bounded', resumed };
    } catch (e) {
      this.store.finish(chatId, stream, 'error', e.code ?? 'FAILED');
      throw e;
    }
  }
  async refresh(chatId, options = {}) {
    const result = await refreshHistory(this, chatId, options);
    if (['exhausted', 'overlap_reached'].includes(result.status))
      this.store.tx(() => this.store.setMeta('history_checked_at:' + chatId, now()));
    return result;
  }
  async retryGaps({ limit = 100, knownUnreadable = [] } = {}) {
    const pending = this.store.db
      .prepare('SELECT * FROM gaps WHERE resolved_at IS NULL ORDER BY last_attempt')
      .all();
    const excluded = (g) =>
      knownUnreadable.some(
        (k) =>
          k.status === 'known_unreadable' &&
          k.verification === 'web_client_confirmed' &&
          k.chatId === g.chat_id &&
          k.messageId === g.id &&
          k.reason === g.reason,
      );
    const skippedKnownUnreadable = pending.filter(excluded).length,
      gaps = pending.filter((g) => !excluded(g)).slice(0, limit);
    let resolved = 0;
    for (const gap of gaps) {
      this.check();
      const prior = this.store.original('event', JSON.stringify([gap.chat_id, gap.id]));
      if (!prior) continue;
      let event = prior.event;
      try {
        const fresh = await this.request(() => this.reader.eventsInfo(gap.chat_id, [gap.id]));
        if (fresh.info?.[0]) event = fresh.info[0];
      } catch {}
      const record = await this.request(() => this.reader.decodeRecord(event));
      this.store.tx(() => {
        this.store.putRecord(gap.chat_id, record, now());
        recordAssets(this.store, gap.chat_id, record);
      });
      if (!record.error) resolved++;
    }
    return { attempted: gaps.length, resolved, skippedKnownUnreadable };
  }
  async retryAuxiliary({ limit = 100 } = {}) {
    const rows = this.store.db
      .prepare(
        "SELECT id,json FROM entities WHERE kind='sync_error' AND COALESCE(json_extract(json,'$.status'),'error')!='resolved' ORDER BY observed_at LIMIT ?",
      )
      .all(limit);
    let resolved = 0;
    for (const row of rows) {
      this.check();
      const [chatId, type, cursor, stream] = JSON.parse(row.id);
      try {
        const page =
          (stream ? this.store.original('page', JSON.stringify([chatId, stream, cursor])) : null) ??
          this.store.original('page', JSON.stringify([chatId, 'backfill', cursor])) ??
          this.store.original('page', JSON.stringify([chatId, 'refresh', cursor]));
        if (!Array.isArray(page?.history)) throw new ExpressError('RETRY_PAGE_UNAVAILABLE');
        if (type === 'reactions')
          await this.reactions(
            chatId,
            page.history.filter((e) => e.event_type === 'message_new').map((e) => e.sync_id),
          );
        else if (type === 'profiles') await this.profileBatch(page.history.map((e) => e.sender));
        else throw new ExpressError('UNKNOWN_AUXILIARY_REQUEST');
        this.store.tx(() =>
          this.store.entity('sync_error', row.id, {
            ...JSON.parse(row.json),
            status: 'resolved',
            checkedAt: now(),
          }),
        );
        resolved++;
      } catch (e) {
        if (e.code === 'CANCELLED') throw e;
        this.store.tx(() =>
          this.store.entity('sync_error', row.id, {
            ...JSON.parse(row.json),
            status: 'error',
            code: e.code ?? 'FAILED',
            checkedAt: now(),
          }),
        );
      }
    }
    const users = this.store.db
      .prepare(
        "SELECT id FROM entities WHERE kind='reaction_users' AND json_extract(json,'$.status') NOT IN ('exhausted','not_present') LIMIT ?",
      )
      .all(limit);
    for (const row of users) {
      this.check();
      const [chatId, id] = JSON.parse(row.id);
      try {
        await this.reactions(chatId, [id]);
      } catch (e) {
        if (e.code === 'CANCELLED') throw e;
      }
    }
    let indexed;
    do {
      indexed = this.store.reindex();
    } while (indexed.pending);
    return { attempted: rows.length, resolved, reactionUserRetries: users.length };
  }
  async run({
    chatIds = null,
    maxPages = 10,
    pageSize = 50,
    threads = false,
    maxThreadPages = 10,
    maxThreads = 100,
    mode = 'backfill',
  } = {}) {
    const messageReport = messageDiagnostics(this.store);
    const catalog = await this.catalogue();
    const chats = chatIds
      ? chatIds.map(
          (id) =>
            catalog.find((c) => c.group_chat_id === id) ??
            this.store.getEntity('thread', id)?.data ?? { group_chat_id: id },
        )
      : catalog.filter((c) => !c.left && c.chat_type !== 'voex_call');
    const results = [];
    for (const c of chats) {
      this.check();
      const id = required(c.thread_id ?? c.sync_id ?? c.group_chat_id);
      try {
        results.push(
          await (mode === 'refresh'
            ? this.refresh(id, {
                maxPages,
                pageSize,
                thread: !!c.parent_chat_id,
                parentId: c.parent_chat_id ?? null,
              })
            : this.history(id, {
                maxPages,
                pageSize,
                mode,
                thread: !!c.parent_chat_id,
                parentId: c.parent_chat_id ?? null,
              })),
        );
        if (threads && c.threads_enabled) {
          const ids = await this.threads(id, { maxPages: maxThreadPages });
          for (const tid of ids.slice(0, maxThreads)) {
            try {
              results.push(
                await (mode === 'refresh'
                  ? this.refresh(tid, { maxPages, pageSize, thread: true, parentId: id })
                  : this.history(tid, { maxPages, pageSize, mode, thread: true, parentId: id })),
              );
            } catch (e) {
              results.push({ chatId: tid, error: e.code ?? 'FAILED' });
            }
          }
        }
      } catch (e) {
        if (e.code === 'CANCELLED') throw e;
        results.push({ chatId: id, error: e.code ?? 'FAILED' });
      }
      let indexed;
      do {
        indexed = this.store.reindex();
      } while (indexed.pending);
    }
    return {
      results,
      newMessageErrors: messageReport(),
      checkedAt: now(),
      coverage: 'bounded_per_stream',
      threadsRequested: threads,
    };
  }
}
