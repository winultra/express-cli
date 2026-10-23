import { ExpressError } from './net/errors.mjs';

const DURATION_MS = { s: 1000n, m: 60000n, h: 3600000n, d: 86400000n };
const MAX_DATE_MS = 8640000000000000;

export function parseTime(value) {
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isSafeInteger(time) || time < 0 || time > MAX_DATE_MS) {
    throw new ExpressError('INVALID_TIME_RANGE');
  }
  return time;
}

export function parseDuration(value) {
  const match = /^(\d+)(?:\.(\d+))?(s|m|h|d)$/.exec(value);
  if (!match || String(value).length > 100) throw new ExpressError('INVALID_DURATION');
  const fraction = match[2] ?? '';
  const scale = 10n ** BigInt(fraction.length);
  const numerator = BigInt(match[1] + fraction) * DURATION_MS[match[3]];
  const milliseconds = numerator / scale;
  if (
    numerator % scale !== 0n ||
    milliseconds <= 0n ||
    milliseconds > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new ExpressError('INVALID_DURATION');
  }
  return Number(milliseconds);
}

export function period(options, now = Date.now()) {
  const until = options.until === undefined ? now : parseTime(options.until);
  let since = options.since === undefined ? 0 : parseTime(options.since);
  if (options.last !== undefined) {
    if (options.since !== undefined) throw new ExpressError('CONFLICTING_TIME_RANGE');
    since = Math.max(0, until - parseDuration(options.last));
  }
  if (since > until) throw new ExpressError('INVALID_TIME_RANGE');
  return { since, until };
}

// Unbounded archive queries must not hide messages when server clocks are ahead.
// Relative queries retain a concrete, reproducible window for pagination.
export function queryRange(command, options, now = Date.now()) {
  const defaults =
    command === 'recent' && options.last === undefined && options.since === undefined
      ? { last: '1h' }
      : {};
  if (command !== 'recent' && options.last === undefined && options.until === undefined) {
    return {
      since: options.since === undefined ? 0 : parseTime(options.since),
      until: Number.MAX_SAFE_INTEGER,
    };
  }
  return period({ ...options, ...defaults }, now);
}

export function publicRange(range) {
  return {
    since: new Date(range.since).toISOString(),
    until: range.until === Number.MAX_SAFE_INTEGER ? null : new Date(range.until).toISOString(),
  };
}
