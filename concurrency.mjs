// Drain in-flight work before throwing, so callers may safely close SQLite.
export async function eachLimit(items, limit, run) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid concurrency limit');
  const values = Array.from(items);
  let next = 0;
  let failed = false;
  let firstError;
  async function worker() {
    while (!failed && next < values.length) {
      const value = values[next++];
      try {
        await run(value);
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  if (failed) throw firstError;
}
