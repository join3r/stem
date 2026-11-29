import { describe, expect, it, vi } from 'vitest';
import { BuildStageClock, early } from '../../src/server/pi/build-stages';

describe('early', () => {
  it('gives the value when read', async () => {
    const read = early(Promise.resolve(42));
    expect(await read()).toBe(42);
  });

  it('throws the rejection where it is read, not before', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const read = early(Promise.reject(new Error('boom')));
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).not.toHaveBeenCalled();
      await expect(read()).rejects.toThrow('boom');
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('runs the work once however often it is read', async () => {
    const work = vi.fn(async () => 'x');
    const read = early(work());
    await read();
    await read();
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe('BuildStageClock', () => {
  it('records the time since the previous mark under each name', () => {
    let t = 1000;
    const clock = new BuildStageClock(() => t);
    t = 1200;
    clock.mark('history');
    t = 1250;
    clock.mark('recall');
    t = 1300;
    clock.mark('history');
    expect(clock.result()).toEqual({ history: 250, recall: 50 });
  });
});
