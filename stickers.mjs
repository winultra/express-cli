import { ExpressError, required } from './net/errors.mjs';
export async function syncStickers(store, reader, { maxPages = 100 } = {}) {
  let after = null,
    pages = 0,
    count = 0,
    stickers = 0;
  const seen = new Set();
  for (; pages < maxPages; pages++) {
    const raw = await reader.stickers(after);
    if (!Array.isArray(raw.result?.packs)) throw new ExpressError('INVALID_STICKER_CATALOGUE');
    store.tx(() => store.entity('sticker_catalogue', after ?? 'first', raw));
    for (const pack of raw.result.packs) {
      const id = required(pack.id);
      const detail = await reader.stickerPack(id);
      if (!detail.result || typeof detail.result !== 'object')
        throw new ExpressError('INVALID_STICKER_PACK');
      store.tx(() => {
        store.entity('sticker_pack', id, { catalogue: pack, detail: detail.result });
        for (const field of ['cover', 'cover_preview'])
          if (typeof pack[field] === 'string')
            store.asset(
              { kind: 'sticker', url: pack[field], encrypted: false },
              'sticker_pack',
              id,
              field,
            );
        const items = detail.result.stickers ?? detail.result.pack?.stickers ?? [];
        if (!Array.isArray(items)) throw new ExpressError('INVALID_STICKERS');
        for (const item of items) {
          const sid = String(item.id ?? item.sticker_id);
          store.entity('sticker', JSON.stringify([id, sid]), item);
          for (const field of [
            'file',
            'preview',
            'image',
            'image_preview',
            'content',
            'url',
            'link',
            'link_preview',
          ])
            if (typeof item[field] === 'string')
              store.asset(
                { kind: 'sticker', url: item[field], encrypted: false },
                'sticker',
                JSON.stringify([id, sid]),
                field,
              );
          stickers++;
        }
      });
      count++;
    }
    const next = raw.result.pagination?.after;
    if (!next) return { packs: count, stickers, pages: pages + 1, status: 'exhausted' };
    if (seen.has(next)) throw new ExpressError('STICKER_PAGINATION_STALLED');
    seen.add(next);
    after = next;
  }
  return { packs: count, stickers, pages, status: 'bounded' };
}
