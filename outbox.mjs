import { randomUUID } from 'node:crypto';
import { hash } from './storage/vault.mjs';
import { ExpressError, required } from './net/errors.mjs';
const now = () => new Date().toISOString();
export function getDraft(store, id) {
  const r = store.db.prepare('SELECT * FROM drafts WHERE id=?').get(required(id));
  if (!r) throw new ExpressError('UNKNOWN_DRAFT');
  return { ...r, data: JSON.parse(r.json) };
}
export function saveDraft(
  store,
  { id, chatId, body, replyId, targetId, emoji, thread = false, action },
) {
  required(chatId);
  action ??= emoji !== undefined ? 'reaction' : 'message';
  if (!['message', 'reaction', 'remove-reaction', 'edit', 'delete', 'thread'].includes(action))
    throw new ExpressError('UNSUPPORTED_DRAFT_ACTION');
  const reaction = ['reaction', 'remove-reaction'].includes(action);
  const text = ['message', 'edit'].includes(action);
  if (text && (typeof body !== 'string' || !body.trim())) throw new ExpressError('EMPTY_DRAFT');
  if (action !== 'message') required(targetId);
  if (reaction && (typeof emoji !== 'string' || !emoji.trim() || emoji.length > 64))
    throw new ExpressError('REACTION_FIELDS_REQUIRED');
  if (
    (action === 'message' && targetId) ||
    (action !== 'message' && replyId) ||
    (!reaction && emoji !== undefined) ||
    (!text && body !== undefined) ||
    (action === 'thread' && thread)
  )
    throw new ExpressError('AMBIGUOUS_DRAFT');
  return store.tx(() => {
    const old = id ? getDraft(store, id) : null;
    if (old && !['draft', 'approved', 'rejected', 'discarded'].includes(old.status))
      throw new ExpressError('DRAFT_FROZEN');
    id = old?.id ?? randomUUID();
    const revision = (old?.revision ?? 0) + 1;
    const data = {
      action,
      chatId,
      thread,
      ...(action === 'message'
        ? { body, syncId: randomUUID(), ...(replyId ? { replyId } : {}) }
        : { targetId, ...(text ? { body } : {}), ...(reaction ? { emoji } : {}) }),
    };
    store.db.prepare("DELETE FROM entities WHERE kind='outbox_archive' AND id=?").run(id);
    const digest = hash(data),
      at = now();
    store.source('draft_revision', JSON.stringify([id, revision]), data, at);
    store.db
      .prepare(
        "INSERT INTO drafts VALUES(?,?,?,'draft',?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json,revision=excluded.revision,status='draft',hash=excluded.hash,updated_at=excluded.updated_at",
      )
      .run(id, JSON.stringify(data), revision, digest, at);
    return { id, revision, status: 'draft', hash: digest, ...data };
  });
}
export function approveDraft(store, id, digest) {
  return store.tx(() => {
    const d = getDraft(store, id);
    if (d.status !== 'draft') throw new ExpressError('DRAFT_NOT_EDITABLE');
    if (!digest || d.hash !== digest || hash(d.data) !== digest)
      throw new ExpressError('DRAFT_HASH_MISMATCH');
    if (!d.data.action || (d.data.action === 'message' && !d.data.syncId))
      throw new ExpressError('LEGACY_DRAFT_REWRITE_REQUIRED');
    store.db.prepare("UPDATE drafts SET status='approved',updated_at=? WHERE id=?").run(now(), id);
    return { id, status: 'approved', hash: d.hash };
  });
}
export function discardDraft(store, id) {
  return store.tx(() => {
    const d = getDraft(store, id);
    if (!['draft', 'approved', 'rejected'].includes(d.status))
      throw new ExpressError('DRAFT_FROZEN');
    store.db.prepare("UPDATE drafts SET status='discarded',updated_at=? WHERE id=?").run(now(), id);
    return { id, status: 'discarded' };
  });
}
export async function prepareDraft(store, writer, id) {
  const d = getDraft(store, id);
  if (!['draft', 'approved'].includes(d.status)) throw new ExpressError('DRAFT_FROZEN');
  if (!d.data.action || (d.data.action === 'message' && !d.data.syncId))
    throw new ExpressError('LEGACY_DRAFT_REWRITE_REQUIRED');
  if (hash(d.data) !== d.hash) throw new ExpressError('DRAFT_HASH_MISMATCH');
  const prepared = await writer.prepare(d.data),
    current = getDraft(store, id);
  if (current.hash !== d.hash || current.status !== d.status)
    throw new ExpressError('DRAFT_CHANGED');
  return {
    id,
    revision: d.revision,
    hash: d.hash,
    status: d.status,
    action: d.data.action,
    chatId: d.data.chatId,
    thread: !!d.data.thread,
    targetId: d.data.replyId ?? d.data.targetId ?? null,
    ready: true,
    sent: false,
    event: prepared.event,
    recipientKeys: prepared.payload.keys?.length ?? 0,
  };
}
export async function sendDraft(store, writer, id) {
  const d = getDraft(store, id);
  if (d.status === 'sent')
    return {
      id,
      status: 'sent',
      alreadySent: true,
      syncId: d.data.syncId,
      action: d.data.action,
      ...(d.data.targetId ? { targetId: d.data.targetId } : {}),
      ...(store.getEntity('outbox_attempt', id)?.data?.threadId
        ? { threadId: store.getEntity('outbox_attempt', id).data.threadId }
        : {}),
    };
  if (d.status !== 'approved' || hash(d.data) !== d.hash)
    throw new ExpressError('DRAFT_NOT_APPROVED');
  if (writer.signal?.aborted) throw new ExpressError('CANCELLED');
  const prepared = await writer.prepare(d.data); // Read-only preflight; approval stays valid on failure.
  if (writer.signal?.aborted) throw new ExpressError('CANCELLED');
  store.tx(() => {
    const current = getDraft(store, id);
    if (current.status !== 'approved' || current.hash !== d.hash || hash(current.data) !== d.hash)
      throw new ExpressError('DRAFT_CHANGED');
    store.source('outbox_request', id, prepared, now());
    store.db.prepare("UPDATE drafts SET status='sending',updated_at=? WHERE id=?").run(now(), id);
  });
  let response;
  try {
    response = await writer.deliver(prepared);
    if (response?.status === 'error') throw new ExpressError('PROTOCOL_REQUEST_REJECTED');
  } catch (e) {
    const status = e.code === 'PROTOCOL_REQUEST_REJECTED' ? 'rejected' : 'uncertain';
    store.tx(() => {
      store.entity(
        'outbox_attempt',
        id,
        { status, code: e.code ?? 'DELIVERY_FAILED', at: now() },
        now(),
      );
      store.db.prepare('UPDATE drafts SET status=?,updated_at=? WHERE id=?').run(status, now(), id);
    });
    throw new ExpressError(
      status === 'uncertain' ? 'OUTBOX_DELIVERY_UNCERTAIN' : 'OUTBOX_REJECTED',
    );
  }
  store.tx(() => {
    store.source('outbox_receipt', id, response, now());
    store.entity(
      'outbox_attempt',
      id,
      {
        status: 'sent',
        at: now(),
        ...(response?.thread_new?.thread_id ? { threadId: response.thread_new.thread_id } : {}),
      },
      now(),
    );
    store.db.prepare("UPDATE drafts SET status='sent',updated_at=? WHERE id=?").run(now(), id);
  });
  return {
    id,
    status: 'sent',
    syncId: d.data.syncId,
    action: d.data.action,
    ...(d.data.targetId ? { targetId: d.data.targetId } : {}),
    ...(response?.thread_new?.thread_id ? { threadId: response.thread_new.thread_id } : {}),
  };
}
export async function checkDraft(store, writer, id) {
  const d = getDraft(store, id);
  if (!['sending', 'uncertain', 'sent'].includes(d.status))
    throw new ExpressError('DRAFT_NOT_SENT');
  if (d.data.action !== 'message') return { id, status: d.status, requiresManualCheck: true };
  try {
    const receipt = await writer.checkMessage(d.data);
    store.tx(() => {
      store.source('outbox_receipt', id, receipt, now());
      store.entity('outbox_attempt', id, { status: 'sent', verified: true, at: now() }, now());
      store.db.prepare("UPDATE drafts SET status='sent',updated_at=? WHERE id=?").run(now(), id);
    });
    return { id, status: 'sent', verified: true };
  } catch (e) {
    if (e.code !== 'TARGET_UNAVAILABLE') throw e;
    return {
      id,
      status: d.status,
      verified: false,
      reason: 'NOT_RETURNED_NOT_PROOF_OF_NON_DELIVERY',
    };
  }
}

// Archiving is only a local list preference. Delivery status and the frozen
// payload remain intact, including for manually inspected uncertain reactions.
export function archiveDraft(store, id, digest) {
  return store.tx(() => {
    const draft = getDraft(store, id);
    if (!['sent', 'uncertain', 'sending', 'rejected', 'discarded'].includes(draft.status)) {
      throw new ExpressError('DRAFT_NOT_TERMINAL');
    }
    if (!digest || digest !== draft.hash || hash(draft.data) !== digest) {
      throw new ExpressError('DRAFT_HASH_MISMATCH');
    }
    store.entity('outbox_archive', id, { archivedAt: now(), hash: digest, status: draft.status });
    return { id, status: draft.status, archived: true };
  });
}
