export function entityAssets(store, kind, id, entity) {
  for (const field of ['avatar', 'avatar_preview', 'corp_avatar']) {
    const url = entity?.[field];
    if (typeof url === 'string' && url)
      store.asset({ kind: 'avatar', url, encrypted: false }, kind, id, field);
  }
}
export function recordAssets(store, chatId, record) {
  if (!record.body) return;
  const body = record.body,
    owner = JSON.stringify([chatId, record.event.sync_id]);
  if (body.sticker && typeof body.sticker.link === 'string')
    store.asset(
      { kind: 'sticker', url: body.sticker.link, encrypted: false },
      'message',
      owner,
      'sticker',
    );
  const files = [
    ...(Array.isArray(body.files) ? body.files : []),
    ...(body.payload && typeof body.payload === 'object' ? [body.payload] : []),
  ];
  for (const f of files) {
    const base = {
      kind: body.type ?? f.type ?? 'file',
      name: f.file_name ?? f.name ?? null,
      mime: f.file_mime_type ?? f.mime_type ?? null,
      size: f.file_size ?? null,
      chatId,
      messageId: record.event.sync_id,
      file: f,
    };
    const url = f.file ?? f.content ?? (body.type === 'sticker' ? f.url : null);
    if (typeof url === 'string' && url)
      store.asset({ ...base, url, encrypted: body.type !== 'sticker' }, 'message', owner);
    const preview = f.file_preview ?? f.content_shapes?.preview ?? f.url_preview;
    if (typeof preview === 'string' && preview)
      store.asset(
        { ...base, size: null, url: preview, preview: true, encrypted: body.type !== 'sticker' },
        'message',
        owner,
        'preview',
      );
    if (!url && (f.file_id || f.id))
      store.asset({ ...base, fileId: f.file_id ?? f.id, encrypted: true }, 'message', owner);
  }
}
export function fileAssets(store, chatId, file) {
  const id = String(file.id),
    meta = file.meta ?? {},
    messageId = meta.sync_id ?? null;
  // Migrate the initial file-service projection that mistook ciphertext size for plaintext size.
  store.db
    .prepare(
      "UPDATE assets SET status='superseded',reason='FILE_SIZE_SEMANTICS_UPDATED' WHERE json_extract(json,'$.fileId')=? AND json_extract(json,'$.chatId')=? AND json_extract(json,'$.file.key') IS NOT NULL AND json_type(json,'$.ciphertextSize') IS NULL",
    )
    .run(id, chatId);
  store.entity('file', JSON.stringify([chatId, id]), file);
  const ownerKind = messageId ? 'message' : 'chat',
    ownerId = messageId ? JSON.stringify([chatId, messageId]) : chatId;
  const kind =
    meta.kind === 'media'
      ? file.mime_type?.startsWith('image/')
        ? 'image'
        : file.mime_type?.startsWith('video/')
          ? 'video'
          : file.mime_type?.startsWith('audio/')
            ? 'audio'
            : 'file'
      : (meta.kind ?? 'file');
  // File-service file_size measures ciphertext (unlike message payload file_size).
  const descriptor = {
    kind,
    name: file.file_name ?? null,
    mime: file.mime_type ?? null,
    size: null,
    ciphertextSize: file.file_size ?? null,
    chatId,
    messageId,
    fileId: id,
    file: { ...meta, file_hash: meta.file_hash, file_name: file.file_name },
    encrypted: true,
  };
  if (typeof file.content === 'string')
    store.asset({ ...descriptor, url: file.content }, ownerKind, ownerId, 'file_service');
  if (typeof file.content_shapes?.preview === 'string')
    store.asset(
      { ...descriptor, size: null, url: file.content_shapes.preview, preview: true },
      ownerKind,
      ownerId,
      'preview',
    );
}
