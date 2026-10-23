import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateInvocation } from '../cli-contract.mjs';

test('irrelevant flags and extra positionals fail instead of silently widening or changing scope', () => {
  for (const [args, options] of [
    [['messages'], { refresh: true }],
    [['status'], { chat: 'a' }],
    [['draft', 'send'], { id: 'd', chat: 'a' }],
    [['live-history'], { chat: 'a', types: 'personal' }],
    [['recent', 'unused'], {}],
    [['search', 'one', 'two'], {}],
    [['resolve'], { threads: true }],
    [['files', 'sync'], { chat: 'a', threads: true }],
  ])
    assert.throws(
      () => validateInvocation(args, options),
      (e) => ['OPTION_NOT_SUPPORTED', 'UNEXPECTED_ARGUMENT'].includes(e.code),
    );
});
test('ignored mode-dependent options and invalid numbers are rejected before I/O', () => {
  for (const options of [
    { all: true, mode: 'nonsense' },
    { all: true, mode: 'incremental', 'max-threads': '1' },
    { all: true, 'catalog-only': true, chat: 'a' },
    { all: true, 'verify-catalogue': true },
    { all: true, pages: '0' },
    { all: true, 'page-size': '101' },
    { all: true, mode: 'incremental', concurrency: '9' },
    { all: true, 'asset-limit': '5' },
  ])
    assert.throws(() => validateInvocation(['sync'], options));
  assert.throws(() => validateInvocation(['recent'], { concurrency: '4' }), {
    code: 'OPTION_REQUIRES_REFRESH',
  });
});
test('valid intuitive local and refresh commands retain their intended flags', () => {
  for (const [args, options] of [
    [['recent'], { chat: 'a', threads: true }],
    [['recent'], { refresh: true, types: 'personal', exclude: 'a' }],
    [['sync'], { chat: 'a', mode: 'incremental', 'threads-only': true }],
    [['auth', 'login'], { 'qr-file': '/tmp/qr.png' }],
    [['draft', 'send'], { id: 'd' }],
  ])
    assert.doesNotThrow(() => validateInvocation(args, options));
});
