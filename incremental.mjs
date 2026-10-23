import { selectionIds } from './chat-selection.mjs';
import { messageDiagnostics } from './message-diagnostics.mjs';
import { syncScope } from './sync-scope.mjs';
import { Synchronizer } from './sync.mjs';
import { reconcile } from './reconcile.mjs';
import { required, ExpressError } from './net/errors.mjs';
import { eachLimit } from './concurrency.mjs';
import { entityAssets } from './storage/discovery.mjs';
const stamp = () => new Date().toISOString();
export function threadTime(t) {
  const n = Date.parse(t.last_event_inserted_at ?? t.inserted_at);
  return Number.isFinite(n) ? n : null;
}
export function needsHistory(store, id, data) {
  const states = ['refresh', 'refresh_latest', 'backfill']
    .map((k) => store.state(id, k))
    .filter(Boolean);
  if (!states.some((s) => ['exhausted', 'overlap_reached'].includes(s.status))) return true;
  if (
    states.some(
      (s) =>
        ['refresh', 'refresh_latest'].includes(s.stream) &&
        ['running', 'error', 'bounded'].includes(s.status),
    )
  )
    return true;
  const head = data.last_event_sync_id;
  if (!head) return false;
  return !store.db
    .prepare(
      'SELECT 1 FROM messages WHERE chat_id=? AND id=? UNION ALL SELECT 1 FROM gaps WHERE chat_id=? AND id=? LIMIT 1',
    )
    .get(id, head, id, head);
}
export async function recentThreads(sync, parent, { maxPages = 100000, overlapMs = 300000 } = {}) {
  const { store } = sync;
  const key = 'incremental_threads:' + parent;
  const verified = store.getMeta('incremental_threads_strategy:' + parent) === 'paged-v2-serial';
  // Local started_at and old bootstrap seeds are not server watermarks.
  const prior = verified ? store.getMeta(key) : null;
  const parsed = Date.parse(prior),
    cutoff = Number.isFinite(parsed) ? parsed - overlapMs : null;
  const stream = 'threads_incremental',
    seen = new Set(),
    ids = [];
  let offset = 0,
    last = Infinity,
    ordered = true,
    watermark = null,
    pages = 0,
    status = 'bounded';
  // thread_list since (including official v2) failed a full-catalogue control.
  // A cursor advanced by that path cannot bound a safe paged scan: migrate
  // with one complete traversal, then commit the strategy with its watermark.
  store.start(parent, stream, { reset: true });
  try {
    for (; pages < maxPages; ) {
      const raw = await sync.request(() => sync.reader.threadPage(parent, { offset }));
      if (!Array.isArray(raw.thread_list)) throw new ExpressError('INVALID_THREAD_LIST');
      if (!pages) {
        if (!Number.isFinite(Date.parse(raw.generated_at)) || Date.parse(raw.generated_at) < cutoff)
          throw new ExpressError('INVALID_THREAD_WATERMARK');
        watermark = raw.generated_at;
      }
      pages++;
      let added = 0;
      const at = stamp();
      store.tx(() => {
        store.source('incremental_thread_page', JSON.stringify([parent, cutoff, offset]), raw, at);
        for (const t of raw.thread_list) {
          const id = required(t.thread_id ?? t.sync_id ?? t.group_chat_id);
          const time = threadTime(t);
          if (time === null || time > last) ordered = false;
          if (time !== null) last = time;
          if (!seen.has(id)) {
            seen.add(id);
            ids.push(id);
            added++;
          }
          store.entity(
            'thread',
            id,
            {
              ...t,
              group_chat_id: id,
              parent_chat_id: parent,
              source_group_chat_id: t.group_chat_id,
            },
            at,
          );
          entityAssets(store, 'thread', id, t);
        }
        offset += raw.thread_list.length;
        store.db
          .prepare(
            'UPDATE sync_state SET cursor=?,pages=pages+1,records=?,checked_at=? WHERE scope=? AND stream=?',
          )
          .run(String(offset), ids.length, at, parent, stream);
      });
      if (!raw.thread_list.length) {
        status = 'exhausted';
        break;
      }
      if (!added) throw new ExpressError('THREAD_PAGINATION_STALLED');
      // Equality stays in range; null timestamps/order violations disable early termination.
      if (cutoff !== null && ordered && last < cutoff) {
        status = 'cutoff_reached';
        break;
      }
    }
    store.finish(parent, stream, status);
    return { parent, ids, pages, cutoff, watermark, status, ordered };
  } catch (e) {
    store.finish(parent, stream, 'error', e.code ?? 'FAILED');
    throw e;
  }
}
export async function incrementalSync(
  store,
  reader,
  {
    chatIds = null,
    selection = null,
    maxPages = 100000,
    maxThreadPages = 100000,
    pageSize = 100,
    verifyCatalogue = false,
    threads = false,
    threadsOnly = false,
    progress = () => {},
    signal,
    concurrency = 4,
  } = {},
) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
    throw new ExpressError('INVALID_CONCURRENCY');
  const includeThreads = threads || threadsOnly || verifyCatalogue;
  const messageReport = messageDiagnostics(store);
  const blockedParents = new Set();
  const failedStreams = new Set();
  const t = performance.now(),
    sync = new Synchronizer(store, reader, { progress, signal }),
    errors = [],
    scans = [],
    queue = new Map(),
    catalogue = await sync.catalogue({ incremental: true });
  if (selection) chatIds = selectionIds(store, selection);
  const excludedIds = new Set(selection?.excluded.map((match) => match.id) ?? []);
  const { chats, threads: explicitThreads } = syncScope(store, catalogue, chatIds);
  const parentIds = new Set(chats.map((c) => c.group_chat_id));
  const explicitIds = new Set(explicitThreads.map((t) => t.id));
  for (const thread of explicitThreads) queue.set(thread.id, thread);
  const stage = { catalogueMs: Math.round(performance.now() - t) };
  for (const c of threadsOnly ? [] : chats) {
    const id = required(c.group_chat_id);
    if (needsHistory(store, id, c)) queue.set(id, { id, thread: false, data: c });
  }
  let started = performance.now();
  await eachLimit(includeThreads ? chats : [], concurrency, async (c) => {
    const id = c.group_chat_id;
    if (
      !c.threads_enabled &&
      !store.db
        .prepare(
          "SELECT 1 FROM entities WHERE kind='thread' AND json_extract(json,'$.parent_chat_id')=? LIMIT 1",
        )
        .get(id)
    )
      return;
    sync.check();
    try {
      const scan = await recentThreads(sync, id, { maxPages: maxThreadPages });
      scans.push(scan);
      if (scan.status === 'bounded') {
        errors.push({ chatId: id, error: 'THREAD_PAGE_LIMIT' });
        blockedParents.add(id);
      }
      for (const tid of scan.ids) {
        if (excludedIds.has(tid)) {
          blockedParents.add(id);
          continue;
        }
        const e = store.getEntity('thread', tid);
        if (needsHistory(store, tid, e.data))
          queue.set(tid, { id: tid, thread: true, parentId: id, data: e.data });
      }
    } catch (e) {
      if (e.code === 'CANCELLED') throw e;
      errors.push({ chatId: id, error: e.code ?? 'FAILED' });
      blockedParents.add(id);
    }
    progress({ phase: 'incremental_catalogue', parents: scans.length, selected: queue.size });
  });
  stage.threadCatalogueMs = Math.round(performance.now() - started);
  let verification = null;
  if (verifyCatalogue) {
    started = performance.now();
    verification = { parents: 0, missing: 0, concurrent: 0, fullPages: 0, missingThreads: [] };
    for (const scan of scans) {
      sync.check();
      try {
        const full = await sync.threads(scan.parent, { maxPages: maxThreadPages });
        verification.parents++;
        verification.fullPages += store.state(scan.parent, 'threads').pages;
        if (store.state(scan.parent, 'threads').status !== 'exhausted')
          throw new ExpressError('VERIFY_CATALOGUE_BOUNDED');
        for (const id of full) {
          if (excludedIds.has(id)) {
            blockedParents.add(scan.parent);
            continue;
          }
          const e = store.getEntity('thread', id).data,
            time = threadTime(e);
          if (needsHistory(store, id, e))
            queue.set(id, { id, thread: true, parentId: scan.parent, data: e });
          if (
            scan.ids.includes(id) ||
            (time !== null && scan.cutoff !== null && time < scan.cutoff)
          )
            continue;
          if (time !== null && time > Date.parse(scan.watermark)) verification.concurrent++;
          else {
            verification.missing++;
            if (verification.missingThreads.length < 100)
              verification.missingThreads.push({ parentId: scan.parent, threadId: id });
            blockedParents.add(scan.parent);
          }
          if (needsHistory(store, id, e))
            queue.set(id, { id, thread: true, parentId: scan.parent, data: e });
        }
      } catch (e) {
        errors.push({ chatId: scan.parent, error: e.code ?? 'VERIFY_FAILED' });
        blockedParents.add(scan.parent);
      }
    }
    if (verification.missing) errors.push({ error: 'INCREMENTAL_CATALOGUE_MISMATCH' });
    stage.verificationMs = Math.round(performance.now() - started);
  }
  // Keep failed/interrupted streams eligible even if their activity has aged out of the window.
  if (includeThreads || explicitIds.size > 0) {
    for (const e of store.db
      .prepare(
        "SELECT id,json FROM entities e WHERE kind='thread' AND EXISTS(SELECT 1 FROM sync_state s WHERE s.scope=e.id AND s.stream IN ('refresh','refresh_latest') AND s.status IN ('running','error','bounded'))",
      )
      .all()) {
      const d = JSON.parse(e.json);
      if (excludedIds.has(e.id)) {
        blockedParents.add(d.parent_chat_id);
        continue;
      }
      if ((includeThreads && parentIds.has(d.parent_chat_id)) || explicitIds.has(e.id))
        queue.set(e.id, { id: e.id, thread: true, parentId: d.parent_chat_id, data: d });
    }
  }
  started = performance.now();
  let processed = 0;
  await eachLimit(queue.values(), concurrency, async (x) => {
    sync.check();
    try {
      const r = await sync.refresh(x.id, {
        maxPages,
        pageSize,
        thread: x.thread,
        parentId: x.parentId ?? null,
      });
      if (r.status === 'bounded') {
        errors.push({ chatId: x.id, error: 'HISTORY_PAGE_LIMIT' });
        failedStreams.add(x.id);
        blockedParents.add(x.parentId ?? x.id);
      }
    } catch (e) {
      if (e.code === 'CANCELLED') throw e;
      errors.push({ chatId: x.id, error: e.code ?? 'FAILED' });
      failedStreams.add(x.id);
      blockedParents.add(x.parentId ?? x.id);
    }
    processed++;
    progress({ phase: 'incremental_history', processed, selected: queue.size });
  });
  let indexed;
  do {
    indexed = store.reindex();
  } while (indexed.pending);
  stage.historyMs = Math.round(performance.now() - started);
  let changes;
  started = performance.now();
  try {
    sync.check();
    changes =
      chats.length || explicitThreads.length
        ? await reconcile(store, reader)
        : { skipped: true, reason: 'empty_selection' };
    sync.check();
  } catch (e) {
    if (e.code === 'CANCELLED') throw e;
    errors.push({ error: e.code ?? 'RECONCILE_FAILED' });
  }
  stage.changesMs = Math.round(performance.now() - started);
  // Advance independently per parent, after its catalogue and histories succeed.
  let threadCheckpointsAdvanced = 0;
  store.tx(() => {
    const checkedAt = stamp();
    for (const chat of threadsOnly ? [] : chats)
      if (!failedStreams.has(chat.group_chat_id))
        store.setMeta('history_checked_at:' + chat.group_chat_id, checkedAt);
    for (const scan of scans)
      if (!blockedParents.has(scan.parent)) {
        for (const id of scan.ids) store.setMeta('history_checked_at:' + id, checkedAt);
        store.setMeta('incremental_threads:' + scan.parent, scan.watermark);
        store.setMeta('incremental_threads_strategy:' + scan.parent, 'paged-v2-serial');
        threadCheckpointsAdvanced++;
      }
  });
  const newMessageErrors = messageReport();
  return {
    mode: 'incremental',
    scope: {
      chatHistory: !threadsOnly && chats.length > 0,
      threadHistory: includeThreads
        ? 'included'
        : explicitThreads.length
          ? 'explicit_only'
          : 'skipped',
      threadCatalogues: includeThreads ? 'checked' : 'skipped',
      requestedIds: chatIds,
      excludedIds: [...excludedIds],
      changeJournal: chats.length || explicitThreads.length ? 'global' : 'skipped',
    },
    newMessageErrors,
    concurrency,
    threadCheckpointsAdvanced,
    catalogue: sync.catalogueInfo,
    threadDeltaRequests: 0,
    selected: queue.size,
    processed,
    threadParents: scans.length,
    threadPages: scans.reduce((a, s) => a + s.pages, 0),
    threadsVisited: scans.reduce((a, s) => a + s.ids.length, 0),
    fullScanFallbacks: scans.filter((s) => s.cutoff === null || !s.ordered).length,
    checkpointsAdvanced: threadCheckpointsAdvanced > 0,
    allCheckpointsAdvanced: scans.length > 0 && threadCheckpointsAdvanced === scans.length,
    verification,
    changes,
    stages: stage,
    elapsedMs: Math.round(performance.now() - t),
    failed: errors.length + newMessageErrors.count,
    errors,
    coverage: errors.length || newMessageErrors.count ? 'incomplete' : 'catalogue_window_processed',
    checkedAt: stamp(),
  };
}
