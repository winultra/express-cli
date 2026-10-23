// A refresh has two independent ranges: an unfinished older range and the
// messages since its last observed head. Keep both cursors until both finish.
// A broken older cursor must not prevent fresh messages being downloaded.
export const pendingRefresh = (state) =>
  !!state?.cursor && ['bounded', 'running', 'error'].includes(state.status);

export async function refreshHistory(sync, chatId, options = {}) {
  const { store } = sync;
  const older = store.state(chatId, 'refresh');
  const latest = store.state(chatId, 'refresh_latest');
  if (!pendingRefresh(older) && !pendingRefresh(latest)) {
    return sync.history(chatId, { ...options, mode: 'refresh' });
  }

  const anchorKey = `refresh_anchor:${chatId}`;
  const targetKey = `refresh_latest_target:${chatId}`;
  if (!pendingRefresh(latest)) {
    store.setMeta(targetKey, store.getMeta(anchorKey) ?? older.cursor);
  }
  const results = [];
  const errors = [];
  try {
    const result = await sync.history(chatId, {
      ...options,
      mode: 'refresh',
      stream: 'refresh_latest',
      stopAt: store.getMeta(targetKey),
      resumeErrors: false,
    });
    results.push(result);
    if (result.status !== 'bounded') {
      const newest = store.getMeta(`refresh_latest_anchor:${chatId}`);
      if (newest) store.setMeta(anchorKey, newest);
      // Completing a saved latest cursor may still leave a newer head unseen.
      if (result.resumed) {
        store.setMeta(targetKey, store.getMeta(anchorKey));
        const head = await sync.history(chatId, {
          ...options,
          mode: 'refresh',
          stream: 'refresh_latest',
          stopAt: store.getMeta(targetKey),
          resumeErrors: false,
        });
        results.push(head);
        if (head.status !== 'bounded') {
          const anchor = store.getMeta(`refresh_latest_anchor:${chatId}`);
          if (anchor) store.setMeta(anchorKey, anchor);
        }
      }
    }
  } catch (error) {
    if (error.code === 'CANCELLED') throw error;
    errors.push(error);
  }

  if (pendingRefresh(older)) {
    try {
      results.push(await sync.history(chatId, { ...options, mode: 'refresh' }));
    } catch (error) {
      if (error.code === 'CANCELLED') throw error;
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
  return {
    chatId,
    pages: results.reduce((sum, result) => sum + result.pages, 0),
    records: results.reduce((sum, result) => sum + result.records, 0),
    status: results.some((result) => result.status === 'bounded') ? 'bounded' : 'overlap_reached',
    resumed: true,
    ranges: results,
  };
}
