import { fileAssets } from './storage/discovery.mjs';
import { ExpressError } from './net/errors.mjs';
export async function syncFiles(
  store,
  reader,
  chatId,
  { maxPages = 10, mode = 'backfill', progress = () => {} } = {},
) {
  const stream = 'files_' + mode;
  if (mode === 'backfill' && store.state(chatId, stream)?.status === 'exhausted')
    return { status: 'already_exhausted', pages: 0 };
  store.start(chatId, stream, { reset: mode === 'refresh' });
  let cursor = store.state(chatId, stream).cursor,
    count = 0;
  const seen = new Set();
  if (cursor) seen.add(cursor);
  try {
    for (let page = 0; page < maxPages; page++) {
      const raw = await reader.files(chatId, { after: cursor }),
        at = new Date().toISOString();
      if (!Array.isArray(raw.result?.files)) throw new ExpressError('INVALID_FILES_RESPONSE');
      const next = raw.result.pagination?.after ?? null;
      if (next && seen.has(next)) throw new ExpressError('FILE_PAGINATION_STALLED');
      store.tx(() => {
        store.source('files_page', JSON.stringify([chatId, cursor]), raw, at);
        for (const file of raw.result.files) {
          if (!file.id) throw new ExpressError('INVALID_FILE_ID');
          fileAssets(store, chatId, file);
        }
        for (const file of raw.result.versions ?? [])
          store.source('file_version', JSON.stringify([chatId, String(file.id)]), file, at);
        store.db
          .prepare(
            'UPDATE sync_state SET cursor=?,pages=pages+1,records=records+?,checked_at=? WHERE scope=? AND stream=?',
          )
          .run(next, raw.result.files.length, at, chatId, stream);
      });
      count += raw.result.files.length;
      progress({ chatId, page: page + 1, files: raw.result.files.length });
      if (!next) {
        store.finish(chatId, stream, 'exhausted');
        return { pages: page + 1, files: count, status: 'exhausted' };
      }
      seen.add(next);
      cursor = next;
    }
    store.finish(chatId, stream, 'bounded');
    return { pages: maxPages, files: count, status: 'bounded' };
  } catch (e) {
    store.finish(chatId, stream, 'error', e.code ?? 'FAILED');
    throw e;
  }
}
