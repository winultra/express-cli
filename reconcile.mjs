import { messageDiagnostics } from './message-diagnostics.mjs';
import { ExpressError, required } from './net/errors.mjs';
import { hash } from './storage/vault.mjs';
import { recordAssets } from './storage/discovery.mjs';
export async function reconcile(store, reader) {
  const messageReport = messageDiagnostics(store);
  const since = store.getMeta('changes_since') ?? store.getMeta('created_at');
  const response = await reader.changes(since);
  if (
    !Array.isArray(response.events_changes) ||
    typeof response.generated_at !== 'string' ||
    !Number.isFinite(Date.parse(response.generated_at))
  )
    throw new ExpressError('INVALID_CHANGES_RESPONSE');
  const at = new Date().toISOString(),
    records = [],
    pending = [];
  const oldPending = store
    .entities('pending_change', 100000)
    .filter((p) => p.data.status !== 'resolved')
    .map((p) => store.original('pending_change', p.id).change);
  const combined = [
    ...new Map([...oldPending, ...response.events_changes].map((c) => [hash(c), c])).values(),
  ];
  for (const change of combined) {
    const chat = change.group_chat_id ?? change.change_data?.group_chat_id,
      data = change.change_data ?? {};
    if (change.change_type === 'delete_events' && Array.isArray(data.sync_ids)) {
      for (const id of data.sync_ids) {
        const matches = chat
          ? [{ chat_id: chat }]
          : store.db.prepare('SELECT chat_id FROM messages WHERE id=? LIMIT 2').all(id);
        const located = matches.length === 1 ? matches[0].chat_id : null;
        const old = located ? store.original('event', JSON.stringify([located, id])) : null;
        if (old?.message) {
          records.push({
            event: {
              ...old.event,
              payload: null,
              deleted_at: data.deleted_at ?? change.changed_at ?? at,
            },
            body: {},
            message: { ...old.message, text: null, deleted: true },
            verification: 'server_tombstone',
          });
        } else
          pending.push({
            change,
            reason: matches.length > 1 ? 'AMBIGUOUS_MESSAGE_ID' : 'MESSAGE_NOT_CACHED',
          });
      }
    } else if (data.sync_id) {
      try {
        const r = await reader.eventsInfo(chat, [data.sync_id]);
        if (!Array.isArray(r.info) || !r.info.length) throw new ExpressError('EVENT_NOT_RETURNED');
        for (const event of r.info) {
          if (chat && event.group_chat_id !== chat) throw new ExpressError('HISTORY_CHAT_MISMATCH');
          records.push(await reader.decodeRecord(event));
        }
      } catch (e) {
        pending.push({ change, reason: e.code ?? 'CHANGE_FETCH_FAILED' });
      }
    } else pending.push({ change, reason: 'UNHANDLED_CHANGE_TYPE' });
  }
  store.tx(() => {
    store.source('changes', since, response, at);
    for (const change of combined) {
      store.entity('change', hash(change), change, at);
      if (
        !pending.some((p) => hash(p.change) === hash(change)) &&
        store.getEntity('pending_change', hash(change))
      )
        store.entity('pending_change', hash(change), { change, status: 'resolved' }, at);
    }
    for (const record of records) {
      store.putRecord(required(record.event.group_chat_id), record, at);
      recordAssets(store, record.event.group_chat_id, record);
    }
    for (const p of pending) store.entity('pending_change', hash(p.change), p, at);
    store.setMeta('changes_since', response.generated_at);
  });
  let indexed;
  do {
    indexed = store.reindex();
  } while (indexed.pending);
  return {
    newMessageErrors: messageReport(),
    since,
    until: response.generated_at,
    changes: response.events_changes.length,
    records: records.length,
    pending: pending.length,
    coverage: pending.length ? 'with_pending_changes' : 'change_response_processed',
  };
}
