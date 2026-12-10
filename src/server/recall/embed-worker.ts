import { rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { ortIntraOpThreads } from './ort-threads';
import { isAbsolute, join } from 'node:path';
import { applyPrefixes } from './embed-catalog';
import type { LocalEmbedModelSpec } from './embed-catalog';
import type { LocalRerankModelSpec } from './rerank-catalog';
import { readGteScalarScore, validateGtePairTokens } from './rerank-score';
import { modelPresent, pathAppearsInMessage } from './embed-files';
import { createEmbedQueue } from './embed-queue';
import { createRunClock, finishRunStats, newRunStats, type RunStats, type WorkerRequestStats } from './run-clock';
import type { EmbedKind } from './embeddings';
import type { RerankResult } from './rerank';
import type { LocalEmbedStatus, LocalRerankStatus } from '../../shared/types';

// Utility-process entry hosting the local retrieval models (transformers.js/
// ONNX): the embedding model and, when enabled, the reranker cross-encoder.
// Lives in its own process so CPU inference and model loading never block the
// main process — both sit on the chat-turn hot path. Talks to the manager
// (embed-manager.ts) over process.parentPort with plain structured-clone messages.
// This file must stay free of Electron imports beyond the ambient parentPort.

export type WorkerInMessage =
  | { type: 'load'; spec: LocalEmbedModelSpec; cacheDir: string }
  | { type: 'embed'; id: number; texts: string[]; kind: EmbedKind }
  | { type: 'cancel'; id: number }
  | { type: 'load-rerank'; spec: LocalRerankModelSpec; cacheDir: string }
  | { type: 'rerank'; id: number; query: string; docs: string[]; topN: number; priority?: 'turn' | 'prefetch' }
  | { type: 'cancel-rerank'; id: number }
  | { type: 'promote-rerank'; id: number }
  | { type: 'dispose' };

export type WorkerOutMessage =
  | { type: 'status'; status: LocalEmbedStatus }
  | { type: 'result'; id: number; dim: number; vectors: Float32Array[]; stats?: WorkerRequestStats }
  | { type: 'rerank-status'; status: LocalRerankStatus }
  | { type: 'rerank-result'; id: number; results: RerankResult[]; stats?: WorkerRequestStats }
  | { type: 'error'; id?: number; message: string }
  | { type: 'disposed' };

// Model runs in batches this size so one huge backfill request can't spike memory.
// Kept small deliberately: MultiHeadAttention allocates O(batch · maxSeqLen²) and
// every item in a batch pads to the longest one (up to the tokenizer's 512-token
// window). At 64, a batch of long episodic messages peaks ~2.7 GB and aborts
// onnxruntime inside the sandboxed utility process (BFCArena::Extend →
// posix_memalign fails → SIGTRAP). CPU inference is compute-bound, not
// batch-amortized — per-item throughput is the same at 8 as at 64 — so a small
// batch costs no speed while keeping the worst-case allocation ~1 GB.
const RUN_BATCH = 8;
// Download progress is per-chunk chatty; cap status posts to ~4/s.
const PROGRESS_THROTTLE_MS = 250;
// No ORT memory arena, for every model this process loads. Electron's malloc is
// PartitionAlloc, which refuses a single allocation past ~2 GB; ORT's BFCArena
// grows by doubling, so a model whose weights plus working set pass ~1.3 GB
// asks for exactly such a block and ORT aborts (SIGTRAP, no message, no error
// status — the worker just exits; issue #10). Qwen3-Reranker-0.6B does this on
// EVERY Mac, 8 GB or 64 GB, at both q8 (1.2 GB) and q4 (995 MB), while the same
// file loads fine under a plain Node binary. With the arena off ORT mallocs
// per tensor and stays under the cap. Measured 2026-09-03 (system Node, M-series):
// reranker 101 → 100 ms/pair, embedder 52 → 48 ms/text, RSS lower for both — the
// arena buys nothing here, so it is off for the embedder too rather than one
// model at a time.
//
// Half the cores per session. Two of these processes run side by side (the
// embedder and the Stem GTE fact/skill reranker), and on a turn both work at
// once. With ORT's default every session spun up a thread per core, so 32
// threads fought over 16 cores and each model ran about twice as slow as alone.
// Measured on the 16-core server (2026-11-19, embed + 24 rerank pairs at once):
// default threads embed p50 236 ms, rerank p50 1.6 s / p90 3.3 s; 8 threads
// each 186 ms, 1.3 s / 1.8 s. A model alone is a little slower at half the
// threads (embed 104 → 146 ms), a small price next to the contended tail.
// STEM_ORT_THREADS overrides it for measuring (ort-threads.ts).
const SESSION_OPTIONS = {
  enableCpuMemArena: false,
  intraOpNumThreads: ortIntraOpThreads(availableParallelism(), process.env.STEM_ORT_THREADS)
} as const;

type Extractor = ((
  texts: string[],
  opts: { pooling: 'mean' | 'last_token'; normalize: boolean }
) => Promise<{ dims: number[]; data: Float32Array }>) & { dispose?: () => Promise<void> };

/**
 * Token cap for self-pooling models. The tokenizer's own limit is effectively
 * none, and attention grows with the square of the length: one 16,000-char
 * pasted message peaked at 5 GB in the utility process. Stored passages are
 * bounded far below this (episodic chunks 1,500 chars, summaries 2,000), so
 * only an outsized query is ever cut, and its first 2,048 tokens say what it
 * is about.
 */
const POOLED_MAX_TOKENS = 2048;

interface PooledTensor {
  dims: number[];
  data: Float32Array;
}

/**
 * An Extractor over a model that pools inside its own graph (spec pooling
 * 'sentence_embedding', EmbeddingGemma 2). The pipeline cannot load it the way
 * we need: the checkpoint's config also names vision and audio encoders, which
 * transformers.js loads whenever the config has them — twice the memory for
 * text vectors that measured bit-identical — so the config is fetched first and
 * stripped of both. The graph's output is mean-pooled and normalized already;
 * normalizing again is the cheap guard for a re-export that stops doing it.
 */
async function loadPooledExtractor(
  repo: string,
  opts: { dtype: LocalEmbedModelSpec['dtype']; progress_callback: ReturnType<typeof progressAggregator> }
): Promise<Extractor> {
  const { AutoConfig, AutoTokenizer, AutoModel } = await import('@huggingface/transformers');
  const config = (await AutoConfig.from_pretrained(repo, { progress_callback: opts.progress_callback })) as unknown as {
    vision_config?: unknown;
    audio_config?: unknown;
  };
  config.vision_config = null;
  config.audio_config = null;
  const tokenizer = (await AutoTokenizer.from_pretrained(repo, {
    progress_callback: opts.progress_callback
  })) as unknown as (
    texts: string[],
    o: { padding: boolean; truncation: boolean; max_length: number }
  ) => Record<string, unknown>;
  const model = (await AutoModel.from_pretrained(repo, {
    config: config as never,
    dtype: opts.dtype,
    session_options: SESSION_OPTIONS,
    progress_callback: opts.progress_callback
  })) as unknown as ((inputs: Record<string, unknown>) => Promise<{ sentence_embedding?: PooledTensor }>) & {
    dispose?: () => Promise<void>;
  };
  const extract = (async (texts: string[]) => {
    const { sentence_embedding: e } = await model(
      tokenizer(texts, { padding: true, truncation: true, max_length: POOLED_MAX_TOKENS })
    );
    if (!e) throw new Error(`${repo} returned no sentence_embedding`);
    const d = e.dims[e.dims.length - 1];
    const data = new Float32Array(e.data.length);
    for (let row = 0; row * d < data.length; row++) {
      let norm = 0;
      for (let i = row * d; i < (row + 1) * d; i++) norm += e.data[i] * e.data[i];
      norm = Math.sqrt(norm) || 1;
      for (let i = row * d; i < (row + 1) * d; i++) data[i] = e.data[i] / norm;
    }
    return { dims: e.dims, data };
  }) as Extractor;
  extract.dispose = () => model.dispose?.() ?? Promise.resolve();
  return extract;
}

interface RerankTokenizerOutput extends Record<string, unknown> {
  input_ids: { dims: number[]; data: ArrayLike<number | bigint> };
  attention_mask: { data: ArrayLike<number | bigint> };
}

/**
 * Tokenizer + model pair for the reranker. Three shapes share it:
 * - classifier: sequence-classification head, tokenized with text_pair, one
 *   logit per pair at logits[row].
 * - causal-yes-no: a causal LM fed the Qwen3-Reranker chat template as a
 *   single text per pair; the score is read from the vocab logits at each
 *   row's last real token (yesId/noId set only for this kind).
 * - gte-scalar: a local export with one raw scalar per untruncated pair.
 */
interface Reranker {
  tokenizer: (
    texts: string[],
    opts: { text_pair?: string[]; padding: boolean; truncation: boolean }
  ) => RerankTokenizerOutput;
  model: ((inputs: Record<string, unknown>) => Promise<{ logits: { dims: number[]; data: Float32Array } }>) & {
    dispose?: () => Promise<void>;
  };
  scoring: LocalRerankModelSpec['scoring'];
  yesId?: number;
  noId?: number;
}

// The Qwen3-Reranker scoring contract (model card, "no thinking" form): the
// pair rides a fixed chat template and the instruct line comes from the
// catalog spec, where it was frozen alongside the measured floors.
const QWEN3_RERANK_PREFIX =
  '<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. ' +
  'Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n';
const QWEN3_RERANK_SUFFIX = '<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n';

function formatCausalRerankPair(instruct: string, query: string, doc: string): string {
  return `${QWEN3_RERANK_PREFIX}<Instruct>: ${instruct}\n<Query>: ${query}\n<Document>: ${doc}${QWEN3_RERANK_SUFFIX}`;
}

// One clock for every model run in this process, so a request can be told how
// much of its time was its own runs and how much of that was shared (run-clock.ts).
const runClock = createRunClock();

// Single-pair GTE forward pass (no cross-pair batching: q8 dynamic quantization
// shifts logits across mixed rows). Serialized by the priority queue below
// (gteJobs) so a real turn's pairs preempt a draft prefetch at the very next
// pair boundary (~30 ms) and cancelled/timed-out requests stop immediately.
async function scoreGtePairOnce(reranker: Reranker, query: string, doc: string, stats: RunStats): Promise<number> {
  return runClock.run(async () => {
    const inputs = reranker.tokenizer([query], { text_pair: [doc], padding: true, truncation: false });
    validateGtePairTokens(inputs.input_ids);
    const { logits } = await reranker.model(inputs);
    return readGteScalarScore(logits);
  }, stats);
}

interface GteJob {
  id: number;
  priority: 'turn' | 'prefetch';
  query: string;
  docs: string[];
  topN: number;
  cursor: number;
  scores: number[];
  cancelled: boolean;
  arrivedAt: number;
  stats: RunStats;
}

const gteJobs: GteJob[] = [];
let gtePumping = false;
// Non-GTE (causal / classifier) rerank cancellations checked between batches/pairs.
const cancelledReranks = new Set<number>();

function pickGteJob(): GteJob | undefined {
  return gteJobs.find((j) => !j.cancelled && j.priority === 'turn') ?? gteJobs.find((j) => !j.cancelled);
}

function removeGteJob(job: GteJob): void {
  const idx = gteJobs.indexOf(job);
  if (idx !== -1) gteJobs.splice(idx, 1);
}

async function pumpGteJobs(): Promise<void> {
  if (gtePumping) return;
  gtePumping = true;
  try {
    for (;;) {
      const job = pickGteJob();
      if (!job) return;
      if (!reranker || reranker.scoring !== 'gte-scalar') {
        removeGteJob(job);
        if (!job.cancelled) post({ type: 'error', id: job.id, message: 'reranker not loaded' });
        continue;
      }
      const doc = job.docs[job.cursor]!;
      let score: number;
      try {
        score = await scoreGtePairOnce(reranker, job.query, doc, job.stats);
      } catch (err) {
        removeGteJob(job);
        if (!job.cancelled) {
          post({ type: 'error', id: job.id, message: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      if (job.cancelled) {
        removeGteJob(job);
        continue;
      }
      job.scores.push(score);
      job.cursor += 1;
      if (job.cursor >= job.docs.length) {
        removeGteJob(job);
        const results = job.scores
          .map((s, index) => ({ index, score: s }))
          .sort((a, b) => b.score - a.score)
          .slice(0, job.topN);
        post({ type: 'rerank-result', id: job.id, results, stats: finishRunStats(job.stats, job.arrivedAt, performance.now()) });
      }
    }
  } finally {
    gtePumping = false;
  }
}

function cancelRerank(id: number): void {
  cancelledReranks.add(id);
  const job = gteJobs.find((j) => j.id === id);
  if (job) {
    job.cancelled = true;
    removeGteJob(job);
  }
}

function promoteRerank(id: number): void {
  const job = gteJobs.find((j) => j.id === id);
  if (job) job.priority = 'turn';
}

// Under Electron's utilityProcess this is the real parentPort. Under the
// headless server's plain child_process.fork (host/index.ts forkNodeWorker)
// there is no parentPort, only node IPC — wrapped here in the same
// `{ data }` envelope so the rest of the file cannot tell who forked it.
const port = (process.parentPort ??
  ({
    postMessage: (msg: unknown) => process.send?.(msg),
    on(_event: string, cb: (e: { data: unknown }) => void) {
      process.on('message', (msg) => cb({ data: msg }));
      return this;
    }
  } as unknown)) as NonNullable<typeof process.parentPort>;

let spec: LocalEmbedModelSpec | null = null;
let extractor: Extractor | null = null;
let dim = 0;
let rerankSpec: LocalRerankModelSpec | null = null;
let reranker: Reranker | null = null;
let lastProgressPost = 0;

function post(msg: WorkerOutMessage): void {
  port.postMessage(msg);
}

function postStatus(status: Omit<LocalEmbedStatus, 'model'>): void {
  if (!spec) return;
  post({ type: 'status', status: { model: spec.id, ...status } });
}

function postRerankStatus(status: Omit<LocalRerankStatus, 'model'>): void {
  if (!rerankSpec) return;
  post({ type: 'rerank-status', status: { model: rerankSpec.id, ...status } });
}

/**
 * transformers.js progress events → one throttled status callback. Files
 * download in parallel and each reports independently, so per-file
 * {loaded,total} pairs are aggregated into a single percentage. When the
 * weights are already cached on disk the same events fire while streaming them
 * off disk, so `cached` reports those reads as plain loading instead.
 */
function progressAggregator(
  cached: boolean,
  postTo: (status: { state: 'downloading' | 'loading'; progressPct?: number }) => void
): (p: { status: string; file?: string; loaded?: number; total?: number }) => void {
  const files = new Map<string, { loaded: number; total: number }>();
  return (p) => {
    if (p.status !== 'progress' || !p.file || !p.total) return;
    files.set(p.file, { loaded: p.loaded ?? 0, total: p.total });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    const done = total > 0 && loaded >= total;
    const now = Date.now();
    if (!done && now - lastProgressPost < PROGRESS_THROTTLE_MS) return;
    lastProgressPost = now;
    postTo(
      cached || done
        ? { state: 'loading' } // bytes are in (or on disk already); ONNX session creation is what remains
        : { state: 'downloading', progressPct: Math.floor((loaded / total) * 100) }
    );
  };
}

/**
 * A cached weights file that ONNX Runtime cannot parse is a truncated download
 * (killed process, full disk) — transformers.js trusts the cache blindly, so
 * without intervention the same corrupt file fails on every restart forever.
 * The remedy: purge that model's cache dir so the bytes get fetched again, and
 * tell the manager (via `purgedCorruptCache`) to restart this process before
 * retrying. Retrying HERE does not work: a failed session load poisons
 * transformers.js module state, and every later load in this process — any
 * model, healthy weights or not — rejects with the first failure's error.
 * That poisoning is also why the path check matters: a load taken down by an
 * EARLIER model's corruption reports the earlier model's file, and purging our
 * own healthy cache over it would throw away good bytes.
 */
function purgeIfCorrupt(message: string, repo: string, cacheDir: string): boolean {
  if (!/protobuf parsing failed/i.test(message) || !pathAppearsInMessage(message, join(cacheDir, repo))) return false;
  rmSync(join(cacheDir, repo), { recursive: true, force: true });
  return true;
}

/**
 * Point transformers.js at our cache and tell it whether the Hub is still needed.
 * A complete model on disk means no request goes out at all — the machines this
 * matters for cannot reach huggingface.co, and a hanging DNS lookup is a worse
 * failure than a missing model. Returns whether the bytes were already there, so
 * progress events read as loading rather than downloading.
 */
function applyHubAccess(
  env: { cacheDir: string | null; allowRemoteModels?: boolean },
  cacheDir: string,
  repo: string,
  dtype: LocalEmbedModelSpec['dtype']
): boolean {
  env.cacheDir = cacheDir;
  const present = modelPresent(cacheDir, repo, dtype);
  env.allowRemoteModels = !present;
  return present;
}

/** The pipeline's pooling option; a self-pooling model ignores it. */
function pipelinePooling(s: LocalEmbedModelSpec): 'mean' | 'last_token' {
  return s.pooling === 'last_token' ? 'last_token' : 'mean';
}

async function load(nextSpec: LocalEmbedModelSpec, cacheDir: string): Promise<void> {
  spec = nextSpec;
  postStatus({ state: 'loading' });
  try {
    const { pipeline, env } = await import('@huggingface/transformers');
    const cached = applyHubAccess(env, cacheDir, nextSpec.repo, nextSpec.dtype);
    const progress_callback = progressAggregator(cached, postStatus);
    const pipe =
      nextSpec.pooling === 'sentence_embedding'
        ? await loadPooledExtractor(nextSpec.repo, { dtype: nextSpec.dtype, progress_callback })
        : ((await pipeline('feature-extraction', nextSpec.repo, {
            dtype: nextSpec.dtype,
            session_options: SESSION_OPTIONS,
            progress_callback
          })) as unknown as Extractor);
    // Probe with a tiny input: verifies the model produces vectors, reports the
    // real dimension (not just the catalog's claim), and warms the session so the
    // first user-facing embed doesn't pay first-run graph-optimization cost.
    const probe = await pipe(['ping'], { pooling: pipelinePooling(nextSpec), normalize: true });
    dim = probe.dims[probe.dims.length - 1];
    extractor = pipe;
    postStatus({ state: 'ready', dim });
  } catch (err) {
    // quiet: this process has no app log — parentPort is its only channel, and
    // the error status below is the one the Memory tab reads as a red stage.
    const message = err instanceof Error ? err.message : String(err);
    extractor = null;
    postStatus({
      state: 'error',
      error: message,
      purgedCorruptCache: purgeIfCorrupt(message, nextSpec.repo, cacheDir) || undefined
    });
  }
}

async function loadRerank(nextSpec: LocalRerankModelSpec, cacheDir: string): Promise<void> {
  // Replacing an already-loaded reranker (model switch): release the old ONNX
  // session first so two cross-encoders never sit in memory at once.
  const old = reranker;
  reranker = null;
  try {
    await old?.model.dispose?.();
  } catch {
    // quiet: replaced anyway — the reference is already dropped, and a session
    // that will not close is one this process no longer reaches.
  }
  rerankSpec = nextSpec;
  postRerankStatus({ state: 'loading' });
  let gteModel: Reranker['model'] | null = null;
  try {
    const isGte = nextSpec.scoring === 'gte-scalar';
    if (isGte && (!nextSpec.localPath || !isAbsolute(nextSpec.localPath))) {
      throw new Error('GTE requires an absolute localPath');
    }
    if (isGte && nextSpec.dtype !== 'q8') throw new Error('GTE requires q8 weights');
    const { AutoTokenizer, AutoModelForSequenceClassification, AutoModelForCausalLM, PreTrainedModel, env } = await import(
      '@huggingface/transformers'
    );
    // gte-memory.ts validates these local artifacts before sending the spec. Never
    // fall back to Hub files, relabel model_type, or purge its supplied directory.
    let cached: boolean;
    if (isGte) {
      env.cacheDir = cacheDir;
      env.allowRemoteModels = false;
      cached = true;
    } else {
      cached = applyHubAccess(env, cacheDir, nextSpec.repo, nextSpec.dtype);
    }
    const modelSource = isGte ? nextSpec.localPath! : nextSpec.repo;
    const onProgress = progressAggregator(cached, postRerankStatus);
    const tokenizer = (await AutoTokenizer.from_pretrained(modelSource, {
      ...(isGte ? { local_files_only: true } : {}),
      progress_callback: onProgress
    })) as unknown as Reranker['tokenizer'];
    const loader = isGte ? PreTrainedModel
      : nextSpec.scoring === 'causal-yes-no' ? AutoModelForCausalLM : AutoModelForSequenceClassification;
    const model = (await loader.from_pretrained(modelSource, {
      ...(isGte ? { local_files_only: true } : {}),
      dtype: nextSpec.dtype,
      session_options: SESSION_OPTIONS,
      progress_callback: onProgress
    })) as unknown as Reranker['model'];
    if (isGte) gteModel = model;
    const next: Reranker = { tokenizer, model, scoring: nextSpec.scoring };
    if (isGte) {
      await scoreGtePairOnce(next, 'ping', 'pong', newRunStats());
    } else if (nextSpec.scoring === 'causal-yes-no') {
      const enc = tokenizer as unknown as { encode?: (t: string) => number[] };
      next.yesId = enc.encode?.('yes')[0];
      next.noId = enc.encode?.('no')[0];
      if (next.yesId == null || next.noId == null) throw new Error('tokenizer lacks yes/no tokens');
      // Warm-up probe: verifies the causal path end-to-end (template, forward,
      // last-token read) and pays the first-run graph-optimization cost.
      await model(tokenizer([formatCausalRerankPair(nextSpec.instruct ?? '', 'ping', 'pong')], {
        padding: true,
        truncation: true
      }));
    } else {
      // Warm-up probe: verifies the model scores pairs and pays the first-run
      // graph-optimization cost before a user-facing rerank does.
      await model(tokenizer(['ping'], { text_pair: ['pong'], padding: true, truncation: true }));
    }
    reranker = next;
    postRerankStatus({ state: 'ready' });
  } catch (err) {
    // quiet: same as load() — the rerank-status post is what carries this out
    // of the process, to the reranker's own stage marker.
    const message = err instanceof Error ? err.message : String(err);
    reranker = null;
    try {
      await gteModel?.dispose?.();
    } catch {
      // quiet: cleanup must not replace the original load failure reported below.
    }
    postRerankStatus({
      state: 'error',
      error: message,
      purgedCorruptCache: nextSpec.scoring !== 'gte-scalar'
        ? purgeIfCorrupt(message, nextSpec.repo, cacheDir) || undefined
        : undefined
    });
  }
}

/**
 * Split a step so no ONNX run pads past this many characters in total (rows ×
 * longest row). A batch pads every row to its longest, so one long passage
 * among short ones multiplies the attention working set by the batch size. e5
 * truncates at 512 tokens and never gets near it, but EmbeddingGemma 2 reads up
 * to POOLED_MAX_TOKENS: eight rows padded to one long message would allocate
 * gigabytes (measured in the utility process: 8 × 2,000 chars peaks at 1.9 GB).
 * A text over the budget runs alone. Splitting costs no accuracy for the models
 * that batch at all (Gemma 2 batched = single, cosine 1.0).
 */
const PADDED_RUN_MAX_CHARS = 8_000;

function padBoundedRuns(texts: string[]): string[][] {
  const runs: string[][] = [];
  let run: string[] = [];
  let longest = 0;
  for (const t of texts) {
    const next = Math.max(longest, t.length);
    if (run.length > 0 && next * (run.length + 1) > PADDED_RUN_MAX_CHARS) {
      runs.push(run);
      run = [];
      longest = 0;
    }
    run.push(t);
    longest = Math.max(longest, t.length);
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

/** ONNX runs over already-prefixed texts; one independent buffer per row. */
async function runEmbedStep(texts: string[]): Promise<Float32Array[]> {
  if (!extractor || !spec) throw new Error('model not loaded');
  const vectors: Float32Array[] = [];
  for (const run of padBoundedRuns(texts)) {
    const out = await extractor(run, { pooling: pipelinePooling(spec), normalize: true });
    const d = out.dims[out.dims.length - 1];
    for (let row = 0; row < run.length; row++) {
      // Copy each row out of the batch tensor so rows are independent buffers.
      vectors.push(out.data.slice(row * d, (row + 1) * d));
    }
  }
  return vectors;
}

// Requests run through one queue (see embed-queue.ts): one ONNX run at a time,
// queries ahead of passage work, cancelled requests dropped between steps.
const embedQueue = createEmbedQueue({
  run: (texts, stats) => runClock.run(() => runEmbedStep(texts), stats),
  // Batch size 1 for models flagged `unbatched`: their export mis-attends
  // across padding (see the spec field), so every text rides alone. Same
  // per-item throughput as RUN_BATCH on the models measured, just no
  // amortization of the graph launch.
  stepSize: () => (spec?.unbatched ? 1 : RUN_BATCH),
  done: (id, vectors, stats) => post({ type: 'result', id, dim, vectors, stats }),
  fail: (id, err) => post({ type: 'error', id, message: err instanceof Error ? err.message : String(err) })
});

function embed(id: number, texts: string[], kind: EmbedKind): void {
  if (!extractor || !spec) {
    post({ type: 'error', id, message: 'model not loaded' });
    return;
  }
  embedQueue.push({ id, kind, texts: applyPrefixes(spec, kind, texts) });
}

async function rerank(
  id: number,
  query: string,
  docs: string[],
  topN: number,
  priority: 'turn' | 'prefetch' = 'turn'
): Promise<void> {
  if (!reranker) {
    post({ type: 'error', id, message: 'reranker not loaded' });
    return;
  }
  if (docs.length === 0) {
    post({ type: 'rerank-result', id, results: [], stats: { runMs: 0, sharedMs: 0, waitMs: 0, spans: [] } });
    return;
  }
  if (reranker.scoring === 'gte-scalar') {
    gteJobs.push({
      id,
      priority,
      query,
      docs,
      topN,
      cursor: 0,
      scores: [],
      cancelled: false,
      arrivedAt: performance.now(),
      stats: newRunStats()
    });
    void pumpGteJobs();
    return;
  }
  const arrivedAt = performance.now();
  const stats = newRunStats();
  try {
    // Cross-encode (query, doc) pairs in small batches for the same memory
    // reason as embed(): attention allocation scales with batch · maxSeqLen².
    const scores: number[] = [];
    for (let i = 0; i < docs.length; i += RUN_BATCH) {
      if (cancelledReranks.has(id)) {
        cancelledReranks.delete(id);
        return;
      }
      const batch = docs.slice(i, i + RUN_BATCH);
      if (reranker.scoring === 'causal-yes-no') {
        // ONE PAIR PER FORWARD PASS, not an oversight: this ONNX export (GQA
        // fused) mis-attended across padding on transformers.js 3.8.1 — a
        // mixed-length batch shifted EVERY row's logits by whole logit units
        // (identical-length batches reproduced single-pair scores exactly).
        // Not re-measured on 4.3.1, where the sibling Qwen3 embedder still
        // drifts batched (min cosine 0.86, 2026-10-09), so it stays unbatched.
        // Unbatched scoring is also what makes the catalog floors stable
        // numbers at all; the bge notes document the same padding-drift class.
        const instruct = rerankSpec?.instruct ?? '';
        for (const doc of batch) {
          if (cancelledReranks.has(id)) {
            cancelledReranks.delete(id);
            return;
          }
          const model = reranker.model;
          const inputs = reranker.tokenizer([formatCausalRerankPair(instruct, query, doc)], {
            padding: true,
            truncation: true
          });
          const { logits } = await runClock.run(() => model(inputs), stats);
          const [, seq, vocab] = logits.dims;
          const base = (seq - 1) * vocab;
          // log-odds of "yes" — the raw-logit scale the catalog floors use.
          scores.push(logits.data[base + reranker.yesId!] - logits.data[base + reranker.noId!]);
        }
      } else {
        const model = reranker.model;
        const inputs = reranker.tokenizer(new Array<string>(batch.length).fill(query), {
          text_pair: batch,
          padding: true,
          truncation: true
        });
        const { logits } = await runClock.run(() => model(inputs), stats);
        for (let row = 0; row < batch.length; row++) scores.push(logits.data[row]);
      }
    }
    if (cancelledReranks.delete(id)) return;
    const results = scores
      .map((score, index) => ({ index, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topN);
    post({ type: 'rerank-result', id, results, stats: finishRunStats(stats, arrivedAt, performance.now()) });
  } catch (err) {
    if (cancelledReranks.delete(id)) return;
    post({ type: 'error', id, message: err instanceof Error ? err.message : String(err) });
  }
}

async function dispose(): Promise<void> {
  // Release the ONNX sessions, then let the MANAGER kill this process. Never
  // process.exit() here: exit() runs C++ static destructors while ORT's thread
  // pool may still be winding down, which aborts with "mutex lock failed"
  // (std::terminate) in the terminal. A SIGTERM kill skips that teardown
  // entirely, so it can't abort.
  embedQueue.clear();
  for (const j of gteJobs) j.cancelled = true;
  gteJobs.length = 0;
  cancelledReranks.clear();
  const pipe = extractor as unknown as { dispose?: () => Promise<void> } | null;
  extractor = null;
  const rr = reranker;
  reranker = null;
  try {
    await pipe?.dispose?.();
    await rr?.model.dispose?.();
  } catch {
    // quiet: being killed anyway — the manager's SIGTERM frees the sessions
    // whether or not ORT let go of them first.
  }
  post({ type: 'disposed' });
}

// Model loads run ONE AT A TIME. Not just politeness: concurrent
// InferenceSession creations in onnxruntime-node cross-contaminate — with a
// corrupt e5-base cache, a simultaneous bge reranker load rejects with the E5
// file's "Protobuf parsing failed" error (reproduced on transformers.js 3.8.1),
// which both takes down a healthy model and defeats purgeIfCorrupt's own-path
// check. Serialized, the corrupt model fails alone with its own file named.
// load()/loadRerank() never reject, so the chain can't wedge.
let loadChain: Promise<void> = Promise.resolve();

port.on('message', (e: { data: WorkerInMessage }) => {
  const msg = e.data;
  if (msg.type === 'load') loadChain = loadChain.then(() => load(msg.spec, msg.cacheDir));
  else if (msg.type === 'embed') embed(msg.id, msg.texts, msg.kind);
  else if (msg.type === 'cancel') embedQueue.cancel(msg.id);
  else if (msg.type === 'load-rerank') loadChain = loadChain.then(() => loadRerank(msg.spec, msg.cacheDir));
  else if (msg.type === 'rerank') void rerank(msg.id, msg.query, msg.docs, msg.topN, msg.priority);
  else if (msg.type === 'cancel-rerank') cancelRerank(msg.id);
  else if (msg.type === 'promote-rerank') promoteRerank(msg.id);
  else if (msg.type === 'dispose') void dispose();
});
