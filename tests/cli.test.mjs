import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from '../storage/store.mjs';
import { Vault } from '../storage/vault.mjs';
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
test('CLI cache queries and draft list work without a session/vault; invalid scope is rejected before connecting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'express-cli-')),
    file = join(dir, 'cache.sqlite'),
    db = new Store(file, { vault: new Vault(randomBytes(32)), account: 'fixture' });
  db.tx(() =>
    db.putRecord(
      'c',
      {
        event: { sync_id: 'm' },
        body: { body: 'needle' },
        message: { at: 1000, text: 'needle', mentions: [{ userId: 'u' }] },
      },
      new Date().toISOString(),
    ),
  );
  db.entity('profile', 'u', { name: 'User' });
  db.reindex();
  db.close();
  try {
    const run = (args) =>
      spawnSync(
        process.execPath,
        [cli, '--db', file, '--session', join(dir, 'missing', 'session.json'), ...args],
        { encoding: 'utf8' },
      );
    const found = run(['search', 'needle', '--mentioned', 'u']);
    assert.equal(found.status, 0);
    assert.equal(JSON.parse(found.stdout).result.rows.length, 1);
    const byName = run(['messages', '--mentioned', 'User', '--since', '0', '--until', '2000']);
    assert.equal(byName.status, 0);
    assert.equal(JSON.parse(byName.stdout).result.rows.length, 1);
    assert.equal(JSON.parse(byName.stdout).result.filters.mentioned.id, 'u');
    const profiles = run(['profiles', 'user']);
    assert.equal(profiles.status, 0);
    assert.equal(JSON.parse(profiles.stdout).result.items[0].id, 'u');
    const missingProfile = run(['recent', '--refresh', '--author', 'Absent']);
    assert.equal(missingProfile.status, 2);
    assert.equal(JSON.parse(missingProfile.stdout).error, 'PROFILE_NOT_FOUND');
    const global = run(['messages', '--since', '0', '--until', '2000']);
    assert.equal(global.status, 0);
    assert.equal(JSON.parse(global.stdout).result.rows.length, 1);
    assert.equal(JSON.parse(global.stdout).actions, undefined);
    for (const format of ['json', 'jsonl']) {
      const navigation = run([
        'messages',
        '--since',
        '0',
        '--until',
        '2000',
        '--show-actions',
        '--format',
        format,
      ]);
      assert.equal(navigation.status, 0);
      const first = JSON.parse(navigation.stdout.trim().split('\n')[0]);
      assert.ok(first.actions.refresh);
      assert.ok(first.cache);
    }
    const recent = run(['recent', '--since', '1970-01-01T00:00:00Z', '--until', '2000']);
    assert.equal(recent.status, 0);
    assert.equal(JSON.parse(recent.stdout).result.rows.length, 1);
    const invalidPeriod = run(['recent', '--last', 'bogus']);
    assert.equal(invalidPeriod.status, 2);
    const drafts = run(['draft', 'list']);
    assert.equal(drafts.status, 0);
    assert.deepEqual(JSON.parse(drafts.stdout).result, []);
    const invalid = run(['sync']);
    assert.equal(invalid.status, 2);
    assert.equal(
      JSON.parse(invalid.stdout.split('\n').find((line) => line.startsWith('{'))).error,
      'SYNC_SCOPE_REQUIRED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('oversized recent page is rejected before any session access', () => {
  const r = spawnSync(
    process.execPath,
    [cli, 'recent', '--refresh', '--limit', '501', '--session', '/no/session.json'],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 2);
  assert.match(r.stdout, /INVALID_NUMERIC_OPTION/);
  assert.doesNotMatch(r.stdout, /LOGIN_REQUIRED|SESSION_DIRECTORY/);
});

test('recent names thread rows through their parent chat', () => {
  const dir = mkdtempSync(join(tmpdir(), 'express-thread-names-')),
    file = join(dir, 'cache.sqlite'),
    db = new Store(file, { vault: new Vault(randomBytes(32)), account: 'fixture' });
  db.tx(() => {
    db.entity('chat', 'parent', { name: 'Parent chat' });
    db.entity('thread', 'thread', { parent_chat_id: 'parent' });
    db.entity('profile', 'author', { name: 'Example author' });
    db.putRecord(
      'thread',
      {
        event: { sync_id: 'reply' },
        body: { body: 'Synthetic' },
        message: { at: 1000, text: 'Synthetic', authorId: 'author', parentChatId: 'parent' },
      },
      new Date().toISOString(),
    );
  });
  db.close();
  try {
    const r = spawnSync(
      process.execPath,
      [cli, '--db', file, 'recent', '--since', '0', '--until', '2000'],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    const row = JSON.parse(r.stdout).result.rows[0];
    assert.equal(row.chat.name, 'Parent chat');
    assert.equal(row.parentChatId, 'parent');
    assert.equal(row.author.name, 'Example author');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version works without opening the database or session', () => {
  const r = spawnSync(
    process.execPath,
    [cli, '--version', '--db', '/no/database', '--session', '/no/session'],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).result.version, '0.1.0');
});

test('normal status omits historical gaps; explicit diagnostics retain them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'express-status-')),
    file = join(dir, 'cache.sqlite');
  const db = new Store(file, { vault: new Vault(randomBytes(32)), account: 'fixture' });
  db.tx(() =>
    db.putRecord(
      'c',
      { event: { sync_id: 'old' }, error: 'MESSAGE_DECRYPT_FAILED' },
      new Date().toISOString(),
    ),
  );
  db.close();
  const run = (args) => {
    const r = spawnSync(process.execPath, [cli, '--db', file, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).result;
  };
  try {
    const normal = run(['status']);
    for (const key of ['unresolvedGaps', 'knownUnreadable', 'unexplainedGaps'])
      assert.equal(key in normal, false);
    assert.equal(run(['status', '--verbose']).unresolvedGaps, 1);
    assert.equal(run(['gaps']).items[0].id, 'old');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('thread options reject incompatible commands before accessing a session', () => {
  for (const args of [
    ['recent', '--refresh', '--threads-only'],
    ['sync', '--all', '--mode', 'refresh', '--threads-only'],
  ]) {
    const r = spawnSync(process.execPath, [cli, ...args, '--session', '/no/session.json'], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 2);
    assert.match(r.stdout, /OPTION_NOT_SUPPORTED|OPTION_REQUIRES_INCREMENTAL_SYNC/);
    assert.doesNotMatch(r.stdout, /LOGIN_REQUIRED/);
  }
});

test('CLI resolves names in JSON and rejects ambiguity before network access', () => {
  const dir = mkdtempSync(join(tmpdir(), 'express-select-')),
    file = join(dir, 'cache.sqlite');
  const db = new Store(file, { vault: new Vault(randomBytes(32)), account: 'fixture' });
  db.entity('chat', 'a', { name: 'Альфа', chat_type: 'group_chat' });
  db.entity('chat', 'b', { name: 'Альфа-2', chat_type: 'group_chat' });
  db.close();
  const run = (args) =>
    spawnSync(
      process.execPath,
      [cli, '--db', file, '--session', join(dir, 'missing', 'session.json'), ...args],
      { encoding: 'utf8' },
    );
  try {
    const r = run(['messages', '--chat', 'Альфа']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).selection.ids, ['a']);
    const ambiguous = run(['recent', '--refresh', '--chat', 'Альф']);
    assert.equal(ambiguous.status, 2);
    assert.match(ambiguous.stdout, /AMBIGUOUS_CHAT/);
    assert.doesNotMatch(ambiguous.stdout, /LOGIN_REQUIRED|SESSION_DIRECTORY/);
    const resolved = run(['resolve', '--types', 'personal']);
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.deepEqual(JSON.parse(resolved.stdout).result.ids, []);
    const unsupported = run(['draft', 'create', '--types', 'personal']);
    assert.match(unsupported.stdout, /OPTION_NOT_SUPPORTED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
