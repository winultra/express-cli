// Snapshot unresolved message IDs, not timestamps: replaying an old error
// updates last_attempt but must not turn it into a new warning.
export function messageDiagnostics(store) {
  const rows = () =>
    store.db
      .prepare('SELECT chat_id,id,reason FROM gaps WHERE resolved_at IS NULL ORDER BY chat_id,id')
      .all();
  const identity = (row) => JSON.stringify([row.chat_id, row.id]);
  const existing = new Set(rows().map(identity));
  return () => {
    const current = rows().filter((row) => !existing.has(identity(row)));
    return {
      count: current.length,
      items: current.slice(0, 100).map((row) => ({
        chatId: row.chat_id,
        messageId: row.id,
        error: row.reason,
      })),
      truncated: current.length > 100,
    };
  };
}
