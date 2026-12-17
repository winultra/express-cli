#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile, open, mkdir, lstat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { ExpressClient } from './client.mjs';
import { createAPI } from './api.mjs';
process.umask(0o077);
try {
  const { values: v } = parseArgs({
    options: Object.fromEntries(
      ['db', 'session', 'vault-key', 'media-dir', 'config', 'token-file', 'port'].map((k) => [
        k,
        { type: 'string' },
      ]),
    ),
  });
  const port = Number(v.port ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_PORT');
  const tokenPath = resolve(v['token-file'] ?? '.runtime/api-token');
  await mkdir(dirname(tokenPath), { recursive: true, mode: 0o700 });
  try {
    const f = await open(tokenPath, 'wx', 0o600);
    try {
      await f.writeFile(randomBytes(32).toString('hex') + '\n');
    } finally {
      await f.close();
    }
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const st = await lstat(tokenPath);
  if (!st.isFile() || st.isSymbolicLink() || st.mode & 0o077 || st.uid !== process.getuid())
    throw new Error('API_TOKEN_NOT_PRIVATE');
  const token = (await readFile(tokenPath, 'utf8')).trim();
  const client = new ExpressClient({
    db: v.db,
    session: v.session,
    vaultKey: v['vault-key'],
    mediaDir: v['media-dir'],
    config: v.config,
  });
  const server = createAPI({ client, token });
  server.on('error', () => {
    console.error('API_LISTEN_FAILED');
    process.exitCode = 2;
  });
  server.listen(port, '127.0.0.1', () =>
    console.error(
      `HTTP API listening on http://127.0.0.1:${port}; bearer token file: ${tokenPath}`,
    ),
  );
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
} catch (e) {
  console.error(e.message);
  process.exitCode = 2;
}
