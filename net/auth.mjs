import { configuration } from './config.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID, createHash } from 'node:crypto';
import { cryptoReady, decode, decryptRegistration } from './codec.mjs';
import { requestJSON } from './http.mjs';
import { saveSession, loadSession, lockSession } from './session.mjs';
import { ExpressError, required, origin } from './errors.mjs';
export async function signedHeaders(
  method,
  path,
  body,
  keys,
  { created = Math.round(Date.now() / 1000), nonce } = {},
) {
  const s = await cryptoReady();
  nonce ??= Buffer.from(s.randombytes_buf(32)).toString('base64');
  const digest = body ? createHash('sha256').update(body).digest('base64') : null;
  const fields = [
    '(request-target)',
    '(created)',
    'express-request-nonce',
    ...(digest ? ['digest'] : []),
  ];
  const input = [
    `(request-target): ${method.toLowerCase()} ${path}`,
    `(created): ${created}`,
    `express-request-nonce: ${nonce}`,
    ...(digest ? [`digest: SHA-256=${digest}`] : []),
  ].join('\n');
  const signature = Buffer.from(
    s.crypto_sign_detached(input, decode(keys.privateKey, 64)),
  ).toString('base64');
  return {
    Signature: `keyId="${keys.id}",algorithm="ed25519",headers="${fields.join(' ')}",signature="${signature}",created=${created}`,
    'Express-Request-Nonce': nonce,
    ...(digest ? { Digest: `SHA-256=${digest}` } : {}),
  };
}
// ONYX uses UUID v5 (DNS namespace, random UUID v4 name) for registration
// and device identifiers. Match that wire convention rather than guessing
// whether a deployment accepts other UUID versions.
const clientId = () => {
  const bytes = createHash('sha1')
    .update(Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex'))
    .update(randomUUID())
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const device = (appVersion) => {
  const config = configuration(),
    profile = config.authDevice;
  return {
    app_version: required(appVersion),
    device: profile.device ?? 'Express CLI',
    device_software: profile.deviceSoftware ?? process.platform,
    manufacturer: profile.manufacturer ?? 'Express CLI',
    platform: profile.platform ?? 'web',
    locale: 'ru',
    platform_package_id: config.platformPackageId,
    device_meta: {
      pushes: false,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      permissions: { notifications: false },
    },
    device_hostname: null,
  };
};
async function completeSetup(file, session, http) {
  const headers = { Authorization: `Bearer ${session.token}` };
  await http(session.server, 'PUT', '/api/v1/ad_integration/token', {
    body: device(session.appVersion),
    headers,
  });
  // Dedicated signing key registration, distinct from the E2E key received from the phone.
  await http(session.server, 'POST', `/api/v2/kdc/keys/${encodeURIComponent(session.accountId)}`, {
    headers,
    body: {
      key: session.signing.publicKey,
      kind: 'ed25519',
      algo: 'xsalsa20',
      id: session.signing.id,
    },
  });
  session.phase = 'ready';
  await saveSession(file, session);
  return { authenticated: true, phase: 'ready', sessionSaved: true };
}
export async function resumeLogin(file, { http = requestJSON } = {}) {
  const release = await lockSession(file);
  try {
    const session = await loadSession(file);
    if (session.phase === 'ready') return { phase: 'ready', sessionSaved: true };
    return await completeSetup(file, session, http);
  } finally {
    await release();
  }
}
export async function login(
  file,
  {
    rts = configuration().rts,
    cts = configuration().cts,
    appVersion,
    onQR,
    qrReadyDelayMs = 6000,
    http = requestJSON,
  } = {},
) {
  if (!rts || !cts) throw new ExpressError('SERVER_CONFIGURATION_REQUIRED');
  rts = origin(rts);
  cts = origin(cts);
  required(appVersion);
  if (typeof onQR !== 'function') throw new ExpressError('QR_HANDLER_REQUIRED');
  if (!Number.isInteger(qrReadyDelayMs) || qrReadyDelayMs < 0 || qrReadyDelayMs > 10000)
    throw new ExpressError('INVALID_QR_READY_DELAY');
  const release = await lockSession(file);
  const s = await cryptoReady();
  const requestAbort = new AbortController();
  let qrKey;
  try {
    // Re-authentication is explicit; never silently replace a stored session.
    try {
      await loadSession(file);
      throw new ExpressError('SESSION_ALREADY_EXISTS');
    } catch (e) {
      if (e.code !== 'LOGIN_REQUIRED') throw e;
    }
    const registrationId = clientId(),
      registrationToken = Buffer.from(s.randombytes_buf(64)).toString('base64'),
      deviceId = clientId();
    const pair = s.crypto_sign_keypair();
    qrKey = s.randombytes_buf(32);
    const signing = {
      id: registrationId,
      privateKey: Buffer.from(pair.privateKey).toString('base64'),
      publicKey: Buffer.from(pair.publicKey).toString('base64'),
    };
    const signed = async (server, method, path, body) => {
      const encoded = body === undefined ? '' : JSON.stringify(body);
      return http(server, method, path, {
        body: encoded,
        headers: {
          Accept: 'application/json, text/plain, */*',
          ...(configuration().webOrigin ? { Referer: configuration().webOrigin + '/' } : {}),
          ...(await signedHeaders(method, path, encoded, signing)),
        },
        timeout: 70000,
        signal: requestAbort.signal,
      });
    };
    // Start the server-side long poll before revealing the QR. The official
    // web client enables its QR after a six-second connection readiness grace.
    // Previously a phone could scan a code whose registration request had not
    // even started (especially with a slow/on-demand QR renderer).
    const request = signed(rts, 'POST', '/api/v1/authentication/qr/mobile_to_web/request', {
      registration_id: registrationId,
      registration_token: registrationToken,
      sign_pub_key: signing.publicKey,
      udid: deviceId,
      ...device(appVersion),
    });
    const settled = request.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const grace = new AbortController();
    let early;
    try {
      early = await Promise.race([
        settled,
        delay(qrReadyDelayMs, null, { signal: grace.signal }).then(() => null),
      ]);
    } finally {
      grace.abort();
    }
    if (early?.error) throw early.error;
    if (!early) {
      // QR content is sensitive: only a private visual artifact, never logs.
      await onQR(
        JSON.stringify({
          registration_id: registrationId,
          registration_token: registrationToken,
          registration_key: Buffer.from(qrKey).toString('base64'),
          version: 1,
        }),
      );
    }
    const outcome = early ?? (await settled);
    if (outcome.error) throw outcome.error;
    const q = outcome.value;
    const reg = decryptRegistration(required(q.result?.registration_data), qrKey);
    const host = (value) => origin(value?.includes('://') ? value : `https://${required(value)}`);
    if (host(reg.cts_host) !== cts || host(reg.rts_host) !== rts)
      throw new ExpressError('REGISTRATION_SERVER_MISMATCH');
    decode(reg.cts_priv_key_body, 32);
    required(reg.cts_pub_key_id);
    await signed(rts, 'GET', '/api/v1/kdc/start');
    await signed(cts, 'GET', '/api/v1/kdc/start');
    await signed(rts, 'POST', '/api/v1/authentication/register_confirm/qr', {
      registration_id: registrationId,
      temp_token: required(q.result.rts_registration_token),
    });
    const confirmation = await signed(cts, 'POST', '/api/v1/ad_integration/register_confirm/qr', {
      rts_registration_id: registrationId,
      temp_token: required(q.result.cts_registration_token),
      ets: true,
    });
    const session = {
      version: 1,
      phase: 'registered',
      server: cts,
      token: required(confirmation.result?.access_token),
      accountId: required(confirmation.result?.user_huid),
      deviceId,
      appVersion,
      createdAt: new Date().toISOString(),
      signing: { ...signing, id: clientId() },
      e2e: { keyId: reg.cts_pub_key_id, privateKey: reg.cts_priv_key_body },
    };
    // Persist the token before optional device setup so a failure can resume without another QR.
    await saveSession(file, session);
    return await completeSetup(file, session, http);
  } finally {
    requestAbort.abort();
    if (qrKey) s.memzero(qrKey);
    await release();
  }
}
