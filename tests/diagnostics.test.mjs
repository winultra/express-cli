import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { errorResponse } from '../diagnostics.mjs';
import { ExpressError } from '../net/errors.mjs';
import { lockSession } from '../net/session.mjs';

test('SQLite errors preserve native codes without pretending to know the OS cause', () => {
  const r = errorResponse(
    Object.assign(new Error('secret-path token=secret'), { code: 'ERR_SQLITE_ERROR', errcode: 14 }),
  );
  assert.equal(r.error, 'DATABASE_OPEN_FAILED');
  assert.equal(r.cause.sqliteCode, 14);
  assert.match(r.hint, /WAL\/SHM/);
  assert.match(r.hint, /request approved access/);
  assert.doesNotMatch(JSON.stringify(r), /secret/);
  const extended = errorResponse(
    Object.assign(new Error(), { code: 'ERR_SQLITE_ERROR', errcode: 14 + 256 }),
  );
  assert.equal(extended.error, 'DATABASE_OPEN_FAILED');
  assert.equal(extended.cause.sqliteCode, 270);
  for (const [n, code] of [
    [5, 'DATABASE_BUSY'],
    [8, 'DATABASE_READ_ONLY'],
    [11, 'DATABASE_CORRUPT'],
    [26, 'DATABASE_INVALID'],
  ])
    assert.equal(
      errorResponse(Object.assign(new Error(), { code: 'ERR_SQLITE_ERROR', errcode: n })).error,
      code,
    );
});
test('lock access failure and a busy session give different recovery instructions', () => {
  const r = errorResponse(
    new ExpressError('SESSION_LOCK_FAILED', {
      cause: Object.assign(new Error('secret'), { code: 'EACCES' }),
    }),
  );
  assert.equal(r.cause.code, 'EACCES');
  assert.match(r.message, /create or write/);
  assert.match(r.hint, /sandbox/);
  const busy = errorResponse(new ExpressError('SESSION_BUSY'));
  assert.match(busy.hint, /Wait/);
  assert.doesNotMatch(busy.hint, /permissions/);
  assert.equal(busy.cause, undefined);
});
test('unknown errors remain sanitized and known operation codes remain stable', () => {
  const r = errorResponse(
    Object.assign(new Error('token=secret'), { code: 'token=secret', body: 'private message' }),
  );
  assert.equal(r.error, 'OPERATION_FAILED');
  assert.doesNotMatch(JSON.stringify(r), /secret|private message/);
  assert.deepEqual(errorResponse(new ExpressError('CHAT_NOT_FOUND')), { error: 'CHAT_NOT_FOUND' });
});
test('session lock retains the filesystem cause', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'express-error-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(lockSession(join(dir, 'x'.repeat(300))), (e) => {
    assert.equal(e.code, 'SESSION_LOCK_FAILED');
    assert.equal(e.cause.code, 'ENAMETOOLONG');
    assert.equal(errorResponse(e).cause.code, 'ENAMETOOLONG');
    return true;
  });
});
test('CLI reports invalid SQLite files with an actionable English error', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'express-invalid-db-')),
    file = join(dir, 'cache');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, 'secret non-database content '.repeat(200));
  const r = spawnSync(process.execPath, ['cli.mjs', 'messages', '--db', file], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 2);
  const error = JSON.parse(r.stdout.split('\n').find((line) => line.startsWith('{')));
  assert.equal(error.error, 'DATABASE_INVALID');
  assert.equal(error.cause.sqliteCode, 26);
  assert.match(error.hint, /Verify --db/);
  assert.doesNotMatch(JSON.stringify(error), /secret/);
});
