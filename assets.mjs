import { mkdir, open, rename, unlink, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { hash } from './storage/vault.mjs';
import { decryptFile } from './net/file-codec.mjs';
import { ExpressError } from './net/errors.mjs';
import { randomUUID } from 'node:crypto';
import { fileAssets, recordAssets, entityAssets } from './storage/discovery.mjs';
export function discoverAssets(store) {
  const before = store.db.prepare('SELECT count(*) n FROM assets').get().n;
  // Local replay lets new decoders/discovery rules use retained originals.
  for (const { chat_id, id } of store.db.prepare('SELECT chat_id,id FROM messages').all()) {
    const record = store.original('event', JSON.stringify([chat_id, id]));
    if (record) store.tx(() => recordAssets(store, chat_id, record));
  }
  for (const kind of ['chat', 'profile', 'thread'])
    for (const entity of store.entities(kind, 100000))
      store.tx(() =>
        entityAssets(store, kind, entity.id, store.original(kind, entity.id) ?? entity.data),
      );
  for (const entity of store.entities('file', 100000)) {
    const [chatId] = JSON.parse(entity.id);
    store.tx(() => fileAssets(store, chatId, store.original('file', entity.id)));
  }
  return { added: store.db.prepare('SELECT count(*) n FROM assets').get().n - before };
}
export async function fetchAssets(
  store,
  reader,
  directory,
  {
    limit = 100,
    maxBytes = 64 * 1024 * 1024,
    retry = false,
    kind = null,
    assetId = null,
    progress = () => {},
  } = {},
) {
  const rows = store.db
    .prepare(
      `SELECT * FROM assets WHERE status IN (${retry ? "'pending','error','size_limited'" : "'pending'"}) AND (? IS NULL OR kind=?) AND (? IS NULL OR id=?) ORDER BY rowid LIMIT ?`,
    )
    .all(kind, kind, assetId, assetId, limit);
  const summary = { downloaded: 0, restricted: 0, deleted: 0, failed: 0, limited: 0 };
  for (const row of rows) {
    let d = store.original('asset', row.id),
      temp;
    try {
      if (!d.url && d.fileId && d.chatId) {
        const raw = await reader.files(d.chatId, { fileId: String(d.fileId) });
        store.tx(() => store.source('asset_resolution', row.id, raw, new Date().toISOString()));
        const file = raw.result?.files?.find((f) => String(f.id) === String(d.fileId));
        if (file) {
          store.tx(() => fileAssets(store, d.chatId, file));
          d = {
            ...d,
            url: d.preview ? file.content_shapes?.preview : file.content,
            size: null,
            ciphertextSize: file.file_size ?? null,
            file: { ...file.meta, file_name: file.file_name },
            mime: file.mime_type,
          };
        }
      }
      if ((d.preview ? d.size : (d.ciphertextSize ?? d.size)) > maxBytes)
        throw new ExpressError('ASSET_SIZE_LIMIT');
      if (!d.url) throw new ExpressError('ASSET_URL_NOT_RESOLVED');
      const response = await reader.download(d.url, { maxBytes });
      let bytes = response.bytes;
      if (d.encrypted) {
        const message = store.original('event', JSON.stringify([d.chatId, d.messageId]));
        if (!message && !d.file?.key) throw new ExpressError('ASSET_MESSAGE_MISSING');
        const event = d.file?.key
          ? {
              ...message?.event,
              key: d.file.key,
              sender_key_id: d.file.sender_key_id ?? message?.event?.sender_key_id,
            }
          : message.event;
        const key = await reader.fileKey(event);
        try {
          let algorithm = d.file?.file_encryption_algo ?? 'generic';
          if (algorithm === 'generic' && event.key?.algo === 'xsalsa20:xchacha20_aead_ietf')
            algorithm = 'stream';
          bytes = await decryptFile(bytes, key, {
            algorithm,
            chunkSize: d.file?.chunk_size ?? null,
            expectedHash: d.preview ? null : (d.file?.file_hash ?? null),
            expectedSize: d.preview ? null : d.size,
          });
        } finally {
          key.fill(0);
        }
      }
      const digest = hash(bytes),
        target = join(resolve(directory), digest.slice(0, 2), digest);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      temp = target + '.' + randomUUID() + '.part';
      const handle = await open(
        temp,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, target);
      temp = null;
      store.db
        .prepare(
          "UPDATE assets SET status='downloaded',reason=NULL,hash=?,path=?,mime=COALESCE(mime,?),size=COALESCE(size,?),observed_at=? WHERE id=?",
        )
        .run(digest, target, response.mime, bytes.length, new Date().toISOString(), row.id);
      summary.downloaded++;
    } catch (e) {
      if (e.code === 'CANCELLED') throw e;
      const reason = e.code ?? 'ASSET_FAILED';
      const status =
        reason === 'ASSET_RESTRICTED_CONTOUR'
          ? 'restricted'
          : reason === 'ASSET_SIZE_LIMIT'
            ? 'size_limited'
            : reason === 'ASSET_DELETED'
              ? 'deleted'
              : 'error';
      store.db
        .prepare('UPDATE assets SET status=?,reason=?,observed_at=? WHERE id=?')
        .run(status, reason, new Date().toISOString(), row.id);
      if (status === 'restricted') summary.restricted++;
      else if (status === 'size_limited') summary.limited++;
      else if (status === 'deleted') summary.deleted++;
      else summary.failed++;
    } finally {
      if (temp) await unlink(temp).catch(() => {});
    }
    progress({ assetId: row.id, ...summary });
  }
  return summary;
}
export async function verifyAssets(store) {
  const rows = store.db.prepare("SELECT id,path,hash FROM assets WHERE status='downloaded'").all();
  let ok = 0,
    failed = 0;
  for (const row of rows) {
    try {
      if (hash(await readFile(row.path)) !== row.hash) throw new Error();
      ok++;
    } catch {
      failed++;
      store.db
        .prepare(
          "UPDATE assets SET status='error',reason='LOCAL_FILE_MISSING_OR_CORRUPT' WHERE id=?",
        )
        .run(row.id);
    }
  }
  return { checked: rows.length, ok, failed };
}
export async function relocateAssets(store, directory) {
  const rows = store.db
      .prepare('SELECT id,hash FROM assets WHERE hash IS NOT NULL AND path IS NOT NULL')
      .all(),
    verified = new Map();
  for (const row of rows) {
    if (verified.has(row.hash)) continue;
    const path = join(resolve(directory), row.hash.slice(0, 2), row.hash);
    try {
      if (hash(await readFile(path)) !== row.hash) throw new Error();
      verified.set(row.hash, path);
    } catch {
      throw new ExpressError('MEDIA_RELOCATION_INCOMPLETE');
    }
  }
  store.tx(() => {
    for (const row of rows)
      store.db.prepare('UPDATE assets SET path=? WHERE id=?').run(verified.get(row.hash), row.id);
  });
  return { updated: rows.length, verifiedFiles: verified.size, directory: resolve(directory) };
}
