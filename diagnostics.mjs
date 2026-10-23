import { ExpressError } from './net/errors.mjs';

const filesystem = {
  EACCES: 'Permission denied.',
  EPERM: 'Operation not permitted.',
  ENOENT: 'File or directory not found.',
  ENOTDIR: 'A path component is not a directory.',
  EROFS: 'Read-only filesystem.',
  ENOSPC: 'No space left on device.',
  EMFILE: 'Too many open files.',
  ENFILE: 'System file handle limit reached.',
  EIO: 'Filesystem input/output error.',
  ENAMETOOLONG: 'File name or path is too long.',
  ELOOP: 'Symbolic link could not be followed safely.',
};
const sqlite = {
  5: ['DATABASE_BUSY', 'The local database is busy.'],
  6: ['DATABASE_BUSY', 'The local database is locked.'],
  8: ['DATABASE_READ_ONLY', 'SQLite cannot write to the local database or its auxiliary files.'],
  14: ['DATABASE_OPEN_FAILED', 'SQLite could not open the local database or its auxiliary files.'],
  11: ['DATABASE_CORRUPT', 'SQLite detected a malformed database.'],
  26: ['DATABASE_INVALID', 'The selected file is not a SQLite database.'],
};
const accessHint =
  'Check the configured path, filesystem permissions and sandbox restrictions. If an agent sandbox blocks the required files, request approved access to those files; do not change permissions blindly.';
const databaseHint =
  'Check --db and access to its parent directory, including SQLite WAL/SHM files. If an agent sandbox blocks access, request approved access to those files. Do not delete the database or its WAL/SHM files.';

// Never serialize arbitrary exception messages, stacks, paths or response bodies:
// they can contain credentials or message contents. Only known native codes cross this boundary.
export function errorResponse(error) {
  const native = error instanceof ExpressError ? error.cause : error;
  const sqliteCode =
    native?.code === 'ERR_SQLITE_ERROR' &&
    Number.isInteger(native.errcode) &&
    native.errcode >= 0 &&
    native.errcode <= 65535
      ? native.errcode
      : null;
  const database = sqliteCode === null ? null : sqlite[sqliteCode & 255];
  const fsMessage = Object.hasOwn(filesystem, native?.code ?? '') ? filesystem[native.code] : null;
  const code =
    error instanceof ExpressError
      ? error.code
      : typeof error?.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')
        ? error.code
        : (database?.[0] ?? (fsMessage ? 'FILESYSTEM_ERROR' : 'OPERATION_FAILED'));
  const result = { error: code };
  if (sqliteCode !== null)
    result.cause = {
      code: 'ERR_SQLITE_ERROR',
      sqliteCode,
      message: database?.[1] ?? 'SQLite reported an error.',
    };
  else if (fsMessage) result.cause = { code: native.code, message: fsMessage };

  if (
    [
      'AMBIGUOUS_PROFILE',
      'PROFILE_NOT_FOUND',
      'EMPTY_PROFILE_SELECTOR',
      'CONFLICTING_PROFILE_SELECTORS',
    ].includes(code)
  ) {
    result.message = {
      AMBIGUOUS_PROFILE: 'The name matches more than one user. No user was selected.',
      PROFILE_NOT_FOUND: 'No matching user was found in the local profile catalogue.',
      EMPTY_PROFILE_SELECTOR: 'A user selector must not be empty.',
      CONFLICTING_PROFILE_SELECTORS: 'Use either a name query or --id, not both.',
    }[code];
    result.hint =
      'Use express-cli profiles NAME to find users, then pass an exact ID or a unique name to --author or --mentioned. Profile lookup is local; no matches do not prove the user does not exist on the server.';
  } else if (code === 'SEARCH_QUERY_REQUIRED') {
    result.message = 'Search requires a non-empty literal phrase.';
    result.hint =
      'To list messages without a text query, use express-cli messages with --author, --mentioned, --chat or a time range. Do not use search with an empty string.';
  } else if (code === 'SESSION_LOCK_FAILED') {
    result.message = 'Could not create or write the local session lock file.';
    result.hint =
      native?.code === 'ENOSPC'
        ? "Free disk space and retry. Do not remove another process's session lock."
        : `${accessHint} This error does not mean another session is busy; do not delete an existing lock.`;
  } else if (code === 'SESSION_BUSY') {
    result.message = 'Another process still holds the session lock; the wait timed out.';
    result.hint =
      'Wait for the active Express operation to finish, then retry. Do not delete its lock or run concurrent writers.';
  } else if (['DATABASE_OPEN_FAILED', 'DATABASE_READ_ONLY'].includes(code)) {
    result.message = database?.[1] ?? Object.values(sqlite).find(([name]) => name === code)?.[1];
    result.hint = databaseHint;
  } else if (code === 'DATABASE_BUSY') {
    result.message = database?.[1] ?? Object.values(sqlite).find(([name]) => name === code)?.[1];
    result.hint =
      'Wait for the active database operation to finish. Do not start parallel writers or delete database files.';
  } else if (['DATABASE_CORRUPT', 'DATABASE_INVALID'].includes(code)) {
    result.message = database?.[1] ?? Object.values(sqlite).find(([name]) => name === code)?.[1];
    result.hint =
      'Verify --db points to the intended Express database. Preserve the existing files and investigate before restoring a known-good backup.';
  } else if (code === 'FILESYSTEM_ERROR') {
    result.message = fsMessage;
    result.hint =
      native.code === 'ENOSPC'
        ? 'Free disk space on the target filesystem and retry the local operation.'
        : accessHint;
  } else if (code === 'OPERATION_FAILED') {
    result.message = 'The operation failed with an unclassified error.';
    result.hint =
      'Report the command name and this error to the CLI maintainer without credentials or message contents. Do not assume the operation completed or blindly repeat an outgoing send.';
  }
  return result;
}
