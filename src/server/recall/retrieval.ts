import type { EmbeddingsClient } from './embeddings';
import { createResultMemo, memoKey } from './result-memo';
import type { RerankClient } from './rerank';
import type { FactRerankStatus } from '../../shared/types';
import { GTE_MEMORY_ID } from '../../shared/recall-recommended';

/** Facts may add context and a cap; skill selection uses the same model with its own floor. */
export interface FactRerankClient extends RerankClient {
  readonly modelId?: string;
  readonly factQuery?: (current: string, previous: readonly string[]) => string;
  readonly maxFacts?: number;
}

// App-global registry for the retrieval clients (embeddings + reranker). Set once
// from main after the runtime is up; read by both the fact-ranking path (inject)
// and the consolidation-clustering path. Null = not configured, so callers degrade
// gracefully — recency injection / naive size-chunking — rather than failing.

let embeddingsClient: EmbeddingsClient | null = null;
let rerankClient: RerankClient | null = null;
let factRerankResolver: (() => Promise<FactRerankClient | null>) | null = null;
let factStatusResolver: (() => Promise<FactRerankStatus>) | null = null;
let factRetry: (() => void) | null = null;

export function setRetrievalClients(clients: {
  embeddings?: EmbeddingsClient | null;
  rerank?: RerankClient | null;
  factRerank?: () => Promise<FactRerankClient | null>;
  factStatus?: () => Promise<FactRerankStatus>;
  retryFactRerank?: () => void;
}): void {
  embeddingsClient = clients.embeddings ? rememberQueryEmbeddings(clients.embeddings) : null;
  rerankClient = clients.rerank ?? null;
  factRerankResolver = clients.factRerank ?? null;
  factStatusResolver = clients.factStatus ?? null;
  factRetry = clients.retryFactRerank ?? null;
}

export function retryFactRerank(): void { factRetry?.(); }

/**
 * Query embeddings, remembered per `(model, exact text)` (result-memo.ts),
 * so a turn reuses the vector its draft already got — and a 2-text query batch
 * (`[factQuery, userText]` on turn 2+) reuses any already-cached text and
 * embeds only the missing ones in a single call. Passages pass straight
 * through: their cost is background work, not a turn's wait.
 */
function rememberQueryEmbeddings(inner: EmbeddingsClient): EmbeddingsClient {
  const vectors = createResultMemo<Float32Array>({ max: 200, ttlMs: 10 * 60_000 });
  return {
    available: () => inner.available(),
    modelId: () => inner.modelId(),
    async embed(...args) {
      const [texts, kind, opts] = args;
      if (kind !== 'query' || texts.length === 0) return inner.embed(...args);
      const model = await inner.modelId();
      if (!model) return inner.embed(...args);
      if (texts.length === 1) {
        const vec = await vectors.get(memoKey(model, texts[0]), async () => {
          const [v] = await (opts ? inner.embed(texts, kind, opts) : inner.embed(texts, kind));
          if (!v) throw new Error('embeddings returned no vector');
          return v;
        });
        return [vec];
      }
      const slots: Array<Promise<Float32Array>> = [];
      const missing: string[] = [];
      const missingKeys: string[] = [];
      const fresh = new Map<string, Promise<Float32Array>>();
      const waiting: Array<{ slot: number; resolve: (v: Float32Array) => void; reject: (err: unknown) => void }> = [];
      for (const text of texts) {
        const key = memoKey(model, text);
        const known = vectors.peek(key) ?? fresh.get(key);
        if (known) {
          slots.push(known);
          continue;
        }
        const slot = missing.length;
        missing.push(text);
        missingKeys.push(key);
        const pending = new Promise<Float32Array>((resolve, reject) => {
          waiting.push({ slot, resolve, reject });
        });
        fresh.set(key, pending);
        slots.push(pending);
      }
      if (missing.length > 0) {
        for (const key of missingKeys) vectors.set(key, fresh.get(key)!);
        (opts ? inner.embed(missing, kind, opts) : inner.embed(missing, kind)).then(
          (res) => {
            for (const w of waiting) {
              const v = res[w.slot];
              if (!v) w.reject(new Error('embeddings returned no vector'));
              else w.resolve(v);
            }
          },
          (error: unknown) => {
            for (const w of waiting) w.reject(error);
          }
        );
      }
      return Promise.all(slots);
    }
  };
}

export function getEmbeddingsClient(): EmbeddingsClient | null {
  return embeddingsClient;
}

export function getRerankClient(): RerankClient | null {
  return rerankClient;
}

/** Resolve once per recall build. While Stem GTE Memory is warming up or not selected, the catalog reranker answers. */
export async function getFactRerankClient(): Promise<FactRerankClient | null> {
  return (await factRerankResolver?.()) ?? rerankClient;
}

/** Snapshot the selected model for a skill pass; leave its query and skill floor intact. */
export async function getSkillRerankClient(): Promise<FactRerankClient | null> {
  return getFactRerankClient();
}

export async function getFactRerankStatus(): Promise<FactRerankStatus> {
  return await factStatusResolver?.() ?? {
    installed: false,
    status: { model: GTE_MEMORY_ID, state: 'idle' }
  };
}
