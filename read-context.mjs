import { queryScopes } from './queries.mjs';
import { selectionQuery } from './chat-selection.mjs';

// Last successful checks, not cache modification times or historical backfill times.
export function historyCheck(store, id) {
  const value = store.getMeta('history_checked_at:' + id);
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}
export function cacheSummary(checks) {
  const known = checks.filter(Boolean);
  const same = known.length === checks.length && new Set(known).size === 1;
  return {
    checkedAt: same ? known[0] : null,
    status: !checks.length
      ? 'empty_selection'
      : same
        ? 'checked'
        : known.length
          ? 'mixed'
          : 'unknown',
  };
}
function scopeArgs(options, selection) {
  if (!selection) return options.chat ? ['--chat', options.chat] : ['--all'];
  const args = [];
  const ids = selection.matches.map((m) => m.id);
  if (ids.length) args.push(ids.length === 1 ? '--chat' : '--chats', ids.join(','));
  if (selection.types.length) args.push('--types', selection.types.join(','));
  if (selection.excluded.length)
    args.push('--exclude', selection.excluded.map((m) => m.id).join(','));
  if (!ids.length && !selection.types.length) args.push('--all');
  return args;
}
function action(argv, scope, options, network = true) {
  // Preserve explicit deployment paths, never credentials or message content.
  for (const key of ['db', 'session', 'vault-key'])
    if (options[key] !== undefined) argv.push('--' + key, options[key]);
  return { ...(scope ? { scope } : {}), network, argv: ['express-cli', ...argv] };
}
function readArgs(command, options, selection, range) {
  const args = [command, ...(command === 'search' ? [options.query] : [])];
  const selectors = scopeArgs(options, selection);
  // --all is a sync option; absent query selectors already mean all cached streams.
  args.push(...selectors.filter((value) => value !== '--all'));
  for (const key of ['author', 'mentioned', 'kind', 'limit', 'format'])
    if (options[key] !== undefined) args.push('--' + key, String(options[key]));
  for (const key of ['threads', 'count', 'verbose']) if (options[key]) args.push('--' + key);
  if (range) {
    for (const key of ['since', 'until']) if (range[key] != null) args.push('--' + key, range[key]);
  } else {
    for (const key of ['last', 'since', 'until'])
      if (options[key] !== undefined) args.push('--' + key, options[key]);
  }
  return args;
}
export function readContext(store, command, result, options = {}, selection = null) {
  if (!store) return {};
  if (command === 'reactions') {
    const context = {
      cache: cacheSummary([result.info?.observedAt ?? null]),
      actions: {
        refresh: action(
          [
            'reactions',
            '--chat',
            options.chat,
            '--id',
            options.id,
            '--refresh',
            ...(options.users ? ['--users'] : []),
          ],
          'message_reactions',
          options,
        ),
      },
    };
    if (!options['show-actions']) delete context.actions;
    return context;
  }
  const queries = ['recent', 'messages', 'search'];
  const history = [...queries, 'message', 'versions'].includes(command);
  if (!history && !['chats', 'chat', 'threads'].includes(command)) return {};
  let ids = options.chat ? [options.chat] : null;
  if (queryScopes.has(result)) ids = queryScopes.get(result).ids;
  else if (queries.includes(command) && selection)
    ids = selectionQuery(store, selection, options).chatIds;
  let cache;
  if (['chats', 'chat'].includes(command))
    cache = cacheSummary([store.getMeta('catalogue_checked_at')]);
  else if (command === 'threads')
    cache = cacheSummary([
      store.getMeta('incremental_threads_strategy:' + options.chat) === 'paged-v2-serial'
        ? store.getMeta('incremental_threads:' + options.chat)
        : null,
    ]);
  else if (ids !== null) cache = cacheSummary(ids.map((id) => historyCheck(store, id)));
  else {
    // A global journal/catalogue timestamp cannot attest to every cached history.
    const known = store.db
      .prepare("SELECT 1 FROM metadata WHERE key GLOB 'history_checked_at:*' LIMIT 1")
      .get();
    cache = { checkedAt: null, status: known ? 'mixed' : 'unknown' };
  }
  const context = { cache };
  if (ids?.length === 0 || !options['show-actions']) return context;
  const thread = options.chat && store.getEntity('thread', options.chat);
  let argv, scope;
  if (['chats', 'chat'].includes(command)) {
    argv = ['sync', '--catalog-only'];
    scope = 'chat_catalogue';
  } else {
    argv = ['sync', '--mode', 'incremental', ...scopeArgs(options, selection)];
    scope = thread ? 'thread_history' : options.threads ? 'chats_and_threads' : 'chat_history';
    if (command === 'threads') {
      argv.push('--threads-only');
      scope = 'threads';
    } else if (options.threads && !thread) argv.push('--threads');
  }
  const actions = {};
  if (!(options.offset > 0)) actions.refresh = action(argv, scope, options);
  if (result.page?.hasMore) {
    const next = queries.includes(command)
      ? readArgs(command, options, selection, result.range)
      : [command, ...(options.chat ? ['--chat', options.chat] : [])];
    if (!queries.includes(command) || options.limit === undefined)
      next.push('--limit', String(result.page.limit));
    next.push('--offset', String(result.page.next.offset));
    actions.next = action(next, null, options, false);
  }
  if (!(options.offset > 0)) {
    if (thread?.data?.parent_chat_id)
      actions.parent = action(
        ['messages', '--chat', thread.data.parent_chat_id],
        null,
        options,
        false,
      );
    if (command === 'message')
      actions.reactions = action(
        ['reactions', '--chat', options.chat, '--id', options.id],
        null,
        options,
        false,
      );
    if (
      queries.includes(command) &&
      !options.threads &&
      ids?.length &&
      !thread &&
      ids.some(
        (id) =>
          store.getEntity('chat', id)?.data?.threads_enabled ||
          store.db
            .prepare(
              "SELECT 1 FROM entities WHERE kind='thread' AND json_extract(json,'$.parent_chat_id')=? LIMIT 1",
            )
            .get(id),
      )
    )
      actions.withThreads = action(
        [...readArgs(command, options, selection, result.range), '--threads'],
        null,
        options,
        false,
      );
  }
  if (Object.keys(actions).length) context.actions = actions;
  return context;
}
