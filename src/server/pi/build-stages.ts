// Helpers for buildMessage, the work between Send and the prompt reaching the
// model. Pure, so they can be tested without a runtime.

/**
 * Start `promise` now and read it later. Calling the returned function gives
 * the value, or throws the rejection at that point, as if the work had been
 * started there. Until then a rejection is held, so a promise whose reader
 * never runs (the turn failed earlier) is not an unhandled rejection.
 */
export function early<T>(promise: Promise<T>): () => Promise<T> {
  const settled = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
  return async () => {
    const result = await settled;
    if (!result.ok) throw result.error;
    return result.value;
  };
}

/**
 * Where buildMessage's time went: each mark records the milliseconds since the
 * previous one under its name. Stages overlap with work started earlier
 * (recall, skills, early reads), so a stage is the wait at that point, not the
 * cost of the work named.
 */
export class BuildStageClock {
  private last: number;
  private readonly stages: Record<string, number> = {};

  constructor(private readonly now: () => number = () => Date.now()) {
    this.last = now();
  }

  mark(name: string): void {
    const t = this.now();
    this.stages[name] = (this.stages[name] ?? 0) + (t - this.last);
    this.last = t;
  }

  result(): Record<string, number> {
    return { ...this.stages };
  }
}
