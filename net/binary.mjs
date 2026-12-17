import https from 'node:https';
import { configuration, configuredOrigin } from './config.mjs';
import { tlsOptions } from './http.mjs';
import { ExpressError } from './errors.mjs';
export function assetURL(server, input) {
  let u;
  try {
    u = new URL(input, server + '/');
  } catch {
    throw new ExpressError('INVALID_ASSET_URL');
  }
  const base = new URL(server);
  if (u.protocol !== 'https:' || u.username || u.password || u.host !== base.host)
    throw new ExpressError('ASSET_EXTERNAL_HOST');
  if (
    !['/uploads/', '/api/v2/file_service/', '/api/v2/stickers/'].some((p) =>
      u.pathname.startsWith(p),
    )
  )
    throw new ExpressError('ASSET_PATH_NOT_ALLOWED');
  return u;
}
export function downloadBytes(
  server,
  input,
  { token, maxBytes = 64 * 1024 * 1024, timeout = 60000, signal } = {},
) {
  if (signal?.aborted) throw new ExpressError('CANCELLED');
  const url = assetURL(server, input);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (code) => {
      if (!settled) {
        settled = true;
        reject(new ExpressError(code));
      }
    };
    const req = https.request(
      url,
      {
        method: 'GET',
        signal,
        ...tlsOptions(),
        headers: {
          Authorization: `Bearer ${token}`,
          ...configuredOrigin(),
          'User-Agent': configuration().userAgent,
        },
      },
      (res) => {
        const status = res.statusCode,
          parts = [];
        let size = 0;
        const allowed = status === 200;
        if (allowed && Number(res.headers['content-length']) > maxBytes) {
          res.destroy();
          fail('ASSET_SIZE_LIMIT');
          return;
        }
        res.on('data', (b) => {
          size += b.length;
          if (size > (allowed ? maxBytes : 65536)) {
            res.destroy();
            fail(allowed ? 'ASSET_SIZE_LIMIT' : `HTTP_${status}`);
          } else parts.push(b);
        });
        res.on('aborted', () => fail('ASSET_DOWNLOAD_INTERRUPTED'));
        res.on('error', () => fail('ASSET_DOWNLOAD_FAILED'));
        res.on('end', () => {
          if (settled) return;
          const bytes = Buffer.concat(parts);
          if (!allowed) {
            if (status === 204) return fail('ASSET_DELETED');
            if (status === 403) {
              let response;
              try {
                response = JSON.parse(bytes);
              } catch {}
              const values = JSON.stringify(response ?? {});
              if (
                values.includes('available_only_from_contour') ||
                values.includes('foreign_contour')
              )
                return fail('ASSET_RESTRICTED_CONTOUR');
            }
            return fail(`HTTP_${status}`);
          }
          settled = true;
          resolve({ bytes, mime: res.headers['content-type'] ?? null });
        });
      },
    );
    const timer = setTimeout(() => {
      fail('ASSET_DOWNLOAD_TIMEOUT');
      req.destroy();
    }, timeout);
    req.on('close', () => clearTimeout(timer));
    req.on('error', () => fail(signal?.aborted ? 'CANCELLED' : 'ASSET_DOWNLOAD_FAILED'));
    req.end();
  });
}
