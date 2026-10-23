import { selectionQuery } from './chat-selection.mjs';
import { publicRange, queryRange } from './period.mjs';

// Reuse the evaluated selection for presentation; never serialize internal scope bookkeeping.
export const queryScopes = new WeakMap();

export async function queryMessages(store, command, options, { refresh, now = Date.now } = {}) {
  // Validate before network access, but anchor relative windows after refresh.
  let range = queryRange(command, options, now());
  let sync = null;
  if (refresh) {
    sync = await refresh();
    range = queryRange(command, options, now());
  }
  const entities = new Map();
  const entity = (kind, id) => {
    const key = JSON.stringify([kind, id]);
    if (!entities.has(key)) entities.set(key, store.getEntity(kind, id)?.data);
    return entities.get(key);
  };
  const queryOptions = {
    ...(options.selection
      ? selectionQuery(store, options.selection, options)
      : { chat: options.chat ?? null }),
    author: options.author ?? null,
    mentioned: options.mentioned ?? null,
    kind: options.kind ?? null,
    ...range,
    limit: options.limit,
    offset: options.offset,
    query: command === 'search' ? options.query : null,
  };
  const found = options.count ? [] : store.query({ ...queryOptions, lookahead: true });
  const hasMore = found.length > options.limit;
  const rows = found.slice(0, options.limit).map((row) => {
    const thread = entity('thread', row.chat_id);
    const parentChatId = thread?.parent_chat_id ?? row.parent_id ?? null;
    const parentChatName = parentChatId ? (entity('chat', parentChatId)?.name ?? null) : null;
    return {
      ...row,
      chatName: entity('chat', row.chat_id)?.name ?? thread?.name ?? parentChatName,
      authorName: entity('profile', row.author_id ?? '')?.name ?? null,
      isThread: !!thread,
      parentChatId,
      parentChatName,
    };
  });
  const result = {
    ...(options.count ? { count: store.query({ ...queryOptions, count: true }) } : { rows }),
    coverage: 'local_cache',
    range: publicRange(range),
    catalogueCheckedAt: store.getMeta('catalogue_checked_at'),
    changesCheckedThrough: store.getMeta('changes_since'),
    indexPending: store.db.prepare('SELECT count(*) n FROM dirty').get().n,
    ...(sync ? { sync } : {}),
    ...(!options.count
      ? {
          page: {
            limit: options.limit,
            offset: options.offset,
            hasMore,
            next: hasMore
              ? {
                  ...publicRange(range),
                  offset: options.offset + rows.length,
                  limit: options.limit,
                }
              : null,
          },
        }
      : {}),
  };
  queryScopes.set(result, {
    ids: queryOptions.chatIds ?? (queryOptions.chat ? [queryOptions.chat] : null),
  });
  return result;
}
