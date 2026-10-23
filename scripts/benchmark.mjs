import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { Store } from '../storage/store.mjs';
import { queryMessages } from '../queries.mjs';

const { values } = parseArgs({ options: { db: { type: 'string' } } });
if (!values.db) throw new Error('Usage: npm run benchmark -- --db /path/to/history.sqlite');
const started = performance.now();
const store = new Store(values.db, { readOnly: true });
const openMs = performance.now() - started;
try {
  const timings = [];
  let rows = 0;
  for (let run = 0; run < 21; run++) {
    const start = performance.now();
    const result = await queryMessages(store, 'messages', { limit: 500, offset: 0 });
    rows = result.rows.length;
    if (run > 0) timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        kind: 'read_only_local_query',
        rows,
        samples: timings.length,
        storeOpenMs: Math.round(openMs * 100) / 100,
        medianMs: Math.round(timings[10] * 100) / 100,
        p95Ms: Math.round(timings[18] * 100) / 100,
      },
      null,
      2,
    ),
  );
} finally {
  store.close();
}
