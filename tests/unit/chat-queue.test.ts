// Messages sent to a chat while its reply runs (server/chat-queue.ts): held on
// the server, sent as one next turn when the reply ends, or steered into it.

import { describe, expect, it, vi } from 'vitest';
import { ChatQueue, type ChatQueueDeps } from '../../src/server/chat-queue';
import type { ChatQueueChanged, StartTurnInput } from '../../src/shared/types';

function harness(opts: { steer?: (turnId: string, text: string) => Promise<string | null> } = {}) {
  const live = new Map<string, string>();
  const started: StartTurnInput[] = [];
  const pushes: ChatQueueChanged[] = [];
  const consumed = new Set<string>();
  let startImpl: (input: StartTurnInput) => Promise<unknown> = async () => ({});
  const deps: ChatQueueDeps = {
    liveTurn: (threadId) => live.get(threadId) ?? null,
    startTurn: async (_caller, input) => {
      started.push(input);
      await startImpl(input);
      return { threadId: input.threadId, turnId: input.turnId };
    },
    steerTurn: opts.steer ?? (async () => 'steer-1'),
    steerConsumed: (id) => consumed.delete(id),
    emit: (p) => pushes.push(p)
  };
  const queue = new ChatQueue(deps);
  return {
    queue,
    live,
    started,
    pushes,
    consumed,
    failStarts: (error: Error) => {
      startImpl = async () => {
        throw error;
      };
    }
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('queueing while a reply runs', () => {
  it('holds messages and sends them together as one turn when the reply ends', async () => {
    const h = harness();
    h.live.set('t1', 'turn-1');
    h.queue.enqueue({ deviceId: 'phone' }, { threadId: 't1', input: 'first', model: 'a' });
    h.queue.enqueue({ deviceId: 'mac' }, { threadId: 't1', input: ' second ', model: 'b' });
    expect(h.started).toHaveLength(0);
    expect(h.queue.list('t1').map((m) => m.text)).toEqual(['first', 'second']);

    h.live.delete('t1');
    h.queue.settled('t1', 'turn-1', 'turn/completed');
    await flush();
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toMatchObject({ threadId: 't1', input: 'first\n\nsecond', model: 'b' });
    expect(h.started[0].turnId).toBeTruthy();
    expect(h.queue.list('t1')).toEqual([]);
    // The change that sent them names the turn, so clients can draw its bubble.
    const sentIds = h.pushes[1].items.map((m) => m.id);
    expect(h.pushes[h.pushes.length - 1]).toEqual({
      threadId: 't1',
      items: [],
      sent: { turnId: h.started[0].turnId, text: 'first\n\nsecond', ids: sentIds }
    });
  });

  it('sends at once when the chat is already idle (the client was stale)', async () => {
    const h = harness();
    h.queue.enqueue(undefined, { threadId: 't1', input: 'hello' });
    await flush();
    expect(h.started.map((s) => s.input)).toEqual(['hello']);
  });

  it('waits for a start still being built before sending', async () => {
    const h = harness();
    const end = h.queue.beginStart('t1');
    h.queue.enqueue(undefined, { threadId: 't1', input: 'next' });
    await flush();
    expect(h.started).toHaveLength(0);
    // The start ended with a live turn: wait for that turn.
    h.live.set('t1', 'turn-1');
    end();
    await flush();
    expect(h.started).toHaveLength(0);
    h.live.delete('t1');
    h.queue.settled('t1', 'turn-1', 'turn/completed');
    await flush();
    expect(h.started.map((s) => s.input)).toEqual(['next']);
  });

  it('sends when a start ended without any turn (it failed or was answered locally)', async () => {
    const h = harness();
    const end = h.queue.beginStart('t1');
    h.queue.enqueue(undefined, { threadId: 't1', input: 'next' });
    end();
    await flush();
    expect(h.started.map((s) => s.input)).toEqual(['next']);
  });

  it('refuses empty messages and a chat with no thread', () => {
    const h = harness();
    expect(() => h.queue.enqueue(undefined, { threadId: 't1', input: '   ' })).toThrow(/empty/);
    expect(() => h.queue.enqueue(undefined, { input: 'x' })).toThrow(/threadId/);
  });

  it('edits and removes queued messages', () => {
    const h = harness();
    h.live.set('t1', 'turn-1');
    const a = h.queue.enqueue(undefined, { threadId: 't1', input: 'a' });
    const b = h.queue.enqueue(undefined, { threadId: 't1', input: 'b' });
    expect(h.queue.update(a.id, 'a2')?.text).toBe('a2');
    expect(h.queue.remove(b.id)).toBe(true);
    expect(h.queue.list('t1').map((m) => m.text)).toEqual(['a2']);
  });

  it('keeps messages that failed to start, held for an explicit send', async () => {
    const h = harness();
    h.failStarts(new Error('backend down'));
    h.queue.enqueue(undefined, { threadId: 't1', input: 'x' });
    await flush();
    await flush();
    expect(h.queue.list('t1').map((m) => m.text)).toEqual(['x']);
    // Held: another turn ending does not loop it.
    h.queue.settled('t1', undefined, 'turn/completed');
    await flush();
    expect(h.started).toHaveLength(1);
  });
});

describe('Stop', () => {
  it('holds the queue and lets the client take the text back', async () => {
    const h = harness();
    h.live.set('t1', 'turn-1');
    h.queue.enqueue(undefined, { threadId: 't1', input: 'one' });
    h.live.delete('t1');
    h.queue.settled('t1', 'turn-1', 'turn/aborted');
    await flush();
    expect(h.started).toHaveLength(0);
    expect(h.queue.take('t1')).toEqual([{ text: 'one', attachments: [] }]);
    expect(h.queue.list('t1')).toEqual([]);
  });

  it('sends a held queue with the next message', async () => {
    const h = harness();
    h.live.set('t1', 'turn-1');
    h.queue.enqueue(undefined, { threadId: 't1', input: 'held' });
    h.live.delete('t1');
    h.queue.settled('t1', 'turn-1', 'turn/aborted');
    h.queue.enqueue(undefined, { threadId: 't1', input: 'new' });
    await flush();
    expect(h.started.map((s) => s.input)).toEqual(['held\n\nnew']);
  });
});

describe('steering', () => {
  it('hands a message to the running turn and drops it once the model reads it', async () => {
    const steer = vi.fn(async () => 'steer-1');
    const h = harness({ steer });
    h.live.set('t1', 'turn-1');
    const m = h.queue.enqueue(undefined, { threadId: 't1', input: 'also check X' });
    expect((await h.queue.steer(m.id))?.state).toBe('steering');
    expect(steer).toHaveBeenCalledWith('turn-1', 'also check X');
    h.queue.steerRead('t1', 'steer-1');
    expect(h.queue.list('t1')).toEqual([]);
    h.live.delete('t1');
    h.queue.settled('t1', 'turn-1', 'turn/completed');
    await flush();
    expect(h.started).toHaveLength(0);
  });

  it('sends an unread steer as the next turn', async () => {
    const h = harness();
    h.live.set('t1', 'turn-1');
    const m = h.queue.enqueue(undefined, { threadId: 't1', input: 'late' });
    await h.queue.steer(m.id);
    h.live.delete('t1');
    h.queue.settled('t1', 'turn-1', 'turn/completed');
    await flush();
    expect(h.started.map((s) => s.input)).toEqual(['late']);
  });

  it('treats a steer read just before the turn ended as delivered', async () => {
    const h = harness();
    h.live.set('t1', 'turn-1');
    const m = h.queue.enqueue(undefined, { threadId: 't1', input: 'read' });
    await h.queue.steer(m.id);
    h.consumed.add('steer-1');
    h.live.delete('t1');
    h.queue.settled('t1', 'turn-1', 'turn/completed');
    await flush();
    expect(h.started).toHaveLength(0);
    expect(h.queue.list('t1')).toEqual([]);
  });

  it('leaves the message queued when there is nothing to steer into', async () => {
    const h = harness({ steer: async () => null });
    h.live.set('t1', 'turn-1');
    const m = h.queue.enqueue(undefined, { threadId: 't1', input: 'x' });
    expect(await h.queue.steer(m.id)).toBeNull();
    expect(h.queue.list('t1')[0].state).toBe('queued');
  });

  it('never steers a message with attachments', async () => {
    const h = harness();
    h.live.set('t1', 'turn-1');
    const m = h.queue.enqueue(undefined, { threadId: 't1', input: 'see', attachments: [{ name: 'a.png', mime: 'image/png', dataBase64: 'AA==' }] });
    expect(m.canSteer).toBe(false);
    expect(m.attachments).toEqual([{ kind: 'image', name: 'a.png' }]);
    expect(await h.queue.steer(m.id)).toBeNull();
  });
});
