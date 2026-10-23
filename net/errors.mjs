export class ExpressError extends Error {
  constructor(code, options) {
    super(code, options);
    this.name = 'ExpressError';
    this.code = code;
  }
}
export function required(value) {
  if (typeof value !== 'string' || !value.length) throw new ExpressError('INVALID_PROTOCOL_FIELD');
  return value;
}
export function origin(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new ExpressError('INVALID_SERVER');
  }
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.port ||
    u.pathname !== '/' ||
    u.search ||
    u.hash
  )
    throw new ExpressError('INVALID_SERVER');
  return u.origin;
}
