import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { ExpressError } from './net/errors.mjs';
import { validateRequest } from './client.mjs';

export function createAPI({ client, token, maxBytes = 1024 * 1024, maxConcurrent = 4 }) {
  if (typeof token !== 'string' || token.length < 32 || /\s/.test(token))
    throw new ExpressError('API_TOKEN_REQUIRED');
  let active = 0;
  const server = createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(data));
    };
    const supplied = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${token}`);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      req.resume();
      return send(401, { error: 'UNAUTHORIZED' });
    }
    if (req.headers.origin) {
      req.resume();
      return send(403, { error: 'BROWSER_ORIGIN_NOT_ALLOWED' });
    }
    if (active >= maxConcurrent) {
      req.resume();
      return send(503, { error: 'API_BUSY' });
    }
    active++;
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true });
      let body = {};
      if (req.method === 'POST') {
        if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json')
          throw new ExpressError('JSON_REQUIRED');
        const bytes = await new Promise((resolve, reject) => {
          const parts = [];
          let size = 0,
            failed = false;
          req.on('data', (part) => {
            size += part.length;
            if (size > maxBytes) {
              if (!failed) reject(new ExpressError('REQUEST_TOO_LARGE'));
              failed = true;
              parts.length = 0;
            } else if (!failed) parts.push(part);
          });
          req.once('end', () => {
            if (!failed) resolve(Buffer.concat(parts));
          });
          req.once('error', () => reject(new ExpressError('REQUEST_ABORTED')));
          req.once('aborted', () => reject(new ExpressError('REQUEST_ABORTED')));
        });
        try {
          body = JSON.parse(bytes.toString('utf8'));
        } catch {
          throw new ExpressError('INVALID_JSON');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new ExpressError('INVALID_JSON');
      }
      let result;
      if (req.method === 'POST' && url.pathname === '/v1/commands') {
        validateRequest(body.command, body.options ?? {});
        result = await client.request(body.command, body.options ?? {});
      } else if (url.pathname === '/v1/drafts' && req.method === 'POST') {
        result = await client.createDraft(body);
      } else if (url.pathname === '/v1/drafts' && req.method === 'GET') {
        result = await client.request(['draft', 'list']);
      } else {
        const match =
          /^\/v1\/drafts\/([a-zA-Z0-9-]+)(?:\/(approve|prepare|send|check|discard|archive))?$/.exec(
            url.pathname,
          );
        if (!match || (match[2] ? req.method !== 'POST' : req.method !== 'GET'))
          return send(404, { error: 'NOT_FOUND' });
        const action = match[2] ?? 'show';
        if (
          Object.keys(body).some((k) => k !== 'hash') ||
          (body.hash !== undefined && typeof body.hash !== 'string')
        )
          throw new ExpressError('INVALID_DRAFT_FIELD');
        result = await client.request(['draft', action], {
          id: match[1],
          ...(['approve', 'archive'].includes(action) ? { hash: body.hash ?? '' } : {}),
        });
      }
      // A transport timeout can leave an outgoing draft sending/uncertain.
      // The API never retries. Use the same draft's read-only check endpoint.
      const code = result.error;
      send(code ? (code === 'OUTBOX_DELIVERY_UNCERTAIN' ? 409 : 422) : 200, result);
    } catch (e) {
      send(e.code === 'COMMAND_TIMEOUT' ? 504 : e.code === 'REQUEST_TOO_LARGE' ? 413 : 400, {
        error: e instanceof ExpressError ? e.code : 'API_FAILED',
      });
    } finally {
      active--;
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return server;
}
