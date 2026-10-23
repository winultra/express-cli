import { mkdir, open, rename, unlink, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ExpressError, required, origin } from './errors.mjs';
export const defaultSessionPath = () =>
  join(
    process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
    'express-client',
    'session.json',
  );
export function validateSession(s) {
  if (!s || s.version !== 1 || !['registered', 'ready'].includes(s.phase))
    throw new ExpressError('INVALID_SESSION');
  origin(s.server);
  required(s.token);
  required(s.accountId);
  required(s.deviceId);
  required(s.createdAt);
  required(s.e2e?.keyId);
  if (s.phase === 'registered') {
    required(s.appVersion);
    required(s.signing?.id);
    required(s.signing?.publicKey);
    required(s.signing?.privateKey);
    if (Buffer.from(s.signing.privateKey, 'base64').length !== 64)
      throw new ExpressError('INVALID_SESSION_KEY');
  }
  if (
    typeof s.e2e?.privateKey !== 'string' ||
    !/^[A-Za-z0-9+/]{43}=$/.test(s.e2e.privateKey) ||
    Buffer.from(s.e2e.privateKey, 'base64').length !== 32
  )
    throw new ExpressError('INVALID_SESSION_KEY');
  return s;
}
async function privateDir(file) {
  const dir = dirname(resolve(file));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new ExpressError('SESSION_DIRECTORY_NOT_PRIVATE');
  return dir;
}
export async function saveSession(file, session) {
  validateSession(session);
  const dir = await privateDir(file);
  const tmp = join(dir, `.session-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(JSON.stringify(session));
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmp, resolve(file));
    const dh = await open(dir, constants.O_RDONLY);
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } finally {
    await handle?.close();
    await unlink(tmp).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
  }
}
export async function loadSession(file) {
  let handle;
  try {
    await privateDir(file);
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid()) ||
      stat.size > 65536
    )
      throw new ExpressError('SESSION_FILE_NOT_PRIVATE');
    const raw = await handle.readFile('utf8');
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ExpressError('SESSION_CORRUPT');
    }
    return validateSession(value);
  } catch (e) {
    if (e instanceof ExpressError) throw e;
    throw new ExpressError(e.code === 'ENOENT' ? 'LOGIN_REQUIRED' : 'SESSION_READ_FAILED');
  } finally {
    await handle?.close();
  }
}
export async function lockSession(file, { timeoutMs = 30000, pollMs = 100, signal } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(pollMs) || pollMs <= 0)
    throw new ExpressError('INVALID_LOCK_OPTIONS');
  await privateDir(file);
  let h;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw new ExpressError('CANCELLED');
    try {
      h = await open(
        `${file}.lock`,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw new ExpressError('SESSION_LOCK_FAILED', { cause: e });
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new ExpressError('SESSION_BUSY');
      try {
        await delay(Math.min(pollMs, remaining), undefined, { signal });
      } catch (e) {
        if (signal?.aborted) throw new ExpressError('CANCELLED');
        throw e;
      }
    }
  }
  try {
    await h.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  } catch (e) {
    await h.close();
    await unlink(`${file}.lock`);
    throw new ExpressError('SESSION_LOCK_FAILED', { cause: e });
  }
  await h.close();
  return () => unlink(`${file}.lock`);
}
