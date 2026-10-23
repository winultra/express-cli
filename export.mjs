import { open, link, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ExpressError } from './net/errors.mjs';
// JSON Lines contains only public projections, never raw vault records or keys.
export async function exportCache(store, path, { chat = null } = {}) {
  if (!path) throw new ExpressError('EXPORT_PATH_REQUIRED');
  const target = resolve(path),
    temporary = target + '.' + randomUUID() + '.part';
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    let count = 0;
    const line = async (value) => handle.writeFile(JSON.stringify(value) + '\n');
    store.db.exec('BEGIN');
    try {
      await line({
        type: 'manifest',
        schemaVersion: 2,
        exportedAt: new Date().toISOString(),
        coverage: store.status(),
        chat,
      });
      for (const r of store.db
        .prepare('SELECT * FROM messages WHERE (? IS NULL OR chat_id=?) ORDER BY chat_id,at,id')
        .iterate(chat, chat)) {
        await line({ type: 'message', ...r, json: JSON.parse(r.json) });
        count++;
      }
      for (const r of store.db.prepare('SELECT * FROM entities ORDER BY kind,id').iterate()) {
        if (chat && !['chat', 'thread', 'profile'].includes(r.kind)) continue;
        await line({ type: 'entity', ...r, json: JSON.parse(r.json) });
      }
      for (const r of store.db.prepare('SELECT * FROM assets ORDER BY id').iterate())
        await line({ type: 'asset', ...r, json: JSON.parse(r.json) });
      store.db.exec('COMMIT');
    } catch (e) {
      store.db.exec('ROLLBACK');
      throw e;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await link(temporary, target);
    await unlink(temporary);
    return {
      path: target,
      messages: count,
      format: 'jsonl',
      contains: 'public projections; catalogue and media metadata',
      archiveKeyIncluded: false,
    };
  } catch (e) {
    if (handle) await handle.close();
    await unlink(temporary).catch(() => {});
    if (e.code === 'EEXIST') throw new ExpressError('EXPORT_EXISTS');
    throw e;
  }
}
