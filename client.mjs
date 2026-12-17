import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateInvocation } from './cli-contract.mjs';
import { ExpressError } from './net/errors.mjs';
const execute = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const forbidden = new Set([
  'db',
  'session',
  'vault-key',
  'media-dir',
  'body-file',
  'qr-file',
  'format',
]);
const available = new Set([
  'resolve',
  'recent',
  'messages',
  'search',
  'sync',
  'metadata',
  'status',
  'coverage',
  'chats',
  'chat',
  'profiles',
  'threads',
  'message',
  'versions',
  'reactions',
  'attachments',
  'asset',
  'gaps',
  'retry-gaps',
  'retry-aux',
  'objects',
  'reconcile',
  'reindex',
  'doctor',
  'auth-check',
  'live-chats',
  'live-history',
  'live-threads',
  'assets list',
  'assets fetch',
  'assets verify',
  'assets discover',
  'stickers list',
  'stickers sync',
  'polls list',
  'polls sync',
  'files list',
  'files sync',
  'auth status',
  'draft list',
  'draft show',
  'draft discard',
  'draft archive',
  'draft approve',
  'draft prepare',
  'draft send',
  'draft check',
]);
export function validateRequest(command, options = {}) {
  if (!Array.isArray(command) || !command.length || command.some((x) => typeof x !== 'string'))
    throw new ExpressError('INVALID_API_COMMAND');
  const key = command.slice(0, 2).join(' ');
  if (!available.has(key) && !available.has(command[0]))
    throw new ExpressError('API_COMMAND_NOT_ALLOWED');
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new ExpressError('INVALID_API_OPTIONS');
  for (const [k, v] of Object.entries(options)) {
    if (forbidden.has(k) || !/^[a-z][a-z-]*$/.test(k))
      throw new ExpressError('API_OPTION_NOT_ALLOWED');
    if (
      !['string', 'number', 'boolean'].includes(typeof v) ||
      (typeof v === 'number' && !Number.isFinite(v))
    )
      throw new ExpressError('INVALID_API_OPTIONS');
  }
  validateInvocation(command, normalize(options));
}
const normalize = (options) =>
  Object.fromEntries(
    Object.entries(options).map(([k, v]) => [k, typeof v === 'number' ? String(v) : v]),
  );
const argv = (options) =>
  Object.entries(options).flatMap(([k, v]) =>
    typeof v === 'boolean' ? (v ? [`--${k}`] : []) : [`--${k}=${v}`],
  );

// Each call uses the existing finite CLI, including its account binding,
// session lock, transaction boundaries and parseable error contract. No shell.
export class ExpressClient {
  constructor({ db, session, vaultKey, mediaDir, config, timeout = 120000 } = {}) {
    this.paths = { db, session, 'vault-key': vaultKey, 'media-dir': mediaDir };
    this.config = config;
    this.timeout = timeout;
  }
  async #run(command, options = {}) {
    const paths = Object.fromEntries(Object.entries(this.paths).filter(([, v]) => v !== undefined));
    const args = [cli, ...command, ...argv(paths), ...argv(options)];
    try {
      const { stdout } = await execute(process.execPath, args, {
        env: { ...process.env, ...(this.config ? { EXPRESS_CONFIG: this.config } : {}) },
        timeout: this.timeout,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
      });
      return JSON.parse(stdout);
    } catch (e) {
      if (typeof e.stdout === 'string') {
        try {
          const result = JSON.parse(e.stdout);
          if (result.schemaVersion) return result;
        } catch {}
      }
      throw new ExpressError(e.killed ? 'COMMAND_TIMEOUT' : 'COMMAND_FAILED');
    }
  }
  request(command, options = {}) {
    validateRequest(command, options);
    return this.#run(command, normalize(options));
  }
  async createDraft(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new ExpressError('INVALID_DRAFT');
    const names = {
      chatId: 'chat',
      action: 'action',
      targetId: 'target',
      emoji: 'emoji',
      replyId: 'reply-to',
      thread: 'thread',
    };
    for (const k of Object.keys(data))
      if (k !== 'body' && !Object.hasOwn(names, k)) throw new ExpressError('INVALID_DRAFT_FIELD');
    if (data.body !== undefined && typeof data.body !== 'string')
      throw new ExpressError('INVALID_DRAFT');
    const options = Object.fromEntries(
      Object.entries(names)
        .filter(([k]) => data[k] !== undefined)
        .map(([k, v]) => [v, data[k]]),
    );
    for (const [k, v] of Object.entries(options))
      if ((k === 'thread' && typeof v !== 'boolean') || (k !== 'thread' && typeof v !== 'string'))
        throw new ExpressError('INVALID_DRAFT');
    validateInvocation(['draft', 'create'], options);
    let dir;
    try {
      if (data.body !== undefined) {
        dir = await mkdtemp(join(tmpdir(), 'express-draft-'));
        options['body-file'] = join(dir, 'body.txt');
        await writeFile(options['body-file'], data.body, { mode: 0o600 });
      }
      return await this.#run(['draft', 'create'], options);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
  approveDraft(id, hash) {
    return this.request(['draft', 'approve'], { id, hash });
  }
  sendDraft(id) {
    return this.request(['draft', 'send'], { id });
  }
}
