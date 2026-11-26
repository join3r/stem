// The chat queue, client half: messages sent while a chat's reply runs wait on
// the server (server/chat-queue.ts) and every client shows the same rows. This
// module keeps the window's copy of each chat's queue and draws the user bubble
// of a turn the server started from the queue — that turn has no client send
// behind it, so nothing else would until the reply settles and history is read.

import { useSyncExternalStore } from 'react';
import type { ChatMessage, ChatQueueChanged, QueuedChatMessage } from '../../shared/types';
import type { SessionCore } from './turns';

const NONE: QueuedChatMessage[] = [];

/** Per-thread queues as the server last pushed them. */
export class ChatQueueStore {
  private byThread: Record<string, QueuedChatMessage[]> = {};
  private listeners = new Set<() => void>();

  get(threadId: string | null | undefined): QueuedChatMessage[] {
    return (threadId && this.byThread[threadId]) || NONE;
  }

  set(threadId: string, items: QueuedChatMessage[]): void {
    if (!items.length && !this.byThread[threadId]) return;
    const next = { ...this.byThread };
    if (items.length) next[threadId] = items;
    else delete next[threadId];
    this.byThread = next;
    for (const listener of [...this.listeners]) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export function useChatQueue(store: ChatQueueStore, threadId: string | null | undefined): QueuedChatMessage[] {
  return useSyncExternalStore(
    (cb) => store.subscribe(cb),
    () => store.get(threadId)
  );
}

/** Whether the connected server has the chat queue. Asked once per window. */
let supported: Promise<boolean> | null = null;
export function chatQueueSupported(): Promise<boolean> {
  supported ??= window.stem
    .serverChannels()
    .then((list) => list.includes('chats:enqueue'))
    .catch(() => false);
  return supported;
}

/**
 * The id of the user bubble drawn for a turn the queue started. A history read
 * that lands while that turn runs matches it to the saved message by turn id
 * (pi) or by this id (the fake backend), so it is never drawn twice.
 */
export const queuedTurnBubbleId = (turnId: string): string => `user-${turnId}`;

/**
 * Apply one `chats:queueChanged` push: store the rows and, when it sent the
 * queue as the next turn, draw that turn into the slice under `key` (null when
 * this window does not show the thread). A start that failed brings its
 * messages back with the same ids; the drawn turn is taken down again then.
 */
export function applyChatQueueChange(
  core: SessionCore,
  queues: ChatQueueStore,
  drains: Map<string, { turnId: string; ids: string[] }>,
  change: ChatQueueChanged,
  key: string | null
): void {
  queues.set(change.threadId, change.items);
  const drain = drains.get(change.threadId);
  if (drain && change.items.some((item) => drain.ids.includes(item.id))) {
    drains.delete(change.threadId);
    if (key) {
      core.store.patch(key, (s) => {
        const hasReply = s.messages.some((m) => m.runtimeTurnId === drain.turnId && m.role === 'assistant');
        if (hasReply) return {};
        return {
          messages: s.messages.filter((m) => m.id !== queuedTurnBubbleId(drain.turnId)),
          ...(s.activeTurnId === drain.turnId ? { running: false, activeTurnId: null, status: 'idle' as const } : {})
        };
      });
    }
  }
  const sent = change.sent;
  if (!sent) return;
  drains.set(change.threadId, { turnId: sent.turnId, ids: sent.ids });
  if (!key || !core.store.getThread(key)) return;
  // Already settled (the events raced this push): the history read shows it.
  if (core.settledTurns.consume(sent.turnId)) return;
  const bubble: ChatMessage = {
    id: queuedTurnBubbleId(sent.turnId),
    role: 'user',
    content: sent.text,
    runtimeTurnId: sent.turnId,
    createdAt: new Date().toISOString(),
    ...(sent.attachments?.length
      ? { attachments: sent.attachments.map((a) => ({ kind: a.kind, ...(a.name ? { name: a.name } : {}) })) }
      : {})
  };
  core.store.patch(key, (s) => {
    if (s.messages.some((m) => m.id === bubble.id)) return {};
    // The reply may have begun streaming before this push was applied: the
    // bubble goes ahead of it.
    const replyAt = s.messages.findIndex((m) => m.runtimeTurnId === sent.turnId);
    const messages =
      replyAt === -1 ? [...s.messages, bubble] : [...s.messages.slice(0, replyAt), bubble, ...s.messages.slice(replyAt)];
    return { messages, running: true, activeTurnId: sent.turnId, status: 'running' as const, activity: null, activities: [] };
  });
}
