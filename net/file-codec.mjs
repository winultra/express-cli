import { cryptoReady, decode } from './codec.mjs';
import { ExpressError } from './errors.mjs';
export async function decryptFile(
  bytes,
  key,
  { algorithm = 'generic', chunkSize = null, expectedHash = null, expectedSize = null } = {},
) {
  const s = await cryptoReady();
  const input = new Uint8Array(bytes);
  const parts = [];
  try {
    if (algorithm === 'stream') {
      if (input.length < 24 + 17) throw new Error();
      const state = s.crypto_secretstream_xchacha20poly1305_init_pull(input.slice(0, 24), key);
      const size = 2097152 + 17;
      let final = false;
      for (let p = 24; p < input.length; p += size) {
        if (final) throw new Error();
        const value = s.crypto_secretstream_xchacha20poly1305_pull(state, input.slice(p, p + size));
        if (!value) throw new Error();
        parts.push(Buffer.from(value.message));
        if (value.tag === s.crypto_secretstream_xchacha20poly1305_TAG_FINAL) final = true;
        else if (
          value.tag !== s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE &&
          value.tag !== s.crypto_secretstream_xchacha20poly1305_TAG_REKEY
        )
          throw new Error();
      }
      if (!final) throw new ExpressError('FILE_FINAL_TAG_MISSING');
    } else if (algorithm === 'generic') {
      if (input.length < 40) throw new Error();
      const nonce = input.slice(0, 24);
      if (
        chunkSize != null &&
        (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 64 * 1024 * 1024)
      )
        throw new Error();
      const size = chunkSize ? chunkSize + 16 : input.length - 24;
      for (let p = 24; p < input.length; p += size)
        parts.push(Buffer.from(s.crypto_secretbox_open_easy(input.slice(p, p + size), nonce, key)));
    } else throw new ExpressError('UNSUPPORTED_FILE_ALGORITHM');
  } catch (e) {
    if (e instanceof ExpressError) throw e;
    throw new ExpressError('FILE_DECRYPT_FAILED');
  }
  const output = Buffer.concat(parts);
  if (expectedSize != null && output.length !== expectedSize)
    throw new ExpressError('FILE_SIZE_MISMATCH');
  if (expectedHash) {
    const actual = s.crypto_generichash(32, output);
    if (!s.memcmp(actual, decode(expectedHash, 32))) throw new ExpressError('FILE_HASH_MISMATCH');
  }
  return output;
}
