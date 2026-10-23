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
  return value;
}
export function configuredOrigin() {
  const v = configuration().webOrigin;
  return v ? { Origin: v } : {};
}
