// Messages a person sends to a chat while its reply is still running.
//
// The server holds them, not the client: turns run here, so a queue kept in a
// window would be lost to a reload, a quit or a dropped connection, and the
// phone and the desktop could each send their own copy. Every client sees the
// same queue on `chats:queueChanged`.
//
// A queued message waits for the running turn to end, then every queued
// message of that chat goes out together as ONE next turn — three quick
// follow-ups get one answer, not three. The user may instead steer one into the
// running turn (pi's `steer`, see PiRuntime.steerTurn): the model reads it at
// its next tool call. One the model never read before the turn ended goes back
// to queued and is sent with the rest.
//
// A turn the user stopped does not drain the queue: Stop means "wait", and the
// clients pull the queued text back into the composer (take). Anything still
// held goes out with the next message sent to that chat, or on queueSend.

import { randomUUID } from 'node:crypto';
import type { CallerContext } from './ipc/guard';
import { degrade } from './degrade';
import { log } from './log';
import type { ChatQueueChanged, QueuedChatMessage, StartTurnInput, StartTurnResult } from '../shared/types';

/** Bound per chat: a stuck turn must not collect messages without limit. */
export const CHAT_QUEUE_CAP = 20;

interface Entry {
  pub: QueuedChatMessage;
  input: StartTurnInput;
  caller: CallerContext;
  steer?: { steerId: string; turnId: string };
}

export interface ChatQueueDeps {
  /** The running turn's id in `threadId`, '' when running with no id yet, null when idle. */
  liveTurn(threadId: string): string | null;
  /** Start a turn exactly as backend:startTurn would for `caller`. */
  startTurn(caller: CallerContext, input: StartTurnInput): Promise<StartTurnResult>;
  steerTurn?(turnId: string, message: string): Promise<string | null>;
  steerConsumed?(steerId: string): boolean;
  emit(payload: ChatQueueChanged): void;
}

export class ChatQueue {
  private readonly byThread = new Map<string, Entry[]>();
  /** Threads whose turn start is in flight (prompt being built, not yet live). */
  private readonly starting = new Map<string, number>();
  /** Threads whose last turn the user stopped: the queue waits for a send. */
  private readonly held = new Set<string>();

  constructor(private readonly deps: ChatQueueDeps) {}

  /** Whether `threadId` is busy: a turn running, or one being started. */
  busy(threadId: string): boolean {
    return this.deps.liveTurn(threadId) !== null || (this.starting.get(threadId) ?? 0) > 0;
  }

  list(threadId?: string): QueuedChatMessage[] {
    if (threadId) return (this.byThread.get(threadId) ?? []).map((e) => e.pub);
    return [...this.byThread.values()].flat().map((e) => e.pub);
  }

  /**
   * Queue a message for a chat. On an idle chat it (with anything held) starts
   * at once — the client's "still running" was stale — so a send is never lost
   * between a turn ending and the client hearing of it.
   */
  enqueue(caller: CallerContext, input: StartTurnInput): QueuedChatMessage {
    const threadId = input.threadId;
    if (!threadId) throw new Error('A queued message needs the chat it belongs to (threadId).');
    const text = (input.input ?? '').trim();
    const attachments = input.attachments ?? [];
    if (!text && !attachments.length) throw new Error('Nothing to queue: the message is empty.');
    const entries = this.byThread.get(threadId) ?? [];
    if (entries.length >= CHAT_QUEUE_CAP) throw new Error(`This chat already has ${CHAT_QUEUE_CAP} messages waiting.`);
    const { turnId: _clientTurnId, ...rest } = input;
    const entry: Entry = {
      pub: {
        id: randomUUID(),
        threadId,
        text,
        ...(attachments.length
          ? { attachments: attachments.map((a) => ({ kind: a.mime?.startsWith('image/') ? ('image' as const) : ('file' as const), name: a.name })) }
          : {}),
        createdAt: Date.now(),
        state: 'queued',
        canSteer: attachments.length === 0 && !!this.deps.steerTurn,
        ...(caller?.deviceId ? { deviceId: caller.deviceId } : {})
      },
      input: { ...rest, input: text },
      caller
    };
    entries.push(entry);
    this.byThread.set(threadId, entries);
    log('chat.queue', 'message queued', { threadId, id: entry.pub.id, waiting: entries.length });
    // A new send releases a held queue: the person is talking again.
    this.held.delete(threadId);
    this.changed(threadId);
    if (!this.busy(threadId)) void this.drain(threadId);
    return entry.pub;
  }

  /** Edit a queued message's text. Null when it is gone or already steering. */
  update(id: string, text: string): QueuedChatMessage | null {
    const hit = this.find(id);
    if (!hit || hit.entry.pub.state !== 'queued') return null;
    const clean = text.trim();
    if (!clean && !hit.entry.input.attachments?.length) {
      this.remove(id);
      return null;
    }
    hit.entry.pub = { ...hit.entry.pub, text: clean };
    hit.entry.input = { ...hit.entry.input, input: clean };
    this.changed(hit.threadId);
    return hit.entry.pub;
  }

  /** Drop a queued message. A steering one can't be called back from pi. */
  remove(id: string): boolean {
    const hit = this.find(id);
    if (!hit || hit.entry.pub.state !== 'queued') return false;
    this.splice(hit.threadId, (e) => e !== hit.entry);
    return true;
  }

  /**
   * Take a chat's queued messages back (Stop puts them into the composer).
   * Steering ones stay: pi may already be reading them.
   */
  take(threadId: string): { text: string; attachments: StartTurnInput['attachments'] }[] {
    const taken = (this.byThread.get(threadId) ?? []).filter((e) => e.pub.state === 'queued');
    if (!taken.length) return [];
    this.splice(threadId, (e) => !taken.includes(e));
    return taken.map((e) => ({ text: e.pub.text, attachments: e.input.attachments ?? [] }));
  }

  /** Send a chat's held queue now (or once its running turn ends). */
  send(threadId: string): void {
    this.held.delete(threadId);
    if (!this.busy(threadId)) void this.drain(threadId);
  }

  /**
   * Hand one queued message to the running turn. Resolves to the message in
   * its new state, or null when it could not be steered (no running turn, the
   * turn is stopping, it has attachments) — it then stays queued.
   */
  async steer(id: string): Promise<QueuedChatMessage | null> {
    const hit = this.find(id);
    if (!hit || hit.entry.pub.state !== 'queued' || !hit.entry.pub.canSteer || !this.deps.steerTurn) return null;
    const turnId = this.deps.liveTurn(hit.threadId);
    if (!turnId) return null;
    // Mark first: a second press while pi answers must not steer it twice.
    hit.entry.pub = { ...hit.entry.pub, state: 'steering' };
    this.changed(hit.threadId);
    const steerId = await this.deps.steerTurn(turnId, hit.entry.pub.text).catch((error: unknown) => {
      degrade('chat.queue', 'kept a message queued that could not be steered', error);
      return null;
    });
    // The turn may have ended (and drained or re-queued) while pi answered.
    if (!this.find(id)) return null;
    if (!steerId) {
      hit.entry.pub = { ...hit.entry.pub, state: 'queued' };
      this.changed(hit.threadId);
      // The turn ended meanwhile: settled() ran with this one marked steering.
      if (!this.busy(hit.threadId) && !this.held.has(hit.threadId)) void this.drain(hit.threadId);
      return null;
    }
    hit.entry.steer = { steerId, turnId };
    log('chat.queue', 'message steered into the running turn', { threadId: hit.threadId, turnId, id });
    // Already over? settled() saw it as steering without an id: resolve it now.
    if (this.deps.liveTurn(hit.threadId) !== turnId) this.settled(hit.threadId, turnId, 'turn/completed');
    return hit.entry.pub;
  }

  /** The model read a steered message (the runtime's turn/steered event). */
  steerRead(threadId: string, steerId: string): void {
    const entries = this.byThread.get(threadId);
    if (!entries?.some((e) => e.steer?.steerId === steerId)) return;
    this.deps.steerConsumed?.(steerId);
    this.splice(threadId, (e) => e.steer?.steerId !== steerId);
  }

  /** A turn in `threadId` ended: resolve its steers, then send what waits. */
  settled(threadId: string, turnId: string | undefined, method: string): void {
    const entries = this.byThread.get(threadId);
    if (entries?.length) {
      let touched = false;
      for (const entry of entries) {
        if (!entry.steer || (turnId && entry.steer.turnId !== turnId)) continue;
        touched = true;
        if (this.deps.steerConsumed?.(entry.steer.steerId)) {
          entry.pub = { ...entry.pub, state: 'steering' }; // removed below
          entry.steer = { ...entry.steer, steerId: '' };
        } else {
          // Never read: it goes out as (part of) the next turn instead.
          entry.pub = { ...entry.pub, state: 'queued' };
          entry.steer = undefined;
        }
      }
      if (touched) this.splice(threadId, (e) => !(e.steer && e.steer.steerId === ''));
    }
    if (method === 'turn/aborted') {
      // Stopped by the user: hold. The client that pressed Stop takes the text.
      if (this.byThread.get(threadId)?.some((e) => e.pub.state === 'queued')) this.held.add(threadId);
      return;
    }
    if (!this.held.has(threadId) && !this.busy(threadId)) void this.drain(threadId);
  }

  /**
   * Note a turn start in flight for `threadId` (backend:startTurn and drains).
   * Returns the call that ends it; a start that produced no running turn (it
   * failed, or the backend answered by itself) will never settle, so the
   * queue is looked at again then.
   */
  beginStart(threadId: string | undefined): () => void {
    if (!threadId) return () => {};
    this.starting.set(threadId, (this.starting.get(threadId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.starting.get(threadId) ?? 1) - 1;
      if (n > 0) this.starting.set(threadId, n);
      else this.starting.delete(threadId);
      if (!this.held.has(threadId) && !this.busy(threadId) && this.byThread.get(threadId)?.length) void this.drain(threadId);
    };
  }

  /** Start every queued (not steering) message of an idle chat as one turn. */
  private async drain(threadId: string): Promise<void> {
    const ready = (this.byThread.get(threadId) ?? []).filter((e) => e.pub.state === 'queued');
    if (!ready.length || this.busy(threadId)) return;
    const last = ready[ready.length - 1];
    const input: StartTurnInput = {
      // The latest message's settings (model, effort, persona…) win; the texts
      // read as one message, in the order they were sent.
      ...last.input,
      threadId,
      turnId: randomUUID(),
      input: ready.map((e) => e.input.input).filter(Boolean).join('\n\n'),
      attachments: ready.flatMap((e) => e.input.attachments ?? [])
    };
    if (!input.attachments?.length) delete input.attachments;
    const shown = ready.flatMap((e) => e.pub.attachments ?? []);
    this.splice(threadId, (e) => !ready.includes(e), {
      turnId: input.turnId!,
      text: input.input ?? '',
      ids: ready.map((e) => e.pub.id),
      ...(shown.length ? { attachments: shown } : {})
    });
    log('chat.queue', 'sending queued messages as the next turn', { threadId, messages: ready.length });
    const end = this.beginStart(threadId);
    try {
      await this.deps.startTurn(last.caller, input);
    } catch (error) {
      // Back where they were, held: a start that failed would fail again in a
      // loop, and the person can send them on purpose.
      degrade('chat.queue', 'kept queued messages after their turn failed to start', error);
      this.byThread.set(threadId, [...ready, ...(this.byThread.get(threadId) ?? [])]);
      this.held.add(threadId);
      this.changed(threadId);
    } finally {
      end();
    }
  }

  private find(id: string): { threadId: string; entry: Entry } | null {
    for (const [threadId, entries] of this.byThread) {
      const entry = entries.find((e) => e.pub.id === id);
      if (entry) return { threadId, entry };
    }
    return null;
  }

  private splice(threadId: string, keep: (e: Entry) => boolean, sent?: ChatQueueChanged['sent']): void {
    const next = (this.byThread.get(threadId) ?? []).filter(keep);
    if (next.length) this.byThread.set(threadId, next);
    else {
      this.byThread.delete(threadId);
      this.held.delete(threadId);
    }
    this.changed(threadId, sent);
  }

  private changed(threadId: string, sent?: ChatQueueChanged['sent']): void {
    this.deps.emit({ threadId, items: this.list(threadId), ...(sent ? { sent } : {}) });
  }
}
