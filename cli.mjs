#!/usr/bin/env node
import { findProfiles, resolveProfile } from './profile-selection.mjs';
import { readContext } from './read-context.mjs';
import { present, outputRecords, writeOutput } from './presentation.mjs';
import { errorResponse } from './diagnostics.mjs';
import { validateInvocation, UsageError } from './cli-contract.mjs';
import { parseArgs } from 'node:util';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { ExpressError, required } from './net/errors.mjs';
import { resolveSelection, selectionIds, SelectionError } from './chat-selection.mjs';
import { queryRange } from './period.mjs';
process.umask(0o077);
let store, vault, reader, release;
const rawArgs = process.argv.slice(2);
const formatIndex = rawArgs.lastIndexOf('--format');
let outputOptions = {
    format:
      rawArgs.findLast((arg) => arg.startsWith('--format='))?.slice(9) ??
      (formatIndex < 0 ? undefined : rawArgs[formatIndex + 1]),
  },
  outputCommand,
  outputSub;
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') {
    process.exitCode = 2;
  }
});
// Suppress only Node's known SQLite maturity notice, not other warnings.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  if (
    warning === 'SQLite is an experimental feature and might change at any time' &&
    args[0] === 'ExperimentalWarning'
  )
    return;
  return emitWarning(warning, ...args);
};
const runtime = {};
const cliStarted = performance.now();
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    abort.abort();
    reader?.close();
  });
const output = (result, selection) =>
  writeOutput(
    process.stdout,
    outputRecords(present(outputCommand, outputSub, result, outputOptions, store), selection, {
      command: outputCommand,
      format: outputOptions.format,
      context: readContext(
        store,
        outputCommand,
        result,
        { ...outputOptions, query: outputSub },
        selection,
      ),
    }),
  );
const number = (v, fallback, min = 1, max = 100000) => {
  const n = Number(v ?? fallback);
  if (!Number.isInteger(n) || n < min || n > max) throw new ExpressError('INVALID_NUMERIC_OPTION');
  return n;
};
const schema = {
  version: 3,
  network:
    'only explicit reactions --refresh/recent --refresh/sync/metadata/auth/assets fetch/stickers sync/retry-gaps/retry-aux/reconcile/draft prepare/send/check',
  sending: 'explicit approved outbox only',
  defaultRead: 'local database',
  commands: [
    'version',
    'resolve --chat ID_OR_NAME | --chats NAME1,NAME2 | --types personal,group,channel,bot,notes [--exclude ID_OR_NAME,...]',
    'auth status|login|resume|import-onyx [--session FILE --qr-file PRIVATE_PNG]',
    'auth-check',
    'live-chats',
    'live-history --chat ID [--thread --cursor ID]',
    'live-threads --chat ID',
    'sync --all|--chat ID [--pages N --page-size N --mode backfill|refresh|incremental --verify-catalogue --threads|--threads-only --thread-pages N --max-threads N --catalog-only --assets]',
    'recent [--count] [--last 1h|--since ISO_OR_EPOCH_MS --until ISO_OR_EPOCH_MS] [--refresh --threads --concurrency 4 --chat ID --limit N]',
    'status [--verbose]',
    'coverage [--chat ID]',
    'chats [--limit N --offset N]',
    'chat --id ID',
    'profiles [NAME | --id ID] [--limit N --offset N]',
    'threads --chat ID',
    'messages [--count] [--chat ID] [--last 1h|--since ISO_OR_EPOCH_MS --until ISO_OR_EPOCH_MS] [--limit N --offset N]',
    'message --chat ID --id ID',
    'search QUERY [--count] [--chat ID --author ID_OR_NAME --mentioned ID_OR_NAME --kind TYPE --since EPOCH_MS --until EPOCH_MS]',
    'versions --chat ID --id ID',
    'reactions --chat ID --id ID [--refresh --users]',
    'attachments --chat ID --id MESSAGE_ID',
    'asset --id ASSET_ID',
    'gaps',
    'retry-gaps [--limit N]',
    'retry-aux [--limit N]',
    'assets list|fetch|verify|discover|relocate [--id ASSET_ID --kind avatar|image|document|sticker --limit N --retry --max-file-bytes N]',
    'stickers list|sync',
    'polls list|sync [--id POLL_ID --chat CHAT_ID --pages N]',
    'files list|sync --chat ID [--pages N --mode backfill|refresh]',
    'metadata --all|--chat ID',
    'objects --kind KIND [--id ID]',
    'export NEW_JSONL [--chat ID]',
    'reconcile',
    'reindex',
    'backup NEW_FILE',
    'doctor',
    'draft create|rewrite|list|show|discard|archive|approve|prepare|send|check [--chat ID --id ID --body-file FILE --reply-to MESSAGE_ID --emoji EMOJI --target MESSAGE_ID --action message|edit|delete|reaction|remove-reaction|thread --thread --hash HASH]',
  ],
  chatSelection: {
    commands: ['resolve', 'recent', 'messages', 'search', 'sync --mode incremental'],
    options: [
      '--chat ID_OR_NAME',
      '--chats NAME1,NAME2',
      '--types personal,group,channel,bot,notes',
      '--exclude ID_OR_NAME,...',
    ],
    matching: 'ID, then case-insensitive exact title, then unique substring; ambiguity is an error',
    combination: 'union of chats and types, then exclusions; exclusion alone selects all others',
    localThreads:
      '--threads includes cached replies for selected parents in messages/search; recent also supports local --threads',
    resolution:
      'local catalogue; output.selection contains resolved IDs; draft and live-* require IDs',
  },
  globalOptions: [
    '--format json|jsonl',
    '--verbose',
    '--show-actions',
    '--db FILE',
    '--session FILE',
    '--vault-key FILE',
    '--media-dir DIR',
  ],
  output: {
    default: 'Compact JSON; --verbose includes protocol details without extra network calls.',
    jsonl:
      'One complete JSON object per line: meta, message/item, page; single values use result. A missing page record means the list output was interrupted.',
    stdout: 'Data or structured error only; progress goes to stderr.',
    context:
      'cache reports known check time, not archive completeness. actions are optional contextual argv commands; network indicates server access. Never execute all actions automatically.',
  },
  queries: {
    count:
      'recent/messages/search --count returns the exact number of cached matches without rows; cannot combine with --limit/--offset.',
    limit: { default: 50, min: 1, max: 500 },
    pagination:
      'Follow result.page.next only when hasMore is true. Preserve filters; omit --last and --refresh. Null until means unbounded: omit --until.',
    time: 'ISO 8601 timestamps ending in Z are UTC.',
  },
  exitCodes: {
    0: 'success (bounded coverage remains explicit)',
    2: 'invalid input or operation failed',
    3: 'batch completed with failed items',
  },
};
try {
  const { values: v, positionals: p } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries([
      ...[
        'format',
        'db',
        'session',
        'qr-file',
        'app-version',
        'vault-key',
        'media-dir',
        'chat',
        'chats',
        'types',
        'exclude',
        'id',
        'author',
        'mentioned',
        'since',
        'until',
        'limit',
        'offset',
        'cursor',
        'body-file',
        'action',
        'reply-to',
        'emoji',
        'target',
        'hash',
        'pages',
        'page-size',
        'mode',
        'thread-pages',
        'max-threads',
        'asset-limit',
        'max-file-bytes',
        'kind',
        'last',
        'concurrency',
      ].map((k) => [k, { type: 'string' }]),
      ...[
        'show-actions',
        'count',
        'users',
        'help',
        'version',
        'all',
        'thread',
        'threads',
        'threads-only',
        'catalog-only',
        'verify-catalogue',
        'assets',
        'retry',
        'verbose',
        'refresh',
      ].map((k) => [k, { type: 'boolean' }]),
    ]),
  });
  outputOptions = v;
  outputCommand = p[0];
  outputSub = p[1];
  if (v.format !== undefined && !['json', 'jsonl'].includes(v.format))
    throw new UsageError('INVALID_FORMAT', { hint: 'Use --format json or --format jsonl.' });
  const command = p[0],
    sub = p[1];
  if (command && !['version', 'schema', 'help'].includes(command) && !v.help && !v.version)
    validateInvocation(p, v);
  if (command === 'version' || v.version) {
    outputCommand = 'version';
    await output({
      version: JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version,
    });
  } else if (!command || command === 'schema' || command === 'help' || v.help) {
    outputCommand = 'help';
    await output(schema);
  } else if (
    ['auth', 'auth-check', 'live-chats', 'live-history', 'live-threads'].includes(command)
  ) {
    const { networkCommand } = await import('./net/commands.mjs');
    await output(await networkCommand(command, p.slice(1), { ...v, signal: abort.signal }));
  } else {
    const { Store } = await import('./storage/store.mjs');
    const db =
      v.db ??
      join(
        process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'),
        'express-client',
        'history.sqlite',
      );
    if (
      ['sync', 'metadata'].includes(command) &&
      !v.all &&
      !v.chat &&
      !v.chats &&
      !v.types &&
      !v.exclude &&
      !v['catalog-only']
    )
      throw new ExpressError('SYNC_SCOPE_REQUIRED');
    if (command === 'search' && !sub?.trim()) throw new ExpressError('SEARCH_QUERY_REQUIRED');
    if (['threads', 'message', 'versions', 'reactions', 'attachments'].includes(command) && !v.chat)
      throw new ExpressError('CHAT_ID_REQUIRED');
    if (['message', 'versions', 'reactions', 'attachments'].includes(command) && !v.id)
      throw new ExpressError('MESSAGE_ID_REQUIRED');
    if (
      v['threads-only'] &&
      (command !== 'sync' || v.mode !== 'incremental' || v['catalog-only'])
    ) {
      throw new ExpressError('THREADS_ONLY_REQUIRES_INCREMENTAL_SYNC');
    }
    if (['messages', 'recent', 'search'].includes(command)) number(v.limit, 50, 1, 500);
    if (['messages', 'recent', 'search'].includes(command)) queryRange(command, v);
    const multiple = v.chats !== undefined || v.types !== undefined || v.exclude !== undefined;
    const selectable = [
      'resolve',
      'recent',
      'messages',
      'search',
      'sync',
      'metadata',
      'threads',
      'message',
      'versions',
      'reactions',
      'attachments',
      'coverage',
      'export',
      'files',
      'chat',
    ];
    if (multiple && !['resolve', 'recent', 'messages', 'search', 'sync'].includes(command))
      throw new ExpressError('CHAT_SELECTION_NOT_SUPPORTED');
    if (multiple && command === 'sync' && (v.mode !== 'incremental' || v['catalog-only']))
      throw new ExpressError('CHAT_SELECTION_REQUIRES_INCREMENTAL_SYNC');
    if (v.all && (v.chat !== undefined || v.chats !== undefined || v.types !== undefined))
      throw new ExpressError('CONFLICTING_CHAT_SELECTORS');
    let selection = null;
    if (
      selectable.includes(command) &&
      (v.chat !== undefined || multiple || command === 'resolve')
    ) {
      if (!existsSync(db)) throw new ExpressError('DATABASE_NOT_INITIALIZED');
      const local = new Store(db, { readOnly: true });
      try {
        selection = resolveSelection(local, v);
        if (
          ['metadata', 'threads', 'chat'].includes(command) &&
          selection.matches.some((match) => local.getEntity('thread', match.id))
        )
          throw new UsageError('PARENT_CHAT_REQUIRED', { command });
      } finally {
        local.close();
      }
      if (v.chat !== undefined) v.chat = selection.matches[0].id;
    }
    const profileFilters = {};
    if (
      ['messages', 'recent', 'search'].includes(command) &&
      (v.author !== undefined || v.mentioned !== undefined)
    ) {
      const local = new Store(db, { readOnly: true });
      try {
        for (const key of ['author', 'mentioned']) {
          if (v[key] === undefined) continue;
          profileFilters[key] = resolveProfile(local, v[key]);
          v[key] = profileFilters[key].id;
        }
      } finally {
        local.close();
      }
    }
    const outbound = command === 'draft' && ['prepare', 'send', 'check'].includes(sub);
    const network =
      (['recent', 'reactions'].includes(command) && !!v.refresh) ||
      outbound ||
      ['sync', 'metadata', 'retry-gaps', 'retry-aux', 'reconcile'].includes(command) ||
      (command === 'assets' && sub === 'fetch') ||
      (command === 'stickers' && sub === 'sync') ||
      (command === 'files' && sub === 'sync') ||
      (command === 'polls' && sub === 'sync');
    const write =
      network ||
      ['reindex', 'backup'].includes(command) ||
      (command === 'draft' &&
        ['create', 'rewrite', 'discard', 'archive', 'approve'].includes(sub)) ||
      (command === 'assets' && ['verify', 'discover', 'relocate'].includes(sub));
    if (!existsSync(db) && !network) {
      if (command === 'status') {
        await output({ initialized: false, next: 'sync --all --pages 1' });
        process.exit(0);
      }
      throw new ExpressError('DATABASE_NOT_INITIALIZED');
    }
    if (write) {
      const { defaultSessionPath, loadSession, lockSession } = await import('./net/session.mjs');
      const file = v.session ?? defaultSessionPath();
      const { openVault } = await import('./storage/vault.mjs');
      vault = openVault(v['vault-key'] ?? join(dirname(file), 'archive.key'), {
        create: network && !existsSync(db),
      });
      if (network) {
        const lockStarted = performance.now();
        release = await lockSession(file, { signal: abort.signal });
        runtime.sessionLockMs = Math.round(performance.now() - lockStarted);
        const connectStarted = performance.now();
        const { ArchiveReader } = await import('./net/archive-reader.mjs');
        const Reader = outbound ? (await import('./net/writer.mjs')).Writer : ArchiveReader;
        reader = new Reader(await loadSession(file), { signal: abort.signal });
        await reader.connect();
        runtime.connectionMs = Math.round(performance.now() - connectStarted);
      }
      const storeStarted = performance.now();
      store = new Store(db, { vault, account: reader?.account });
      runtime.storeOpenMs = Math.round(performance.now() - storeStarted);
    } else store = new Store(db, { readOnly: true });
    const annotationsFile = db + '.known-unreadable.json';
    const annotations = existsSync(annotationsFile)
      ? JSON.parse(readFileSync(annotationsFile, 'utf8')).entries
      : [];
    if (!Array.isArray(annotations)) throw new ExpressError('INVALID_GAP_ANNOTATIONS');
    const limit = number(v.limit, 50, 1, 100000),
      offset = number(v.offset, 0, 0),
      media = v['media-dir'] ?? join(dirname(resolve(db)), 'media');
    let result;
    const paginated =
      ['chats', 'threads', 'gaps'].includes(command) ||
      (['profiles', 'objects'].includes(command) && !v.id) ||
      (['files', 'stickers', 'assets', 'polls'].includes(command) && sub === 'list' && !v.id);
    const listLimit = limit + (paginated ? 1 : 0);
    const progress = (value) => console.error(JSON.stringify({ event: 'progress', ...value }));
    switch (command) {
      case 'resolve':
        result = { ids: selectionIds(store, selection), ...selection };
        break;
      case 'sync': {
        if (!v.all && !selection && !v.chat && !v['catalog-only'])
          throw new ExpressError('SYNC_SCOPE_REQUIRED');
        const mode = v.mode ?? 'backfill';
        if (!['backfill', 'refresh', 'incremental'].includes(mode))
          throw new ExpressError('INVALID_SYNC_MODE');
        if (mode === 'incremental') {
          if (v.assets) throw new ExpressError('INCREMENTAL_METADATA_ONLY');
          const { incrementalSync } = await import('./incremental.mjs');
          result = await incrementalSync(store, reader, {
            chatIds: v.chat ? [v.chat] : null,
            selection,
            maxPages: number(v.pages, 100000),
            maxThreadPages: number(v['thread-pages'], 100000),
            pageSize: number(v['page-size'], 100, 1, 100),
            verifyCatalogue: !!v['verify-catalogue'],
            threads: !!v.threads,
            threadsOnly: !!v['threads-only'],
            progress,
            signal: abort.signal,
            concurrency: number(v.concurrency, 4, 1, 8),
          });
          break;
        }
        const { Synchronizer } = await import('./sync.mjs');
        const sync = new Synchronizer(store, reader, { progress, signal: abort.signal });
        result = v['catalog-only']
          ? { chats: (await sync.catalogue()).length }
          : await sync.run({
              chatIds: v.chat ? [v.chat] : null,
              maxPages: number(v.pages, 10),
              pageSize: number(v['page-size'], 50, 1, 100),
              threads: !!v.threads,
              maxThreadPages: number(v['thread-pages'], 10),
              maxThreads: number(v['max-threads'], 100),
              mode,
            });
        result.scope = {
          chatHistory: !v['catalog-only'],
          threadHistory: v.threads ? 'included' : 'not_requested',
          requestedIds: v.chat ? [v.chat] : null,
        };
        if (v.assets) {
          const { fetchAssets } = await import('./assets.mjs');
          result.assets = await fetchAssets(store, reader, media, {
            limit: number(v['asset-limit'], 100),
            maxBytes: number(v['max-file-bytes'], 64 * 1024 * 1024, 1, 1024 * 1024 * 1024),
            progress,
          });
        }
        break;
      }
      case 'retry-aux': {
        const { Synchronizer } = await import('./sync.mjs');
        result = await new Synchronizer(store, reader, { signal: abort.signal }).retryAuxiliary({
          limit,
        });
        break;
      }
      case 'retry-gaps': {
        const { Synchronizer } = await import('./sync.mjs');
        result = await new Synchronizer(store, reader).retryGaps({
          limit,
          knownUnreadable: annotations,
        });
        store.reindex();
        break;
      }
      case 'metadata': {
        const { Synchronizer } = await import('./sync.mjs');
        result = await new Synchronizer(store, reader, { progress, signal: abort.signal }).metadata(
          v.chat ? [v.chat] : null,
        );
        break;
      }
      case 'objects': {
        if (!v.kind) throw new ExpressError('ENTITY_KIND_REQUIRED');
        result = v.id ? store.getEntity(v.kind, v.id) : store.entities(v.kind, listLimit, offset);
        break;
      }
      case 'export': {
        const { exportCache } = await import('./export.mjs');
        result = await exportCache(store, sub, { chat: v.chat ?? null });
        break;
      }
      case 'reconcile': {
        const { reconcile } = await import('./reconcile.mjs');
        result = await reconcile(store, reader);
        break;
      }
      case 'status': {
        result = store.status();
        result.knownUnreadable = store.db
          .prepare('SELECT chat_id,id,reason FROM gaps WHERE resolved_at IS NULL')
          .all()
          .filter((g) =>
            annotations.some(
              (k) =>
                k.status === 'known_unreadable' &&
                k.verification === 'web_client_confirmed' &&
                k.chatId === g.chat_id &&
                k.messageId === g.id &&
                k.reason === g.reason,
            ),
          ).length;
        result.unexplainedGaps = result.unresolvedGaps - result.knownUnreadable;
        if (!v.verbose) {
          result.streamStates = result.sync.reduce((a, s) => {
            a[s.status] = (a[s.status] ?? 0) + 1;
            return a;
          }, {});
          delete result.sync;
          delete result.unresolvedGaps;
          delete result.knownUnreadable;
          delete result.unexplainedGaps;
        }
        break;
      }
      case 'coverage':
        result = v.chat
          ? store.status().sync.filter((s) => s.scope === v.chat)
          : store.status().sync;
        break;
      case 'chats':
        result = store.entities('chat', listLimit, offset);
        break;
      case 'chat':
        result = store.getEntity('chat', v.id ?? v.chat);
        break;
      case 'profiles':
        result = v.id
          ? store.getEntity('profile', v.id)
          : sub !== undefined
            ? findProfiles(store, sub, listLimit, offset)
            : store.entities('profile', listLimit, offset);
        break;
      case 'threads':
        result = store.db
          .prepare(
            "SELECT id,json,observed_at FROM entities WHERE kind='thread' AND json_extract(json,'$.parent_chat_id')=? ORDER BY id LIMIT ? OFFSET ?",
          )
          .all(v.chat, listLimit, offset)
          .map((r) => ({ ...r, json: JSON.parse(r.json) }));
        break;
      case 'recent':
      case 'messages':
      case 'search': {
        const { queryMessages } = await import('./queries.mjs');
        const refresh =
          command === 'recent' && v.refresh
            ? async () => {
                const { incrementalSync } = await import('./incremental.mjs');
                return incrementalSync(store, reader, {
                  threads: !!v.threads,
                  chatIds: v.chat ? [v.chat] : null,
                  selection,
                  maxPages: number(v.pages, 100000),
                  maxThreadPages: number(v['thread-pages'], 100000),
                  pageSize: number(v['page-size'], 100, 1, 100),
                  concurrency: number(v.concurrency, 4, 1, 8),
                  progress,
                  signal: abort.signal,
                });
              }
            : undefined;
        result = await queryMessages(
          store,
          command,
          { ...v, selection, limit, offset, query: sub },
          { refresh },
        );
        if (Object.keys(profileFilters).length) result.filters = profileFilters;
        break;
      }
      case 'message': {
        const row = store.db
          .prepare('SELECT * FROM messages WHERE chat_id=? AND id=?')
          .get(v.chat, v.id);
        result = row ? { ...row, json: JSON.parse(row.json) } : null;
        break;
      }
      case 'versions':
        result = store.db
          .prepare(
            'SELECT hash,json,observed_at FROM revisions WHERE chat_id=? AND id=? ORDER BY observed_at',
          )
          .all(v.chat, v.id)
          .map((r) => ({ ...r, json: JSON.parse(r.json) }));
        break;
      case 'reactions': {
        if (v.refresh) {
          const { Synchronizer } = await import('./sync.mjs');
          await new Synchronizer(store, reader, { signal: abort.signal }).reactions(
            v.chat,
            [v.id],
            { users: !!v.users },
          );
        }
        result = {
          info: store.getEntity('reactions', JSON.stringify([v.chat, v.id])),
          users: store.db
            .prepare(
              "SELECT json,observed_at FROM entities WHERE kind='reaction_users' AND json_extract(id,'$[0]')=? AND json_extract(id,'$[1]')=?",
            )
            .all(v.chat, v.id)
            .map((r) => ({ ...JSON.parse(r.json), observedAt: r.observed_at })),
        };
        if (v.refresh && v.users) {
          result.errors = result.users
            .filter((u) => !['exhausted', 'not_present'].includes(u.status))
            .map((u) => ({ emoji: u.reaction, error: u.status }));
          result.failed = result.errors.length;
        }
        break;
      }
      case 'attachments':
        result = store.db
          .prepare(
            "SELECT a.*,l.role FROM assets a JOIN asset_links l ON l.asset_id=a.id WHERE l.owner_kind='message' AND l.owner_id=? ORDER BY a.id",
          )
          .all(JSON.stringify([v.chat, v.id]))
          .map((r) => ({ ...r, json: JSON.parse(r.json) }));
        break;
      case 'asset': {
        if (!v.id) throw new ExpressError('ASSET_ID_REQUIRED');
        const row = store.db.prepare('SELECT * FROM assets WHERE id=?').get(v.id);
        result = row
          ? {
              ...row,
              json: JSON.parse(row.json),
              owners: store.db
                .prepare('SELECT owner_kind,owner_id,role FROM asset_links WHERE asset_id=?')
                .all(v.id),
            }
          : null;
        break;
      }
      case 'gaps':
        result = store.db
          .prepare(
            'SELECT * FROM gaps WHERE resolved_at IS NULL ORDER BY last_attempt LIMIT ? OFFSET ?',
          )
          .all(listLimit, offset);
        break;
      case 'assets': {
        const { fetchAssets, verifyAssets, discoverAssets, relocateAssets } = await import(
          './assets.mjs'
        );
        if (sub === 'fetch')
          result = await fetchAssets(store, reader, media, {
            limit,
            kind: v.kind ?? null,
            assetId: v.id ?? null,
            retry: !!v.retry,
            maxBytes: number(v['max-file-bytes'], 64 * 1024 * 1024, 1, 1024 * 1024 * 1024),
            progress,
          });
        else if (sub === 'verify') result = await verifyAssets(store);
        else if (sub === 'discover') result = discoverAssets(store);
        else if (sub === 'relocate') {
          if (!v['media-dir']) throw new ExpressError('MEDIA_DIRECTORY_REQUIRED');
          result = await relocateAssets(store, media);
        } else if (sub === 'list')
          result = store.db
            .prepare(
              'SELECT id,kind,name,mime,size,status,reason,hash,path FROM assets WHERE (? IS NULL OR kind=?) ORDER BY rowid LIMIT ? OFFSET ?',
            )
            .all(v.kind ?? null, v.kind ?? null, listLimit, offset);
        else throw new ExpressError('UNKNOWN_ASSETS_COMMAND');
        break;
      }
      case 'polls': {
        if (sub === 'sync') {
          const { syncPolls } = await import('./polls.mjs');
          result = await syncPolls(store, reader, {
            pollId: v.id ?? null,
            chatId: v.chat ?? null,
            maxPages: number(v.pages, 10),
          });
        } else if (sub === 'list')
          result = v.id
            ? {
                poll: store.getEntity('poll', v.id),
                voters: store.db
                  .prepare(
                    "SELECT id,json FROM entities WHERE kind='poll_voters' AND json_extract(id,'$[0]')=?",
                  )
                  .all(v.id)
                  .map((r) => ({ ...r, json: JSON.parse(r.json) })),
              }
            : store.entities('poll', listLimit, offset);
        else throw new ExpressError('UNKNOWN_POLLS_COMMAND');
        break;
      }
      case 'files': {
        if (!v.chat) throw new ExpressError('CHAT_ID_REQUIRED');
        if (sub === 'sync') {
          const mode = v.mode ?? 'backfill';
          if (!['backfill', 'refresh'].includes(mode)) throw new ExpressError('INVALID_SYNC_MODE');
          const { syncFiles } = await import('./files.mjs');
          result = await syncFiles(store, reader, v.chat, {
            mode,
            maxPages: number(v.pages, 10),
            progress,
          });
        } else if (sub === 'list')
          result = store.db
            .prepare(
              "SELECT id,json,observed_at FROM entities WHERE kind='file' AND json_extract(id,'$[0]')=? ORDER BY id LIMIT ? OFFSET ?",
            )
            .all(v.chat, listLimit, offset)
            .map((r) => ({ ...r, json: JSON.parse(r.json) }));
        else throw new ExpressError('UNKNOWN_FILES_COMMAND');
        break;
      }
      case 'stickers': {
        if (sub === 'sync') {
          const { syncStickers } = await import('./stickers.mjs');
          result = await syncStickers(store, reader);
        } else if (sub === 'list') result = store.entities('sticker_pack', listLimit, offset);
        else throw new ExpressError('UNKNOWN_STICKERS_COMMAND');
        break;
      }
      case 'reindex': {
        let total = 0,
          r;
        do {
          r = store.reindex();
          total += r.indexed;
        } while (r.pending);
        result = { indexed: total, pending: 0 };
        break;
      }
      case 'backup':
        result = store.backup(sub);
        break;
      case 'doctor':
        result = {
          integrity: store.db.prepare('PRAGMA quick_check').get(),
          status: store.status(),
        };
        break;
      case 'draft': {
        const outbox = await import('./outbox.mjs');
        if (sub === 'list')
          result = store.db
            .prepare(
              "SELECT id,revision,status,updated_at FROM drafts WHERE ? OR NOT EXISTS(SELECT 1 FROM entities WHERE kind='outbox_archive' AND entities.id=drafts.id) ORDER BY updated_at DESC",
            )
            .all(v.all ? 1 : 0);
        else if (sub === 'show') {
          const d = outbox.getDraft(store, v.id);
          result = {
            id: d.id,
            revision: d.revision,
            status: d.status,
            hash: d.hash,
            ...d.data,
            delivery: store.getEntity('outbox_attempt', d.id)?.data ?? null,
            archive: store.getEntity('outbox_archive', d.id)?.data ?? null,
          };
        } else if (sub === 'archive') result = outbox.archiveDraft(store, v.id, v.hash);
        else if (sub === 'discard') result = outbox.discardDraft(store, v.id);
        else if (sub === 'approve') result = outbox.approveDraft(store, v.id, v.hash);
        else if (sub === 'prepare') result = await outbox.prepareDraft(store, reader, v.id);
        else if (sub === 'send') result = await outbox.sendDraft(store, reader, v.id);
        else if (sub === 'check') result = await outbox.checkDraft(store, reader, v.id);
        else if (['create', 'rewrite'].includes(sub))
          result = outbox.saveDraft(store, {
            id: sub === 'rewrite' ? required(v.id) : undefined,
            chatId: v.chat,
            action: v.action,
            body: v['body-file'] ? readFileSync(v['body-file'], 'utf8') : undefined,
            replyId: v['reply-to'],
            emoji: v.emoji,
            targetId: v.target,
            thread: !!v.thread,
          });
        else throw new ExpressError('UNKNOWN_DRAFT_COMMAND');
        break;
      }
      default:
        throw new ExpressError('UNKNOWN_COMMAND');
    }
    if (paginated && Array.isArray(result)) {
      const hasMore = result.length > limit;
      result = {
        items: result.slice(0, limit),
        page: { limit, offset, hasMore, next: hasMore ? { limit, offset: offset + limit } : null },
      };
    }
    if (abort.signal.aborted) throw new ExpressError('CANCELLED');
    if (command === 'recent' && v.refresh)
      result.runtime = { ...runtime, untilOutputMs: Math.round(performance.now() - cliStarted) };
    await output(result, selection ? { ...selection, ids: selectionIds(store, selection) } : null);
    if (
      result?.newMessageErrors?.count > 0 ||
      result?.sync?.newMessageErrors?.count > 0 ||
      result?.sync?.failed > 0 ||
      result?.failed > 0 ||
      result?.results?.some((r) => r.error || r.status === 'error' || r.status === 'bounded') ||
      (command === 'retry-gaps' && result.resolved < result.attempted)
    )
      process.exitCode = 3;
  }
} catch (e) {
  const details = e instanceof SelectionError || e instanceof UsageError ? e.details : {};
  const error = errorResponse(e);
  await writeOutput(process.stdout, [
    {
      schemaVersion: 3,
      ...(outputOptions.format === 'jsonl' ? { type: 'error' } : {}),
      ...error,
      code: error.error,
      message: error.message ?? error.error.replaceAll('_', ' ').toLowerCase(),
      hint: error.hint ?? 'Check the command and its options with express-cli --help.',
      ...details,
    },
  ]);
  process.exitCode = 2;
} finally {
  reader?.close();
  store?.close();
  vault?.destroy();
  await release?.();
}
