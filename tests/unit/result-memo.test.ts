import { describe, expect, it } from 'vitest';
import { createResultMemo, memoKey } from '../../src/server/recall/result-memo';

describe('createResultMemo', () => {
  it('computes once per key and hands back the remembered value', async () => {
    const memo = createResultMemo<number>({ max: 10, ttlMs: 1000 });
    let calls = 0;
    const compute = async () => ++calls;
    expect(await memo.get('a', compute)).toBe(1);
    expect(await memo.get('a', compute)).toBe(1);
    expect(await memo.get('b', compute)).toBe(2);
  });

  it('forgets entries past their age', async () => {
    let t = 0;
    const memo = createResultMemo<string>({ max: 10, ttlMs: 100, now: () => t });
    await memo.set('k', Promise.resolve('old'));
    t = 101;
    expect(memo.peek('k')).toBeUndefined();
  });

  it('drops the least recently used entry past its size', async () => {
    const memo = createResultMemo<number>({ max: 2, ttlMs: 1000 });
    await memo.set('a', Promise.resolve(1));
    await memo.set('b', Promise.resolve(2));
    memo.peek('a');
    await memo.set('c', Promise.resolve(3));
    expect(memo.peek('b')).toBeUndefined();
    expect(await memo.peek('a')).toBe(1);
    expect(await memo.peek('c')).toBe(3);
  });

  it('never remembers a rejection', async () => {
    const memo = createResultMemo<number>({ max: 10, ttlMs: 1000 });
    await expect(memo.get('k', () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    await Promise.resolve();
    expect(memo.peek('k')).toBeUndefined();
    expect(await memo.get('k', async () => 5)).toBe(5);
  });

  it('keys differ whenever any part differs', () => {
    expect(memoKey('m', 'ab', 'c')).not.toBe(memoKey('m', 'a', 'bc'));
    expect(memoKey('m', null, 'x')).toBe(memoKey('m', undefined, 'x'));
  });
});
