import sodium from 'libsodium-wrappers-sumo';
import { ExpressError, required } from './errors.mjs';
export async function cryptoReady() {
  await sodium.ready;
  return sodium;
}
export function decode(value, length) {
  try {
    const b = sodium.from_base64(required(value), sodium.base64_variants.ORIGINAL);
    if (length && b.length !== length) throw new Error();
    return b;
  } catch {
    throw new ExpressError('INVALID_KEY_ENCODING');
  }
}
export function decryptRegistration(encoded, key) {
  try {
    const b = decode(encoded);
    return JSON.parse(sodium.crypto_secretbox_open_easy(b.slice(24), b.slice(0, 24), key, 'text'));
  } catch {
    throw new ExpressError('REGISTRATION_DECRYPT_FAILED');
  }
}
export function decryptEvent(event, e2e, senderPublic) {
  const wrapped =
    event.key?.key_id === e2e.keyId ? event.key : event.keys?.find((k) => k.key_id === e2e.keyId);
  if (!wrapped) throw new ExpressError('MESSAGE_KEY_UNAVAILABLE');
  if (!['xsalsa20:xchacha20_aead_ietf', 'xsalsa20', 'xsalsa20:chacha20'].includes(wrapped.algo))
    throw new ExpressError('UNSUPPORTED_MESSAGE_ALGORITHM');
  let key;
  try {
    const box = decode(wrapped.key);
    const bytes = decode(event.payload);
    key = sodium.crypto_box_open_easy(
      box.slice(24),
      box.slice(0, 24),
      senderPublic,
      decode(e2e.privateKey, 32),
    );
    const plain =
      wrapped.algo !== 'xsalsa20:xchacha20_aead_ietf'
        ? sodium.crypto_secretbox_open_easy(bytes.slice(24), bytes.slice(0, 24), key, 'text')
        : sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
            null,
            bytes.slice(24),
            `${required(event.group_chat_id)}:${required(event.sync_id)}`,
            bytes.slice(0, 24),
            key,
            'text',
          );
    const value = JSON.parse(plain);
    if (typeof value === 'string') return { body: value };
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new ExpressError('MESSAGE_DECRYPT_FAILED');
  } finally {
    if (key) sodium.memzero(key);
  }
}
const string = (v) => (typeof v === 'string' ? v : null);
export function normalize(event, body) {
  const at =
    typeof event.inserted_at === 'number' ? event.inserted_at : Date.parse(event.inserted_at);
  if (!Number.isSafeInteger(at) || at < 0) throw new ExpressError('INVALID_EVENT_TIME');
  const attachments = [];
  const file = body.payload;
  if (file && typeof file === 'object' && file.file_id)
    attachments.push({
      id: string(file.file_id),
      name: string(file.file_name),
      mime: string(file.mime_type),
    });
  return {
    id: required(event.sync_id),
    at,
    authorId: string(event.sender),
    author: null,
    text: string(body.body),
    event: string(event.event_type),
    replyId: string(body.reply?.sync_id ?? body.reply?.source_sync_id),
    thread: !!event.meta?.thread_started,
    deleted: !!event.deleted_at,
    mentions: (Array.isArray(body.mentions) ? body.mentions : []).map((m) => ({
      type: string(m.mention_type),
      userId: string(m.mention_data?.user_huid),
      name: string(m.mention_data?.name),
    })),
    attachments,
  };
}

export function unwrapEventKey(event, e2e, senderPublic) {
  const wrapped =
    event.key?.key_id === e2e.keyId ? event.key : event.keys?.find((k) => k.key_id === e2e.keyId);
  if (!wrapped) throw new ExpressError('MESSAGE_KEY_UNAVAILABLE');
  try {
    const box = decode(wrapped.key);
    return sodium.crypto_box_open_easy(
      box.slice(24),
      box.slice(0, 24),
      senderPublic,
      decode(e2e.privateKey, 32),
    );
  } catch {
    throw new ExpressError('MESSAGE_KEY_DECRYPT_FAILED');
  }
}
export function verifySignature(event, key) {
  if (!event.signature) return 'absent';
  if (!key) return 'key_unavailable';
  if (event.signature.sign_algo !== 'ed25519') return 'unsupported';
  try {
    return sodium.crypto_sign_verify_detached(
      decode(event.signature.sign, 64),
      event.event_type === 'app_event' ? event.payload.event : event.payload,
      decode(key.body, 32),
    )
      ? 'verified'
      : 'invalid';
  } catch {
    return 'invalid';
  }
}
