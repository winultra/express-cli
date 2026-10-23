import { configuration } from './config.mjs';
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
  { created = Math.floor(Date.now() / 1000), nonce } = {},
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
const device = (appVersion) => ({
  app_version: required(appVersion),
  device: 'Express CLI',
  device_software: process.platform,
  manufacturer: 'Express CLI',
  platform: 'web',
  locale: 'ru',
  platform_package_id: configuration().platformPackageId,
  device_meta: {
    pushes: false,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    permissions: { notifications: false },
  },
  device_hostname: null,
});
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
    http = requestJSON,
  } = {},
) {
  if (!rts || !cts) throw new ExpressError('SERVER_CONFIGURATION_REQUIRED');
  rts = origin(rts);
  cts = origin(cts);
  required(appVersion);
  if (typeof onQR !== 'function') throw new ExpressError('QR_HANDLER_REQUIRED');
  const release = await lockSession(file);
  const s = await cryptoReady();
  let qrKey;
  try {
    // Re-authentication is explicit; never silently replace a stored session.
    try {
      await loadSession(file);
      throw new ExpressError('SESSION_ALREADY_EXISTS');
    } catch (e) {
      if (e.code !== 'LOGIN_REQUIRED') throw e;
    }
    const registrationId = randomUUID(),
      registrationToken = Buffer.from(s.randombytes_buf(64)).toString('base64'),
      deviceId = randomUUID();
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
        headers: await signedHeaders(method, path, encoded, signing),
        timeout: 70000,
      });
    };
    // QR content is sensitive. It goes only to the caller's private visual artifact, never logs.
    await onQR(
      JSON.stringify({
        registration_id: registrationId,
        registration_token: registrationToken,
        registration_key: Buffer.from(qrKey).toString('base64'),
        version: 1,
      }),
    );
    const q = await signed(rts, 'POST', '/api/v1/authentication/qr/mobile_to_web/request', {
      ...device(appVersion),
      registration_id: registrationId,
      registration_token: registrationToken,
      sign_pub_key: signing.publicKey,
      udid: deviceId,
    });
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
      signing: { ...signing, id: randomUUID() },
      e2e: { keyId: reg.cts_pub_key_id, privateKey: reg.cts_priv_key_body },
    };
    // Persist the token before optional device setup so a failure can resume without another QR.
    await saveSession(file, session);
    return await completeSetup(file, session, http);
  } finally {
    if (qrKey) s.memzero(qrKey);
    await release();
  }
}
