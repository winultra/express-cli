import { ExpressError } from './net/errors.mjs';

export function readableChat(chat) {
  return !chat.left && chat.chat_type !== 'voex_call';
}

// A chat scope includes its threads. An explicit thread scope refreshes only
// that thread, without claiming a complete catalogue scan of its parent.
export function syncScope(store, catalogue, chatIds) {
  const available = new Map(catalogue.map((chat) => [chat.group_chat_id, chat]));
  if (!chatIds) return { chats: catalogue.filter(readableChat), threads: [] };
  const chats = new Map();
  const threads = new Map();
  for (const id of chatIds) {
    const chat = available.get(id);
    if (chat) {
      if (!readableChat(chat)) throw new ExpressError('CHAT_NOT_READABLE');
      chats.set(id, chat);
      continue;
    }
    const thread = store.getEntity('thread', id)?.data;
    if (!thread?.parent_chat_id) throw new ExpressError('UNKNOWN_CHAT_OR_THREAD');
    const parent = available.get(thread.parent_chat_id);
    if (!parent || !readableChat(parent)) throw new ExpressError('CHAT_NOT_READABLE');
    threads.set(id, { id, thread: true, parentId: thread.parent_chat_id, data: thread });
  }
  return { chats: [...chats.values()], threads: [...threads.values()] };
}
