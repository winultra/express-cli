import { test } from 'node:test';
import assert from 'node:assert/strict';
import { period } from '../period.mjs';
import { eachLimit } from '../concurrency.mjs';
test('period accepts relative durations, ISO dates and epoch milliseconds', () => {
  const now = Date.parse('2026-10-16T00:00:00Z');
  assert.deepEqual(period({ last: '1h' }, now), { since: now - 3600000, until: now });
  assert.deepEqual(period({ since: '2026-10-15T23:00:00Z', until: String(now) }, now), {
    since: now - 3600000,
    until: now,
  });
  assert.deepEqual(period({ last: '1.5h' }, now), { since: now - 5400000, until: now });
});
test('invalid or conflicting time ranges are rejected', () => {
  for (const options of [
    { last: '0h' },
    { last: 'bad' },
    { since: 'no date' },
    { since: '10', until: '9' },
    { since: '1', last: '1h' },
  ])
    assert.throws(() => period(options));
});
test('failed parallel work drains in-flight operations before returning', async () => {
  let completed = false;
  await assert.rejects(
    eachLimit([1, 2, 3], 2, async (id) => {
      if (id === 1) throw Error('failed');
      await new Promise((r) => setTimeout(r, 15));
      completed = true;
    }),
  );
  assert.equal(completed, true);
});

test('decimal durations use exact millisecond arithmetic', async () => {
  const { parseDuration, queryRange, publicRange } = await import('../period.mjs');
  assert.equal(parseDuration('1.1h'), 3960000);
  assert.equal(parseDuration('0.7d'), 60480000);
  assert.equal(parseDuration('0.001s'), 1);
  for (const value of ['0.0001s', '9007199254740992s', '-1h']) {
    assert.throws(() => parseDuration(value), { code: 'INVALID_DURATION' });
  }
  assert.deepEqual(queryRange('messages', { since: '2000' }, 1000), {
    since: 2000,
    until: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(publicRange(queryRange('search', {}, 1000)).until, null);
  assert.throws(() => period({ until: '8640000000000001' }), { code: 'INVALID_TIME_RANGE' });
});

test('concurrency helper rejects invalid limits and does not swallow falsy failures', async () => {
  await assert.rejects(
    eachLimit([1], 0, () => {}),
    RangeError,
  );
  let failed = false;
  try {
    await eachLimit([1], 1, async () => {
      throw null;
    });
  } catch (error) {
    failed = true;
    assert.equal(error, null);
  }
  assert.equal(failed, true);
});
