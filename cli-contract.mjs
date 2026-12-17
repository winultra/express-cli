import { ExpressError } from './net/errors.mjs';

const scope = 'chat chats types exclude';
const query = `${scope} author mentioned kind last since until limit offset threads count`;
const commands = {
  resolve: `${scope} all`,
  recent: `${query} refresh pages thread-pages page-size concurrency`,
  messages: query,
  search: query,
  sync: `${scope} all pages page-size mode verify-catalogue threads threads-only thread-pages max-threads catalog-only assets asset-limit max-file-bytes concurrency`,
  metadata: 'all chat',
  status: 'verbose',
  coverage: 'chat',
  chats: 'limit offset',
  chat: 'id chat',
  profiles: 'id limit offset',
  threads: 'chat limit offset',
  message: 'chat id',
  versions: 'chat id',
  reactions: 'chat id refresh users',
  attachments: 'chat id',
  asset: 'id',
  gaps: 'limit offset',
  'retry-gaps': 'limit',
  'retry-aux': 'limit',
  objects: 'kind id limit offset',
  export: 'chat',
  reconcile: '',
  reindex: '',
  backup: '',
  doctor: '',
  'auth status': '',
  'auth login': 'qr-file app-version',
  'auth resume': '',
  'auth import-onyx': '',
  'auth-check': '',
  'live-chats': '',
  'live-history': 'chat cursor limit thread',
  'live-threads': 'chat',
  'assets list': 'kind limit',
  'assets fetch': 'kind id limit retry max-file-bytes',
  'assets verify': '',
  'assets discover': '',
  'assets relocate': '',
  'stickers list': 'limit offset',
  'stickers sync': '',
  'polls list': 'id limit offset',
  'polls sync': 'id chat pages',
  'files list': 'chat limit offset',
  'files sync': 'chat mode pages',
  'draft create': 'chat body-file reply-to emoji target thread action',
  'draft rewrite': 'id chat body-file reply-to emoji target thread action',
  'draft list': 'all',
  'draft show': 'id',
  'draft discard': 'id',
  'draft archive': 'id hash',
  'draft approve': 'id hash',
  'draft prepare': 'id',
  'draft send': 'id',
  'draft check': 'id',
};
const subcommands = new Set(['auth', 'assets', 'stickers', 'polls', 'files', 'draft']);
export class UsageError extends ExpressError {
  constructor(code, details = {}) {
    super(code);
    this.details = details;
  }
}

// One contract for all commands: reject ignored flags and extra arguments before I/O.
export function validateInvocation(positionals, options) {
  const [command, sub] = positionals;
  const key = subcommands.has(command) ? `${command} ${sub ?? ''}` : command;
  if (!Object.hasOwn(commands, key)) throw new UsageError('UNKNOWN_COMMAND', { command: key });
  const positionalCount =
    subcommands.has(command) || ['search', 'profiles', 'export', 'backup'].includes(command)
      ? 2
      : 1;
  if (positionals.length > positionalCount)
    throw new UsageError('UNEXPECTED_ARGUMENT', { argument: positionals[positionalCount] });
  if (command === 'profiles' && sub !== undefined) {
    if (!sub.trim()) throw new UsageError('EMPTY_PROFILE_SELECTOR');
    if (options.id !== undefined) throw new UsageError('CONFLICTING_PROFILE_SELECTORS');
  }
  const allowed = new Set(
    `db session vault-key media-dir verbose format show-actions ${commands[key]}`.split(' '),
  );
  for (const option of Object.keys(options))
    if (!allowed.has(option))
      throw new UsageError('OPTION_NOT_SUPPORTED', { command: key, option: `--${option}` });
  if (options.format !== undefined && !['json', 'jsonl'].includes(options.format))
    throw new UsageError('INVALID_FORMAT', { hint: 'Use --format json or --format jsonl.' });
  if (options.count && (options.limit !== undefined || options.offset !== undefined))
    throw new UsageError('COUNT_WITH_PAGINATION', {
      hint: '--count counts the entire selection; omit --limit and --offset.',
    });
  const fail = (code) => {
    throw new UsageError(code);
  };
  if (
    ['profiles', 'objects', 'polls'].includes(command) &&
    options.id &&
    (options.limit !== undefined || options.offset !== undefined)
  )
    fail('PAGINATION_WITH_SINGLE_ID');
  if (['export', 'backup'].includes(command) && !sub?.trim()) fail('OUTPUT_PATH_REQUIRED');
  if (command === 'objects' && !options.kind?.trim()) fail('ENTITY_KIND_REQUIRED');
  if (command === 'asset' && !options.id?.trim()) fail('ASSET_ID_REQUIRED');
  if (command === 'draft' && !['create', 'list'].includes(sub) && !options.id?.trim())
    fail('DRAFT_ID_REQUIRED');
  if (command === 'draft' && ['create', 'rewrite'].includes(sub) && !options.chat?.trim())
    fail('CHAT_ID_REQUIRED');
  if (
    command === 'files' &&
    sub === 'sync' &&
    options.mode &&
    !['backfill', 'refresh'].includes(options.mode)
  )
    fail('INVALID_SYNC_MODE');
  if (['live-history', 'live-threads', 'files'].includes(command) && !options.chat?.trim())
    fail('CHAT_ID_REQUIRED');
  if (command === 'chat' && !options.chat && !options.id) fail('CHAT_ID_REQUIRED');
  if (command === 'chat' && options.chat && options.id) fail('CONFLICTING_CHAT_SELECTORS');
  if (command === 'sync') {
    const mode = options.mode ?? 'backfill';
    if (!['backfill', 'refresh', 'incremental'].includes(mode)) fail('INVALID_SYNC_MODE');
    if (
      options['catalog-only'] &&
      [
        'chat',
        'chats',
        'types',
        'exclude',
        'mode',
        'pages',
        'page-size',
        'threads',
        'threads-only',
        'verify-catalogue',
        'thread-pages',
        'max-threads',
        'concurrency',
      ].some((k) => options[k] !== undefined)
    )
      fail('CATALOG_ONLY_OPTION_CONFLICT');
    if (
      mode !== 'incremental' &&
      ['types', 'chats', 'exclude', 'verify-catalogue', 'concurrency', 'threads-only'].some(
        (k) => options[k] !== undefined,
      )
    )
      fail('OPTION_REQUIRES_INCREMENTAL_SYNC');
    if (mode === 'incremental' && options['max-threads'] !== undefined)
      fail('OPTION_NOT_SUPPORTED_IN_INCREMENTAL');
    if (
      !options.threads &&
      mode !== 'incremental' &&
      ['thread-pages', 'max-threads'].some((k) => options[k] !== undefined)
    )
      fail('OPTION_REQUIRES_THREADS');
    if (mode === 'incremental' && options.assets) fail('INCREMENTAL_METADATA_ONLY');
    if (!options.assets && ['asset-limit', 'max-file-bytes'].some((k) => options[k] !== undefined))
      fail('OPTION_REQUIRES_ASSETS');
  }
  if (
    command === 'recent' &&
    !options.refresh &&
    ['pages', 'page-size', 'thread-pages', 'concurrency'].some((k) => options[k] !== undefined)
  )
    fail('OPTION_REQUIRES_REFRESH');
  if (
    ['sync', 'recent'].includes(command) &&
    options['thread-pages'] !== undefined &&
    !(options.threads || options['threads-only'] || options['verify-catalogue'])
  )
    fail('OPTION_REQUIRES_THREADS');
  for (const [option, min, max] of [
    [
      'limit',
      1,
      ['messages', 'search', 'recent'].includes(command)
        ? 500
        : command === 'live-history'
          ? 100
          : 100000,
    ],
    ['offset', 0, 100000],
    ['pages', 1, 100000],
    ['thread-pages', 1, 100000],
    ['page-size', 1, 100],
    ['max-threads', 1, 100000],
    ['concurrency', 1, 8],
    ['asset-limit', 1, 100000],
    ['max-file-bytes', 1, 1024 * 1024 * 1024],
  ]) {
    if (options[option] === undefined) continue;
    const value = Number(options[option]);
    if (!Number.isInteger(value) || value < min || value > max || !options[option].trim())
      throw new UsageError('INVALID_NUMERIC_OPTION', {
        option: `--${option}`,
        min,
        max,
        hint: `Use an integer from ${min} to ${max} for --${option}.`,
      });
  }
}
