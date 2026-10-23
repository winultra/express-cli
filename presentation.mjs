// Public output is separate from persisted protocol objects. Verbose never changes I/O.
const pick = (value, keys) =>
  Object.fromEntries(keys.filter((k) => value?.[k] !== undefined).map((k) => [k, value[k]]));
const technical = new Set([
  'raw',
  'rawPages',
  'json',
  'data',
  'event',
  'verification',
  'content_hash',
  'hashAlgorithm',
  'runtime',
  'stages',
  'cursor',
  'last_cursor',
  'keys',
  'key',
  'signature',
  'avatar',
  'avatar_preview',
  'corp_avatar',
  'rawBody',
  'rawResponse',
]);
export function concise(value) {
  if (Array.isArray(value)) return value.map(concise);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !technical.has(key))
      .map(([key, v]) => [key, concise(v)]),
  );
}
export function entitySummary(row) {
  if (!row) return null;
  const source = row.data ?? row.json ?? row;
  // Stored poll and sticker records have wrappers; expose their useful state.
  const data = source.static
    ? { ...source.static, ...source.dynamic?.poll_state }
    : source.catalogue
      ? source.catalogue
      : source;

  return {
    ...pick(row, ['id', 'observedAt', 'observed_at']),
    ...pick(data, [
      'id',
      'group_chat_id',
      'thread_id',
      'parent_chat_id',
      'user_huid',
      'name',
      'title',
      'description',
      'chat_type',
      'type',
      'status',
      'active',
      'left',
      'file_name',
      'mime_type',
      'size',
      'file_size',
      'question',
      'options',
      'anonymous',
      'closed',
      'multiple_choice',
      'answers',
      'votes',
      'total_voters',
      'poll_id',
      'poll_state',
      'poll_settings',
      'variants',
      'variant_id',
      'vote_counters',
      'users',
      'reaction',
      'email',
      'phone',
      'position',
      'department',
    ]),
    ...(source.detail
      ? { stickers: (source.detail.stickers ?? source.detail.pack?.stickers ?? []).length }
      : {}),
    ...(data.member_huids ? { members: data.member_huids.length } : {}),
  };
}
export function messageSummary(row, store) {
  if (!row) return null;
  const normalized = row.data?.message ?? row.json?.message ?? row;
  const body = row.data?.body ?? row.json?.body ?? row.body;
  const attachments = normalized.attachments?.length
    ? normalized.attachments
    : [
        ...(Array.isArray(body?.files) ? body.files : []),
        ...(body?.payload?.file_id ? [body.payload] : []),
      ].map((f) => ({
        id: f.file_id ?? f.id ?? null,
        name: f.file_name ?? f.name ?? null,
        mime: f.file_mime_type ?? f.mime_type ?? null,
        size: f.file_size ?? null,
      }));
  const chatId = row.chat_id ?? row.chatId ?? null;
  const thread = store?.getEntity('thread', chatId)?.data;
  const authorId = row.author_id ?? normalized.authorId ?? null;
  const parentId = row.parentChatId ?? thread?.parent_chat_id ?? row.parent_id ?? null;
  const info = store?.getEntity('reactions', JSON.stringify([chatId, row.id]));
  return {
    id: row.id ?? normalized.id,
    chat: {
      id: chatId,
      name: row.chatName ?? store?.getEntity('chat', chatId)?.data?.name ?? thread?.name ?? null,
    },
    author: {
      id: authorId,
      name: row.authorName ?? store?.getEntity('profile', authorId)?.data?.name ?? null,
    },
    at: Number.isFinite(row.at) ? new Date(row.at).toISOString() : row.at,
    text: row.text ?? normalized.text ?? null,
    ...((row.kind ?? normalized.event) ? { kind: row.kind ?? normalized.event } : {}),
    ...((row.reply_id ?? normalized.replyId)
      ? { replyId: row.reply_id ?? normalized.replyId }
      : {}),
    ...(parentId
      ? {
          parentChatId: parentId,
          parentChatName:
            row.parentChatName ?? store?.getEntity('chat', parentId)?.data?.name ?? null,
        }
      : {}),
    ...(normalized.thread ? { hasThread: true } : {}),
    ...(row.deleted ? { deleted: true } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(normalized.mentions?.length ? { mentions: normalized.mentions } : {}),
    ...(body?.reply?.payload?.body ? { replyText: body.reply.payload.body } : {}),
    ...(body?.type === 'poll' ? { poll: entitySummary(body.payload) } : {}),
    reactions: info ? { checkedAt: info.observedAt, items: reactionItems(info.data) } : null,
  };
}
export function reactionItems(data) {
  const mine = data?.user_reactions?.emoji ?? [];
  return (data?.reaction_counters ?? '')
    .split(';')
    .filter(Boolean)
    .map((entry) => {
      const i = entry.lastIndexOf(':');
      return {
        emoji: entry.slice(0, i),
        count: Number(entry.slice(i + 1)),
        mine: mine.includes(entry.slice(0, i)),
      };
    });
}
export function reactionsSummary(result, options = {}, store) {
  const { info } = result;
  return {
    chatId: options.chat,
    messageId: options.id,
    loaded: !!info,
    checkedAt: info?.observedAt ?? null,
    reactions: info
      ? reactionItems(info.data).map((item) => {
          if (!options.users) return item;
          const saved = result.users.find((u) => u.reaction === item.emoji);
          return {
            ...item,
            users:
              saved?.users?.map((id) => ({
                id,
                name: store?.getEntity('profile', id)?.data?.name ?? null,
              })) ?? null,
            usersStatus: saved?.status ?? 'not_loaded',
            usersCheckedAt: saved?.observedAt ?? null,
          };
        })
      : null,
    ...(result.failed !== undefined ? { failed: result.failed, errors: result.errors } : {}),
  };
}
export function syncSummary(value) {
  if (!value) return value;
  return {
    ...pick(value, [
      'mode',
      'scope',
      'coverage',
      'checkedAt',
      'elapsedMs',
      'failed',
      'errors',
      'newMessageErrors',
      'verification',
    ]),
    ...(value.processed !== undefined ? { updatedStreams: value.processed } : {}),
    ...(value.threadParents !== undefined
      ? { checkedThreadParents: value.threadParents, checkedThreads: value.threadsVisited }
      : {}),
    ...(value.catalogue
      ? { catalogue: { returned: value.catalogue.returned, total: value.catalogue.total } }
      : {}),
    ...(value.results
      ? {
          streams: value.results.length,
          incomplete: value.results
            .filter((r) => r.error || r.status === 'bounded' || r.status === 'error')
            .map(concise),
        }
      : {}),
    ...(value.changes ? { changes: concise(value.changes) } : {}),
    ...(value.chats !== undefined ? { chats: value.chats } : {}),
    ...(value.assets ? { assets: concise(value.assets) } : {}),
  };
}
export function present(command, sub, result, options = {}, store) {
  if (options.verbose) return result;
  if (Array.isArray(result?.items) && result.page)
    return { ...result, items: present(command, sub, result.items, options, store) };
  if (command === 'status')
    return {
      ...pick(result, [
        'initialized',
        'next',
        'accountBound',
        'catalogueCheckedAt',
        'changesCheckedThrough',
        'pendingChanges',
        'auxiliaryErrors',
        'reactionUserIncomplete',
        'coverage',
        'threadCoverage',
      ]),
      ...(result.counts
        ? { messages: result.counts.messages, indexPending: result.counts.dirty }
        : {}),
    };
  if (command === 'doctor')
    return { integrity: result.integrity, status: present('status', null, result.status) };

  if (['recent', 'messages', 'search'].includes(command)) {
    const { rows, sync, runtime, ...rest } = result;
    return {
      ...rest,
      ...(rows ? { rows: rows.map((r) => messageSummary(r, store)) } : {}),
      ...(sync ? { sync: syncSummary(sync) } : {}),
    };
  }
  if (command === 'message') return messageSummary(result, store);
  if (['asset', 'attachments'].includes(command) || (command === 'assets' && sub === 'list')) {
    const asset = (row) =>
      row
        ? pick(row, [
            'id',
            'kind',
            'name',
            'mime',
            'size',
            'status',
            'reason',
            'path',
            'role',
            'owners',
          ])
        : null;
    return Array.isArray(result) ? result.map(asset) : asset(result);
  }
  if (command === 'reactions') return reactionsSummary(result, options, store);
  if (command === 'sync') return syncSummary(result);
  if (
    ['metadata', 'retry-aux', 'retry-gaps', 'reconcile', 'polls'].includes(command) &&
    result?.results
  ) {
    const { results, ...rest } = result;
    return {
      ...concise(rest),
      processed: results.length,
      incomplete: results
        .filter(
          (r) => r.error || r.status === 'error' || r.status === 'bounded' || r.boundedVariants > 0,
        )
        .map(concise),
    };
  }
  if (command === 'objects') {
    const summary = (r) =>
      r
        ? {
            ...entitySummary(r),
            fields: Object.keys(r.data ?? r.json ?? r),
            details: 'Use --verbose for the stored object.',
          }
        : null;
    return Array.isArray(result) ? result.map(summary) : summary(result);
  }
  if (
    ['chats', 'chat', 'profiles', 'threads'].includes(command) ||
    (['files', 'stickers'].includes(command) && sub === 'list')
  )
    return Array.isArray(result) ? result.map(entitySummary) : entitySummary(result);
  if (command === 'versions')
    return result.map((r) => ({
      observedAt: r.observed_at,
      ...pick(messageSummary({ ...r.json.message, id: options.id, chatId: options.chat }, store), [
        'id',
        'chat',
        'author',
        'at',
        'text',
        'kind',
        'replyId',
        'parentChatId',
        'parentChatName',
        'attachments',
        'mentions',
        'deleted',
      ]),
    }));
  if (command === 'live-chats') return { ...result, chats: result.chats.map(entitySummary) };
  if (command === 'live-threads') return { ...result, threads: result.threads.map(entitySummary) };
  if (command === 'live-history')
    return {
      ...result,
      messages: result.messages.map((r) => messageSummary({ ...r, chatId: result.chatId }, store)),
    };
  if (command === 'polls' && sub === 'list')
    return Array.isArray(result)
      ? result.map(entitySummary)
      : { poll: entitySummary(result.poll), voters: result.voters.map((v) => concise(v.json)) };
  return concise(result);
}

export function* outputRecords(result, selection, { command, format = 'json', context = {} } = {}) {
  const envelope = { schemaVersion: 3, ...context, ...(selection ? { selection } : {}) };
  if (format === 'json') {
    yield { ...envelope, result };
    return;
  }
  const listKey = ['rows', 'items', 'chats', 'threads', 'messages'].find((k) =>
    Array.isArray(result?.[k]),
  );
  const rows = Array.isArray(result) ? result : listKey ? result[listKey] : null;
  if (!rows) {
    yield { ...envelope, type: 'result', result };
    return;
  }
  const metadata = Array.isArray(result)
    ? {}
    : Object.fromEntries(Object.entries(result).filter(([k]) => k !== listKey && k !== 'page'));
  yield { ...envelope, type: 'meta', ...metadata };
  const type = ['recent', 'messages', 'search', 'live-history'].includes(command)
    ? 'message'
    : 'item';
  for (const row of rows) yield type === 'message' ? { ...row, type } : { type, item: row };
  yield { type: 'page', returned: rows.length, ...(result.page ?? {}) };
}

// Await drain to avoid buffering an entire export when stdout is a slow pipe.
export async function writeOutput(stream, records) {
  for (const record of records) {
    if (stream.destroyed) return;
    const line = JSON.stringify(record) + '\n';
    await new Promise((resolve, reject) =>
      stream.write(line, (error) =>
        error ? (error.code === 'EPIPE' ? resolve() : reject(error)) : resolve(),
      ),
    );
  }
}
