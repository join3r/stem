// Remembered results of the retrieval work a turn does before its prompt goes
// out: the query embedding, each GTE (query, document) score, the skill
// picker's answer. Composing a message lets the server run that work on the
// draft (PiRuntime.prefetchTurn); when the sent text matches, the turn finds the
// answers here instead of waiting for them.
//
// Keys are the exact inputs (model, query text, document text), so a hit is the
// value the same call would compute now: one GTE pair is scored alone in its
// own forward pass, which makes its score a property of the pair (measured
// bit-identical across runs, thread counts and sessions on the server CPU,
// 2026-11-29). Anything that changed (the text, the facts, a model) is a
// different key and is computed fresh. Entries hold promises, so a turn that
// starts while the draft's run is still going waits for that run instead of
// doing the work twice; a rejected promise is dropped, never remembered.

export interface ResultMemo<T> {
  /** The remembered (or in-flight) value for `key`, else undefined. */
  peek(key: string): Promise<T> | undefined;
  /** Remember `value` under `key` and hand it back. */
  set(key: string, value: Promise<T>): Promise<T>;
  /** peek, else set(compute()). */
  get(key: string, compute: () => Promise<T>): Promise<T>;
  clear(): void;
  size(): number;
}

export function createResultMemo<T>(opts: { max: number; ttlMs: number; now?: () => number }): ResultMemo<T> {
  const now = opts.now ?? (() => Date.now());
  // Map order is insertion order: re-inserting on a hit keeps it LRU.
  const entries = new Map<string, { value: Promise<T>; at: number }>();

  function peek(key: string): Promise<T> | undefined {
    const hit = entries.get(key);
    if (!hit) return undefined;
    if (now() - hit.at > opts.ttlMs) {
      entries.delete(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, hit);
    return hit.value;
  }

  function set(key: string, value: Promise<T>): Promise<T> {
    const entry = { value, at: now() };
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > opts.max) {
      const oldest = entries.keys().next().value as string;
      entries.delete(oldest);
    }
    value.catch(() => {
      // quiet: the caller that awaits `value` sees the rejection; the memo only forgets it.
      if (entries.get(key) === entry) entries.delete(key);
    });
    return value;
  }

  return {
    peek,
    set,
    get(key, compute) {
      return peek(key) ?? set(key, compute());
    },
    clear: () => entries.clear(),
    size: () => entries.size
  };
}

/** One key from several exact inputs; NUL never appears in the text we key on. */
export function memoKey(...parts: Array<string | number | null | undefined>): string {
  return parts.map((p) => (p === null || p === undefined ? '' : String(p))).join('\u0000');
}
