import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { FactRerankStatus, RetrievalSettings } from '../../shared/types';
import type { EmbedWorkerManager } from './embed-manager';
import type { FactRerankClient } from './retrieval';
import type { LocalRerankModelSpec } from './rerank-catalog';
import { RerankUnavailableError, type RerankOptions, type RerankResult } from './rerank';
import { createResultMemo, memoKey } from './result-memo';
import { clipCodePoints, FACT_QUERY_CURRENT_MARKER, FACT_QUERY_PREFIX, formatFactQuery } from './fact-query';
import { GTE_EMBED_MODELS, usesGteMemory } from '../../shared/recall-recommended';

import { GTE_MEMORY_FILES } from './gte-model-artifact';
import { GTE_MEMORY_ID } from '../../shared/recall-recommended';
export { GTE_MEMORY_FILES } from './gte-model-artifact';
export { GTE_MEMORY_ID } from '../../shared/recall-recommended';

// Unchanged by the 20261021 release: its training held fact scores to epoch2,
// and at this floor its fact benchmarks matched epoch2's within a few percent.
export const GTE_FACT_FLOOR = -1.6370911598205566;
// The skill floors belong to the 20261021 weights (gte-model-artifact.ts) and
// were measured on 815 real turns that training never saw
// (recall-bench/gte-skill-train-20261010, gold-v3, production query and
// shortlist), scored both on macOS and in the Linux server image: the q8 graph's
// logits differ between the two by up to several points on some pairs (epoch2
// as much), so each floor sits where both platforms agree.
//
// Lowered 2026-11-06 because a wrong load turned out to be cheap. Judging 100 real
// VPS turns that inlined a skill: the model followed 13 of 14 fitting skills and
// acted on none of the 71 that did not fit. So a wrong load costs ~700 tokens,
// not a wrong action, and the floors now buy recall at about one wrong-load turn
// in nine instead of one in fifty. Linux only; macOS was not re-scored.
// A skill without example requests is scored on its description alone:
// Linux 42/81 needed skills served with 76 wrong-load turns (was −3.25: 36 with 21).
export const GTE_SKILL_FLOOR = -4.5;
// A skill with example requests is scored as the best of its description and
// each example (skills/examples.ts). Linux 51/81 served with 89 wrong-load
// turns (was −0.5: 44 with 17; −4.5 would serve 55 with 178). Raising the inline
// cap from 2 to 3 or 4 served one more turn at most, so it stays at 2.
export const GTE_SKILL_EXAMPLE_FLOOR = -3.5;

// Head-cap for the current message inside GTE rerank queries (both facts and
// skills). Attention scales quadratically with length (3000–6000-char pastes
// took 14–32 s and hit the 30 s rerank timeout); capping the current message at
// 1,500 code points (~440 tokens) keeps embeddings and LLM prompts untouched,
// preserves prior-turn context in contextual fact queries, produced 0 fact-gate
// flips on bench1+bench2, and cut long-turn skill wrong-loads from 7 to 4.
export const GTE_MAX_CURRENT_CHARS = 1_500;

export function capGteQuery(query: string, maxCurrentChars = GTE_MAX_CURRENT_CHARS): string {
  if (query.startsWith(FACT_QUERY_PREFIX)) {
    const sep = query.indexOf(FACT_QUERY_CURRENT_MARKER, FACT_QUERY_PREFIX.length);
    if (sep !== -1) {
      const currentStart = sep + FACT_QUERY_CURRENT_MARKER.length;
      if (query.length - currentStart <= maxCurrentChars) return query;
      return query.slice(0, currentStart) + clipCodePoints(query.slice(currentStart), maxCurrentChars);
    }
  }
  return clipCodePoints(query, maxCurrentChars);
}

export async function verifyGteFactModel(directory: string): Promise<void> {
  if (!isAbsolute(directory)) throw new Error('The GTE fact model directory must be absolute');
  for (const [file, expected] of Object.entries(GTE_MEMORY_FILES)) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(directory, file))) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw new Error(`GTE fact model does not match the pinned release: ${file}`);
  }
}

/** The installed files never override an explicit dropdown choice. */
export function gteMemoryEligible(r: RetrievalSettings): boolean {
  return usesGteMemory(r)
    && r.embeddings.mode === 'local' && GTE_EMBED_MODELS.includes(r.embeddings.localModel);
}

export function createGteMemory(deps: {
  directory: string;
  manager: EmbedWorkerManager;
  getSettings: () => Promise<RetrievalSettings>;
  onFailure: (error: unknown) => void;
  /** Managed installations fetch the pinned release only while the settings select it. */
  prepare?: (directory: string, options: { signal: AbortSignal; onProgress: (percent: number) => void }) => Promise<void>;
  onProgress?: () => void;
  /** Test seam; production always verifies the pinned files above. */
  verify?: (directory: string) => Promise<void>;
}): { start(): void; retry(): void; resolve(): Promise<FactRerankClient | null>; status(): Promise<FactRerankStatus>; dispose(): void } {
  let started = false;
  let verified = false;
  let disposed = false;
  let verificationError: string | undefined;
  let preparation: AbortController | undefined;
  let progressPct: number | undefined;
  let generation = 0;
  let retryWorker = false;
  // Remembered pair scores (result-memo.ts). Ten minutes covers a draft typed
  // and sent; 4,000 pairs is about eighty turns' worth.
  const pairScores = createResultMemo<number>({ max: 4_000, ttlMs: 10 * 60_000 });
  const spec: LocalRerankModelSpec = {
    id: GTE_MEMORY_ID,
    repo: GTE_MEMORY_ID,
    localPath: deps.directory,
    dtype: 'q8',
    approxSizeMB: 342,
    label: 'Stem GTE Memory',
    scoring: 'gte-scalar',
    minRelevantScore: GTE_SKILL_FLOOR,
    factGateScore: GTE_FACT_FLOOR
  };
  const ready = () => {
    const s = deps.manager.rerankStatus();
    return !disposed && verified && s.model === spec.id && s.state === 'ready';
  };
  const client: FactRerankClient = {
    modelId: spec.id,
    factQuery: formatFactQuery,
    maxFacts: 16,
    scoresPairsIndependently: true,
    async available() { return ready(); },
    async minRelevantScore() { return ready() ? spec.minRelevantScore : null; },
    async factGateScore() { return ready() ? spec.factGateScore : null; },
    async skillExampleFloor() { return ready() ? GTE_SKILL_EXAMPLE_FLOOR : null; },
    async rerank(query, docs, topN, opts) {
      if (!ready()) throw new RerankUnavailableError('GTE fact model is not ready');
      return docs.length ? rerankRemembered(query, docs, topN, opts) : [];
    }
  };
  // Each pair is scored alone (embed-worker.ts scoreGtePairOnce), so a pair's
  // score does not depend on the request it came in: pairs a draft already scored
  // (PiRuntime.prefetchTurn) are reused, the rest go to the worker in one
  // request, and the result is ordered exactly as the worker orders it.
  async function rerankRemembered(
    rawQuery: string,
    docs: string[],
    topN: number,
    opts?: RerankOptions
  ): Promise<RerankResult[]> {
    if (opts?.signal?.aborted) throw new Error('local reranker: aborted');
    const query = capGteQuery(rawQuery);
    const scores: Array<Promise<number>> = [];
    const missing: string[] = [];
    const missingKeys: string[] = [];
    const fresh = new Map<string, Promise<number>>();
    const waiting: Array<{ slot: number; resolve: (score: number) => void; reject: (error: unknown) => void }> = [];
    let reusedKnown = false;
    for (const doc of docs) {
      const key = memoKey(spec.id, query, doc);
      const known = pairScores.peek(key) ?? fresh.get(key);
      if (known) {
        reusedKnown = true;
        scores.push(known);
        continue;
      }
      const slot = missing.length;
      missing.push(doc);
      missingKeys.push(key);
      // Filled below, once the request for the missing pairs exists.
      const pending = new Promise<number>((resolve, reject) => {
        waiting.push({ slot, resolve, reject });
      });
      fresh.set(key, pending);
      scores.push(pending);
    }
    // A real turn sharing in-flight prefetch pairs must not starve them behind
    // its own turn-priority work: promote any in-flight prefetch reranks now.
    if (reusedKnown && (opts?.priority ?? 'turn') === 'turn') {
      deps.manager.promoteReranks?.();
    }
    if (missing.length) {
      const request = opts
        ? deps.manager.rerank(query, missing, missing.length, opts)
        : deps.manager.rerank(query, missing, missing.length);
      for (let i = 0; i < missingKeys.length; i++) {
        pairScores.set(missingKeys[i], fresh.get(missingKeys[i])!);
      }
      request.then(
        (results) => {
          const bySlot = new Map(results.map((r) => [r.index, r.score]));
          for (const w of waiting) {
            const score = bySlot.get(w.slot);
            if (score === undefined) w.reject(new Error('GTE returned no score for a pair'));
            else w.resolve(score);
          }
        },
        (error: unknown) => {
          for (const w of waiting) w.reject(error);
        }
      );
    }
    const values = await Promise.all(scores);
    // The worker's own order: index order, then a stable sort by score.
    return values
      .map((score, index) => ({ index, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topN);
  }
  function start(): void {
    if (started || disposed) return;
    started = true;
    const run = ++generation;
    const controller = new AbortController();
    preparation = controller;
    const active = () => !disposed && run === generation;
    void (async () => {
      if (deps.prepare) {
        const eligible = gteMemoryEligible(await deps.getSettings());
        if (!active()) return;
        if (!eligible) { started = false; preparation = undefined; return; }
        await deps.prepare(deps.directory, {
          signal: controller.signal,
          onProgress(percent) {
            if (!active()) return;
            progressPct = percent;
            deps.onProgress?.();
          }
        });
      }
      if (!active()) return;
      await (deps.verify ?? verifyGteFactModel)(deps.directory);
      if (!active()) return;
      verified = true;
      preparation = undefined;
      progressPct = undefined;
      const eligible = gteMemoryEligible(await deps.getSettings());
      if (active() && eligible) deps.manager.ensureRerank(spec);
    })().catch((error) => {
      // quiet: active failures go to onFailure (log/activity/UI); cancelled generations no longer own the selection.
      if (active()) {
        preparation = undefined;
        progressPct = undefined;
        verificationError = error instanceof Error ? error.message : String(error);
        deps.onFailure(error);
      }
    });
  }
  async function resolve(): Promise<FactRerankClient | null> {
    if (disposed) return null;
    const eligible = gteMemoryEligible(await deps.getSettings());
    if (disposed) return null;
    if (!eligible) {
      retryWorker = false;
      if (deps.prepare && !verified && started) {
        ++generation;
        preparation?.abort();
        preparation = undefined;
        progressPct = undefined;
        verificationError = undefined;
        started = false;
      }
      if (deps.manager.rerankStatus().state !== 'idle') deps.manager.reconfigureRerank(null);
      return null;
    }
    start();
    if (!verified) return null;
    if (retryWorker) {
      retryWorker = false;
      deps.manager.ensureRerank(spec, { force: true });
    } else deps.manager.ensureRerank(spec);
    return ready() ? client : null;
  }
  return {
    start,
    retry() {
      if (disposed) return;
      if (verified && deps.manager.rerankStatus().state === 'error') retryWorker = true;
      if (!verificationError) return;
      verificationError = undefined;
      started = false;
      start();
    },
    resolve,
    async status() {
      await resolve();
      const settings = await deps.getSettings();
      const selected = settings.reranker.mode === 'local' && settings.reranker.factModel === spec.id;
      const availability = deps.prepare
        ? { installed: !disposed && verified, downloadable: !disposed }
        : { installed: !disposed };
      if (disposed || !selected) return { ...availability, status: { model: spec.id, state: 'idle' } };
      const error = !gteMemoryEligible(settings)
        ? 'Stem GTE Memory requires built-in EmbeddingGemma 2 or Qwen3 Embedding 0.6B.' : verificationError;
      return {
        ...availability,
        status: error ? { model: spec.id, state: 'error', error }
          : progressPct !== undefined ? { model: spec.id, state: 'downloading', progressPct }
          : !verified ? { model: spec.id, state: 'loading' }
            : { ...deps.manager.rerankStatus(), model: spec.id }
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      ++generation;
      preparation?.abort();
      deps.manager.dispose();
    }
  };
}
