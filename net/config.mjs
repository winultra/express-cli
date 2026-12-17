import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { origin, ExpressError } from './errors.mjs';
export function configuration() {
  const path =
    process.env.EXPRESS_CONFIG ??
    join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'express-cli', 'config.json');
  let file = {};
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new ExpressError('INVALID_CONFIG');
    }
  }
  const fields = {
    rts: 'EXPRESS_RTS_URL',
    cts: 'EXPRESS_CTS_URL',
    webOrigin: 'EXPRESS_WEB_ORIGIN',
    caFile: 'EXPRESS_CA_FILE',
    userAgent: 'EXPRESS_USER_AGENT',
    appVersion: 'EXPRESS_APP_VERSION',
    platformPackageId: 'EXPRESS_PLATFORM_PACKAGE_ID',
  };
  const value = Object.fromEntries(
    Object.entries(fields).map(([k, e]) => [k, process.env[e] ?? file[k]]),
  );
  for (const field of ['rts', 'cts', 'webOrigin'])
    if (value[field]) value[field] = origin(value[field]);
  value.platformPackageId ??= 'ru.perspective.onyx';
  if (typeof value.platformPackageId !== 'string' || !value.platformPackageId.trim())
    throw new ExpressError('INVALID_CONFIG');
  value.userAgent ??= 'ExpressCLI/0.2.0';
  if (
    typeof value.userAgent !== 'string' ||
    !value.userAgent.trim() ||
    /[\r\n]/.test(value.userAgent)
  )
    throw new ExpressError('INVALID_CONFIG');
  if (
    value.appVersion !== undefined &&
    (typeof value.appVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.appVersion))
  )
    throw new ExpressError('INVALID_CONFIG');
  const authDevice = file.authDevice ?? {};
  if (
    !authDevice ||
    typeof authDevice !== 'object' ||
    Array.isArray(authDevice) ||
    Object.entries(authDevice).some(
      ([k, v]) =>
        !['device', 'deviceSoftware', 'manufacturer', 'platform'].includes(k) ||
        typeof v !== 'string' ||
        !v.trim() ||
        v.length > 256 ||
        /[\r\n\0]/.test(v),
    ) ||
    (authDevice.platform !== undefined && !['web', 'desktop'].includes(authDevice.platform))
  )
    throw new ExpressError('INVALID_CONFIG');
  value.authDevice = { ...authDevice };
  return value;
}
export function configuredOrigin() {
  const v = configuration().webOrigin;
  return v ? { Origin: v } : {};
}
