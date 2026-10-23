import { ExpressError } from './net/errors.mjs';
export async function syncPolls(
  store,
  reader,
  { pollId = null, chatId = null, maxPages = 10 } = {},
) {
  const rows = store.db
      .prepare(
        "SELECT json FROM messages WHERE deleted=0 AND kind='poll' AND (? IS NULL OR chat_id=?)",
      )
      .all(chatId, chatId),
    polls = new Map();
  for (const row of rows) {
    const p = JSON.parse(row.json).body?.payload;
    if (p?.poll_id && (!pollId || p.poll_id === pollId)) polls.set(p.poll_id, p);
  }
  if (pollId && !polls.size) throw new ExpressError('POLL_NOT_CACHED');
  const results = [];
  for (const [id, poll] of polls) {
    store.start(id, 'poll', { reset: true });
    try {
      const dynamic = await reader.poll(id, poll.source_server_id);
      if (!dynamic.poll_state || typeof dynamic.poll_state !== 'object')
        throw new ExpressError('INVALID_POLL_STATE');
      store.tx(() => store.entity('poll', id, { static: poll, dynamic }));
      let variants = 0,
        voters = 0,
        bounded = 0;
      if (!poll.poll_settings?.anonymous) {
        for (const variant of poll.variants ?? []) {
          let offset = 0;
          const users = new Set(),
            rawPages = [];
          let status = 'bounded';
          for (let page = 0; page < maxPages; page++) {
            const raw = await reader.pollVoters(id, variant.variant_id, { offset });
            if (
              !Array.isArray(raw.result?.user_huids) ||
              typeof raw.result.has_more_entries !== 'boolean'
            )
              throw new ExpressError('INVALID_POLL_VOTERS');
            const added = raw.result.user_huids.filter((u) => !users.has(u));
            added.forEach((u) => users.add(u));
            rawPages.push(raw);
            offset += raw.result.user_huids.length;
            if (!raw.result.has_more_entries) status = 'exhausted';
            store.tx(() =>
              store.entity('poll_voters', JSON.stringify([id, variant.variant_id]), {
                users: [...users],
                rawPages,
                status,
                offset,
              }),
            );
            if (status === 'exhausted') break;
            if (!added.length) throw new ExpressError('POLL_VOTERS_STALLED');
          }
          variants++;
          voters += users.size;
          if (status === 'bounded') bounded++;
        }
      }
      results.push({
        pollId: id,
        status: 'checked',
        anonymous: !!poll.poll_settings?.anonymous,
        variants,
        voters,
        boundedVariants: bounded,
      });
      store.finish(id, 'poll', bounded ? 'bounded' : 'checked');
    } catch (e) {
      store.finish(id, 'poll', 'error', e.code ?? 'FAILED');
      if (e.code === 'CANCELLED') throw e;
      store.tx(() => store.entity('poll_error', id, { code: e.code ?? 'FAILED' }));
      results.push({ pollId: id, error: e.code ?? 'FAILED' });
    }
  }
  return { results, checkedAt: new Date().toISOString() };
}
