import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import {
  constants,
  openSync,
  closeSync,
  writeFileSync,
  readFileSync,
  fsyncSync,
  fstatSync,
  mkdirSync,
  lstatSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ExpressError } from '../net/errors.mjs';
export const hash = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest('hex');
export class Vault {
  #key;
  constructor(key) {
    if (key.length !== 32) throw new ExpressError('INVALID_ARCHIVE_KEY');
    this.#key = Buffer.from(key);
    this.fingerprint = hash(key);
  }
  seal(value, context) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(Buffer.from(context));
    return Buffer.concat([
      iv,
      cipher.update(JSON.stringify(value), 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
  }
  open(bytes, context) {
    try {
      const b = Buffer.from(bytes),
        cipher = createDecipheriv('aes-256-gcm', this.#key, b.subarray(0, 12));
      cipher.setAAD(Buffer.from(context));
      cipher.setAuthTag(b.subarray(-16));
      return JSON.parse(
        Buffer.concat([cipher.update(b.subarray(12, -16)), cipher.final()]).toString('utf8'),
      );
    } catch {
      throw new ExpressError('ARCHIVE_DECRYPT_FAILED');
    }
  }
  destroy() {
    this.#key.fill(0);
  }
}
export function openVault(path, { create = false } = {}) {
  const file = resolve(path),
    dir = dirname(file);
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ds = lstatSync(dir);
  if (!ds.isDirectory() || ds.mode & 0o077 || ds.uid !== process.getuid())
    throw new ExpressError('ARCHIVE_DIRECTORY_NOT_PRIVATE');
  let fd;
  try {
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (e) {
      if (e.code !== 'ENOENT' || !create) throw new ExpressError('ARCHIVE_KEY_REQUIRED');
      try {
        fd = openSync(
          file,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        );
        writeFileSync(fd, randomBytes(32));
        fsyncSync(fd);
        closeSync(fd);
        fd = null;
        const d = openSync(dir, constants.O_RDONLY);
        try {
          fsyncSync(d);
        } finally {
          closeSync(d);
        }
      } catch (e) {
        if (fd != null) {
          closeSync(fd);
          fd = null;
        }
        if (e.code !== 'EEXIST') throw e;
      }
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    }
    const st = fstatSync(fd);
    if (!st.isFile() || st.mode & 0o077 || st.uid !== process.getuid() || st.size !== 32)
      throw new ExpressError('ARCHIVE_KEY_NOT_PRIVATE');
    return new Vault(readFileSync(fd));
  } finally {
    if (fd != null) closeSync(fd);
  }
}
// A queryable projection, not the authoritative source. Complete objects are sealed in sources.
const secrets =
  /^(key|keys|private_?key.*|privKey.*|symmetric_?key|encryption_?key|registration_?key|access_?token|auth_?token|token|password|secret|authorization|cookie)$/i;
export function publicSource(value, depth = 0) {
  if (depth > 64) return '[depth limit; original archived]';
  if (Array.isArray(value)) return value.map((v) => publicSource(v, depth + 1));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        secrets.test(k) ? '[private; original archived]' : publicSource(v, depth + 1),
      ]),
    );
  if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
    try {
      const u = new URL(value);
      u.username = '';
      u.password = '';
      for (const k of [...u.searchParams.keys()])
        if (/token|signature|secret|password|key|auth/i.test(k)) u.searchParams.set(k, 'REDACTED');
      return u.href;
    } catch {
      return '[invalid URL; original archived]';
    }
  }
  return value;
}
