import https from 'node:https';
import { readFileSync } from 'node:fs';
import { ExpressError, origin } from './errors.mjs';
import { configuration, configuredOrigin } from './config.mjs';
export const tlsOptions = (caPath) => {
  const path = caPath ?? configuration().caFile;
  return {
    ...(path ? { ca: readFileSync(path) } : {}),
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
  };
};
export function requestJSON(
  server,
  method,
  path,
  { body, headers = {}, caPath, timeout = 20000, maxBytes = 8 * 1024 * 1024, signal } = {},
) {
  if (signal?.aborted) throw new ExpressError('CANCELLED');
  const base = origin(server);
  if (!path.startsWith('/') || path.startsWith('//')) throw new ExpressError('INVALID_PATH');
  const data = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const fail = (code) => reject(new ExpressError(code));
    const req = https.request(
      base + path,
      {
        method,
        signal,
        ...tlsOptions(caPath),
        headers: {
          Accept: 'application/json',
          'User-Agent': configuration().userAgent,
          ...configuredOrigin(),
          ...(data
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        let n = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          n += chunk.length;
          if (n > maxBytes) {
            req.destroy();
            fail('RESPONSE_TOO_LARGE');
          } else chunks.push(chunk);
        });
        res.on('error', () => fail('HTTP_RESPONSE_FAILED'));
        res.on('aborted', () => fail('HTTP_RESPONSE_ABORTED'));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) return fail(`HTTP_${res.statusCode}`);
          try {
            resolve(
              res.statusCode === 204 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')),
            );
          } catch {
            fail('INVALID_JSON_RESPONSE');
          }
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      fail('HTTP_TIMEOUT');
    }, timeout);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (e) =>
      fail(
        signal?.aborted
          ? 'CANCELLED'
          : [
                'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
                'SELF_SIGNED_CERT_IN_CHAIN',
                'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
                'CERT_HAS_EXPIRED',
                'ERR_TLS_CERT_ALTNAME_INVALID',
              ].includes(e.code)
            ? 'TLS_VERIFICATION_FAILED'
            : 'HTTP_CONNECTION_FAILED',
      ),
    );
    req.end(data);
  });
}
