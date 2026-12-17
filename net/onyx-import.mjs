import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configuration } from './config.mjs';
import { cryptoReady, decode } from './codec.mjs';
import { ExpressError, origin, required } from './errors.mjs';
import { loadSession, lockSession, saveSession } from './session.mjs';
const execute = promisify(execFile);

export function parseKeychainJSON(stdout) {
  const text = Buffer.from(stdout).toString('utf8').trim();
  try {
    // macOS security prints non-ASCII passwords as hex, even with -w.
    const value = JSON.parse(
      /^(?:[0-9a-f]{2})+$/i.test(text) ? Buffer.from(text, 'hex').toString('utf8') : text,
    );
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new ExpressError('INVALID_ONYX_CREDENTIALS');
  }
}

export async function readOnyxKeychain({ run = execute, platform = process.platform } = {}) {
  if (platform !== 'darwin') throw new ExpressError('ONYX_IMPORT_REQUIRES_MACOS');
  const data = {};
  for (const name of ['user', 'encryptionKeys']) {
    let result;
    try {
      result = await run(
        'security',
        ['find-generic-password', '-s', 'Onyx desktop', '-a', `auth.${name}`, '-w'],
        {
          encoding: 'buffer',
          timeout: 25000,
          maxBuffer: 2 * 1024 * 1024,
        },
      );
    } catch {
      throw new ExpressError('ONYX_KEYCHAIN_ACCESS_FAILED');
    }
    data[name] = parseKeychainJSON(result.stdout);
  }
  return data;
}
const serverOrigin = (value) =>
  origin(required(value).includes('://') ? value : `https://${value}`);

export async function onyxSession({ user, encryptionKeys }, config = configuration()) {
  const s = await cryptoReady();
  if (!user || user.authStatus !== 'registered' || user.isGuest || user.active === false)
    throw new ExpressError('ONYX_SESSION_NOT_READY');
  const server = serverOrigin(user.ctsServer);
  if (
    !config.cts ||
    server !== config.cts ||
    (config.rts && serverOrigin(user.rtsHost) !== config.rts)
  )
    throw new ExpressError('IMPORT_SERVER_MISMATCH');
  const keys = encryptionKeys?.user;
  if (keys?.signKeys?.keyType !== 'ed25519' || !keys.privateKeys?.cts || !keys.publicKeys?.cts)
    throw new ExpressError('ONYX_KEYS_REQUIRED');
  const secret = decode(keys.privateKeys.cts.body, 32);
  let signing;
  try {
    signing = decode(keys.signKeys.private?.body, 64);
    if (
      keys.privateKeys.cts.publicKeyId !== keys.publicKeys.cts.id ||
      !s.memcmp(s.crypto_scalarmult_base(secret), decode(keys.publicKeys.cts.body, 32)) ||
      !s.memcmp(s.crypto_sign_ed25519_sk_to_pk(signing), decode(keys.signKeys.public?.body, 32))
    )
      throw new ExpressError('ONYX_KEY_PAIR_MISMATCH');
    return {
      version: 1,
      phase: 'ready',
      server,
      token: required(user.ctsAuthToken),
      accountId: required(user.huid),
      deviceId: required(user.udid),
      createdAt: new Date().toISOString(),
      e2e: { keyId: required(keys.publicKeys.cts.id), privateKey: keys.privateKeys.cts.body },
      signing: {
        id: required(keys.signKeys.public.id),
        publicKey: keys.signKeys.public.body,
        privateKey: keys.signKeys.private.body,
      },
      importedFrom: 'onyx-macos',
      sharedDevice: true,
    };
  } finally {
    s.memzero(secret);
    if (signing) s.memzero(signing);
  }
}

// Explicit, read-only source import. Never register new keys, refresh tokens,
// copy history, or overwrite an existing CLI session.
export async function importOnyxSession(
  file,
  { readCredentials = readOnyxKeychain, config = configuration(), signal } = {},
) {
  const release = await lockSession(file, { signal });
  try {
    if (signal?.aborted) throw new ExpressError('CANCELLED');
    try {
      await loadSession(file);
      throw new ExpressError('SESSION_ALREADY_EXISTS');
    } catch (e) {
      if (e.code !== 'LOGIN_REQUIRED') throw e;
    }
    const session = await onyxSession(await readCredentials(), config);
    if (signal?.aborted) throw new ExpressError('CANCELLED');
    await saveSession(file, session);
    return {
      imported: true,
      sharedDevice: true,
      phase: 'ready',
      sessionSaved: true,
      liveVerified: false,
    };
  } finally {
    await release();
  }
}
