import { mkdir, open, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import QRCode from 'qrcode';
import { defaultSessionPath, loadSession, lockSession } from './session.mjs';
import { login, resumeLogin } from './auth.mjs';
import { ArchiveReader } from './archive-reader.mjs';
import { ExpressError } from './errors.mjs';
import { requestJSON } from './http.mjs';
import { configuration } from './config.mjs';
export async function networkCommand(command, args, v) {
  const file = v.session ?? defaultSessionPath();
  const http = (server, method, path, options) =>
    requestJSON(server, method, path, {
      ...options,
      signal: AbortSignal.any([options?.signal, v.signal].filter(Boolean)),
    });
  if (v.signal?.aborted) throw new ExpressError('CANCELLED');
  if (command === 'auth') {
    if (args[0] === 'status') {
      try {
        const s = await loadSession(file);
        return {
          stored: true,
          phase: s.phase,
          createdAt: s.createdAt,
          server: s.server,
          liveVerified: false,
        };
      } catch (e) {
        if (e.code === 'LOGIN_REQUIRED') return { stored: false, liveVerified: false };
        throw e;
      }
    }
    if (args[0] === 'import-onyx') {
      const { importOnyxSession } = await import('./onyx-import.mjs');
      return importOnyxSession(file, { signal: v.signal });
    }
    if (args[0] === 'resume') return resumeLogin(file, { http });
    if (args[0] !== 'login') throw new ExpressError('UNKNOWN_AUTH_COMMAND');
    if (!v['qr-file']) throw new ExpressError('QR_FILE_REQUIRED');
    let created = false;
    try {
      return await login(file, {
        http,
        appVersion: v['app-version'] ?? configuration().appVersion ?? '3.70.53',
        onQR: async (content) => {
          const path = resolve(v['qr-file']);
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          const png = await QRCode.toBuffer(content, {
            type: 'png',
            width: 600,
            margin: 4,
            errorCorrectionLevel: 'M',
          });
          const handle = await open(
            path,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
          );
          created = true;
          try {
            await handle.writeFile(png);
          } finally {
            await handle.close();
          }
          console.error(
            JSON.stringify({ event: 'qr_ready', expires: 'server-controlled; scan now' }),
          );
        },
      });
    } finally {
      if (created) await unlink(resolve(v['qr-file'])).catch(() => {});
    }
  }
  const release = await lockSession(file, { signal: v.signal });
  let reader;
  const cancel = () => reader?.close();
  v.signal?.addEventListener('abort', cancel, { once: true });
  try {
    const session = await loadSession(file);
    if (v.signal?.aborted) throw new ExpressError('CANCELLED');
    reader = new ArchiveReader(session, { http, signal: v.signal });
    await reader.connect();
    if (command === 'live-chats') {
      const raw = await reader.catalogue();
      return {
        observedAt: new Date().toISOString(),
        coverage: 'catalog_response',
        chats: reader.public(raw.chat_list),
      };
    }
    if (command === 'live-threads') {
      const raw = await reader.threadPage(v.chat);
      return {
        observedAt: new Date().toISOString(),
        coverage: 'single_page',
        threads: reader.public(raw.thread_list),
      };
    }
    if (command === 'live-history') {
      const page = await reader.history(v.chat, {
        cursor: v.cursor ?? null,
        limit: Number(v.limit ?? 50),
        thread: !!v.thread,
      });
      return {
        chatId: v.chat,
        observedAt: page.observedAt,
        coverage: 'single_page',
        nextCursor: page.nextCursor,
        messages: page.records
          .filter((r) => !r.error)
          .map((r) => ({
            ...r.message,
            body: reader.public(r.body),
            verification: r.verification,
          })),
        gaps: page.records
          .filter((r) => r.error)
          .map((r) => ({ id: r.event.sync_id, error: r.error })),
      };
    }
    if (command === 'auth-check')
      return { authenticated: true, checkedAt: new Date().toISOString() };
    throw new ExpressError('UNKNOWN_LIVE_COMMAND');
  } finally {
    v.signal?.removeEventListener('abort', cancel);
    reader?.close();
    await release();
  }
}
