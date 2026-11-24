import { join } from 'node:path';
import { host } from '../host';
import { readSettings, saveCustomModel } from '../workspace/settings';
import { embedModelsDir, embedSocketPath, recallDbPath } from '../workspace/paths';

import { embedNewMessages } from '../recall/embed-episodic';
import { embedMissingFactVectors } from '../recall/embed-facts';
import { scanAllIndexedFolders } from '../folder-index';
import { getEmbeddingsClient, getFactRerankClient, setRetrievalClients } from '../recall/retrieval';
import { startEmbedEndpoint } from '../recall/embed-endpoint';
import type { EmbeddingsClient } from '../recall/embeddings';
import { isCustomModelId, localModelCacheKey, resolveEmbedSpec } from '../recall/embed-catalog';
import { createEmbedWorkerManager, type EmbedWorkerManager } from '../recall/embed-manager';
import { createEmbeddingsRouter, createLocalEmbeddingsClient } from '../recall/embed-local';
import { resolveRerankSpec } from '../recall/rerank-catalog';
import { createLocalRerankClient, createRerankRouter } from '../recall/rerank-local';
import { createGteMemory } from '../recall/gte-memory';
import { GATE_CANARY, describeGateDrift, gateDrift, scoreGateCanary } from '../recall/gate-canary';
import { GTE_MODEL_VERSION } from '../recall/gte-model-artifact';
import { ensureGteModel } from '../recall/gte-model-download';
import { pruneRetiredModels } from '../recall/retired-models';
import { spawnEmbedWorker } from '../recall/embed-worker-host';
import { createScanWorkerManager, type ScanWorkerManager } from '../recall/scan-manager';
import { spawnScanWorker } from '../recall/scan-worker-host';
import { setScanWorkerManager } from '../recall/scan';
import * as activity from '../activity';
import { log } from '../log';
import { degrade } from '../degrade';
import { recallStore } from '../recall/store';
import { usesGteMemory } from '../../shared/recall-recommended';
const { getEpisodicGeneration, pruneMessageVectorsExceptModel, pruneSummaryVectorsExceptModel, pruneVectorsExceptModel, getSummariesMissingVector, upsertSummaryVector } = recallStore;

const GATE_CHECK_DELAY_MS = 30_000;

/**
 * Score the canary pairs with the loaded gate model and log how they compare
 * with the scores its floors were measured on (recall/gate-canary.ts). Says
 * so in the degrade ledger when they moved: nothing fails, but the gates then
 * cut somewhere other than where they were measured to cut.
 */
export async function checkGateScores(
  manager: Pick<EmbedWorkerManager, 'rerank' | 'rerankStatus'>,
  platform = `${process.platform}-${process.arch}`
): Promise<void> {
  if (GATE_CANARY.model !== GTE_MODEL_VERSION || manager.rerankStatus().state !== 'ready') return;
  try {
    const scores = await scoreGateCanary(async (query, doc) => {
      const [hit] = await manager.rerank(query, [doc], 1);
      if (!hit) throw new Error('the gate model returned no score');
      return hit.score;
    });
    const drift = gateDrift(scores, platform);
    if (!drift) return;
    log('retrieval', 'gate score check', describeGateDrift(drift, platform));
    if (drift.drifted) {
      degrade(
        'retrieval.gate',
        'kept the fact and skill gate floors, which were measured on other scores',
        new Error(`${Math.round(drift.moved * 100)}% of the check pairs moved by half a logit or more against ${drift.against}`)
      );
    }
  } catch (error) {
    // quiet: the check is a diagnostic. A worker that restarted or was switched
    // away mid-run has its own log line, and the next start checks again.
    log('retrieval', 'gate score check skipped', { error: error instanceof Error ? error.message : String(error) });
  }
}

export interface RetrievalRuntime {
  embedManager: EmbedWorkerManager;
  scanManager: ScanWorkerManager;
  disposeGteMemory(): void;
}

/**
 * Mirror a local model's download/load lifecycle into the activity registry.
 * Event-driven rather than call-scoped — start and finish arrive as separate
 * status callbacks — so it closes by kind rather than by handle. A model that
 * is already cached reports straight to 'ready' with nothing open, and
 * `endByKind` no-ops, which is the correct "no work happened" outcome.
 */
function trackModelStatus(
  kind: 'models.embed' | 'models.rerank' | 'models.factRerank',
  label: string,
  status: { state: string; progressPct?: number; dim?: number; error?: string }
): void {
  if (status.state === 'downloading' || status.state === 'loading') {
    const handle = activity.begin(kind, label, { stepped: true });
    // Loading has no byte progress of its own; hold the bar at full rather than
    // letting it snap back to 0% after the download finishes.
    activity.progress(handle, {
      done: status.state === 'loading' ? 100 : Math.max(0, Math.min(100, status.progressPct ?? 0)),
      total: 100
    });
    return;
  }
  if (status.state === 'error') {
    activity.fail(kind, status.error ?? 'Model failed to load', label);
    return;
  }
  if (status.state === 'ready') {
    activity.endByKind(kind, { worked: true, detail: status.dim ? `Ready · ${status.dim}-dim` : 'Ready' });
  }
}

/** Last thing written per log key, so a repeating status writes one line. */
const lastLoggedStatus = new Map<string, string>();

/**
 * Whether `value` differs from what was last logged for `key`. Uninteresting
 * transitions are recorded too (with no line) rather than skipped, so a stage
 * that recovers and then fails the same way again still gets a second line.
 */
function changed(key: string, value: string): boolean {
  if (lastLoggedStatus.get(key) === value) return false;
  lastLoggedStatus.set(key, value);
  return true;
}

/**
 * A local model's lifecycle, written to stem.log — the same events
 * {@link trackModelStatus} mirrors into the activity registry.
 *
 * That registry is an in-app surface and nothing else, so a model that fails to
 * load on someone else's machine leaves behind nothing they can send us: the
 * report arrives as "the embedding model failed" and stops there. Here the
 * transitions worth reading after the fact get one line each — the load that
 * started, the one that failed with its message, the model that came up.
 *
 * Keyed on model+state+error rather than the state alone, because these statuses
 * repeat: download progress posts ~4/s, and available() re-kicks a failed model
 * every ERROR_RETRY_MS for as long as the app runs. A second identical line says
 * nothing the first didn't; a changed message is a different failure and earns
 * its own. Exported because that dedupe is the part that regresses into spam.
 */
export function logModelStatus(
  stage: 'embeddings' | 'reranker',
  status: { model: string; state: string; dim?: number; error?: string }
): void {
  // Progress ticks share the 'downloading' state, so they collapse into the one
  // line that says a download began.
  if (!changed(`local:${stage}`, `${status.model}:${status.state}:${status.error ?? ''}`)) return;
  if (status.state === 'idle') return; // "nothing is loaded" is not an event
  log('retrieval', `local ${stage} model ${status.state}`, {
    model: status.model,
    ...(status.dim ? { dim: status.dim } : {}),
    ...(status.error ? { error: status.error } : {})
  });
}

/**
 * Backfill thread-summary vectors (Level 1.5 search) for the freshly-ready
 * model. Every upsert sits under an await, so the pass snapshots the episodic
 * epoch and drops its writes when a "Reset recall" moved it: reset deletes the
 * summaries and the VACUUM lets new ones reclaim those ids, and a late upsert
 * would bind an old embedding to an unrelated summary. Returns how many
 * summaries were embedded.
 */
export async function backfillSummaryVectors(emb: EmbeddingsClient, model: string): Promise<number> {
  const episodicGeneration = getEpisodicGeneration();
  const intact = () => getEpisodicGeneration() === episodicGeneration;
  pruneSummaryVectorsExceptModel(model);
  const missing = getSummariesMissingVector(model);
  const handle = activity.begin('memory.summaryEmbed', 'Embedding chat summaries', { stepped: true });
  let done = 0;
  for (let i = 0; i < missing.length; i += 64) {
    if (!intact()) break;
    const batch = missing.slice(i, i + 64);
    const vecs = await emb.embed(batch.map((s) => s.text), 'passage');
    if (!intact()) break;
    batch.forEach((s, j) => upsertSummaryVector(s.id, model, vecs[j]));
    done += batch.length;
    activity.progress(handle, { done, total: missing.length });
  }
  activity.end(handle, {
    worked: done > 0,
    detail: `Embedded ${done.toLocaleString()} summar${done === 1 ? 'y' : 'ies'}`
  });
  return done;
}

/**
 * Stem Recall relevance ranking. Embeddings route per the settings mode: the
 * bundled local model (in a utility process; the out-of-box default) or off.
 * Config is read fresh each turn, so switching mode or model in Settings takes
 * effect on the next fact-ranking pass with no restart. Off/not-ready → the clients report unavailable and
 * inject falls back to lexical/recency selection — a chat turn never waits on
 * a model download.
 */
export function initRetrieval(deps: {
  e2e: boolean;
  /** Push on a client channel — the model download/load status streams. */
  emit: (channel: string, payload: unknown) => void;
}): RetrievalRuntime {
  const embedManager = createEmbedWorkerManager({ spawn: spawnEmbedWorker, cacheDir: embedModelsDir });
  // Recall's O(N) cosine scans and episodic VACUUMs run in their own utility
  // process so they never block the main event loop; everything degrades to the
  // in-process implementations if the worker is unavailable (see recall/scan.ts).
  const scanManager = createScanWorkerManager({ spawn: spawnScanWorker, dbPath: () => recallDbPath() });
  setScanWorkerManager(scanManager);
  const getRetrieval = async () => (await readSettings()).retrieval;
  const getEmbedSettings = async () => (await getRetrieval()).embeddings;
  const getRerankSettings = async () => (await getRetrieval()).reranker;
  void getRetrieval()
    .then((r) => pruneRetiredModels(embedModelsDir(), r))
    .catch((err) => degrade('retrieval', 'retired model cleanup skipped', err));
  // The retrieval host owns the download, whether it is a desktop or shared
  // server. Preserve the trial's explicit read-only/offline model override.
  const gteOverride = process.env.STEM_GTE_FACT_MODEL_DIR?.trim();
  const gteDirectory = gteOverride || join(embedModelsDir(), GTE_MODEL_VERSION);
  const factManager = !deps.e2e
    ? createEmbedWorkerManager({ spawn: spawnEmbedWorker, cacheDir: embedModelsDir }) : null;
  const gteMemory = factManager ? createGteMemory({
    directory: gteDirectory,
    manager: factManager,
    getSettings: getRetrieval,
    ...(gteOverride ? {} : { prepare: ensureGteModel }),
    onProgress() {
      void gteMemory?.status().then((value) => {
        deps.emit('reranker:factStatus', value);
        trackModelStatus('models.factRerank', 'Preparing Stem GTE Memory', value.status);
      });
    },
    onFailure(error) {
      log('retrieval', 'Stem GTE Memory unavailable; recall runs without a reranker', {
        error: error instanceof Error ? error.message : String(error)
      });
      activity.fail('models.factRerank', error, 'Experimental memory model unavailable');
      void gteMemory?.status().then((status) => deps.emit('reranker:factStatus', status));
    }
  }) : null;
  if (factManager) {
    let previous = '';
    let gateChecked = false;
    factManager.onRerankStatus((status) => {
      void gteMemory?.status().then((value) => deps.emit('reranker:factStatus', value));
      trackModelStatus('models.factRerank', 'Preparing experimental memory model', status);
      const key = `${status.state}:${status.error ?? ''}`;
      if (key === previous) return;
      previous = key;
      log('retrieval', `Stem GTE Memory ${status.state}`, {
        model: status.model, scope: 'facts and skills',
        ...(status.error ? { error: status.error } : {})
      });
      if (status.state === 'ready' && !gateChecked) {
        gateChecked = true;
        // Once per start, and a little after the model is up: the check is 44
        // model runs, and the first turns of a fresh start should not queue behind it.
        const timer = setTimeout(() => void checkGateScores(factManager), GATE_CHECK_DELAY_MS);
        timer.unref?.();
      }
    });
    host().onShutdown(() => gteMemory?.dispose());
  }
  const localEmbeddings = createLocalEmbeddingsClient(getRetrieval, embedManager);
  setRetrievalClients({
    ...(gteMemory ? {
      factRerank: () => gteMemory.resolve(), factStatus: () => gteMemory.status(),
      retryFactRerank: () => gteMemory.retry()
    } : {}),
    embeddings: createEmbeddingsRouter({
      getMode: async () => (await getEmbedSettings()).mode,
      local: localEmbeddings
    }),
    // Precision rerank stage: the bundled cross-encoder (co-hosted in the embed
    // worker). Off/not ready → inject degrades to the cosine ranking.
    rerank: createRerankRouter({
      getMode: async () => (await getRerankSettings()).mode,
      local: createLocalRerankClient(getRetrieval, embedManager)
    })
  });
  // Serve query embeddings to the stem-recall MCP server over a local unix
  // socket, so search_past_chats gets the same hybrid (semantic) retrieval as
  // auto-inject. Listen failures are logged and non-fatal (tool stays FTS-only).
  const embedEndpoint = startEmbedEndpoint({
    socketPath: embedSocketPath(),
    getClient: getEmbeddingsClient,
    // search_facts orders its hits by the per-turn fact gate (embed-endpoint.ts).
    getFactGate: getFactRerankClient
  });
  host().onShutdown(() => {
    void embedEndpoint.close();
  });
  embedManager.onRerankStatus((status) => {
    deps.emit('reranker:localStatus', status);
    trackModelStatus('models.rerank', 'Preparing reranker model', status);
    logModelStatus('reranker', status);
  });
  embedManager.onStatus((status) => {
    deps.emit('embeddings:localStatus', status);
    trackModelStatus('models.embed', 'Preparing embedding model', status);
    logModelStatus('embeddings', status);
    // The model just came up: prune vectors from previously-used models (local
    // vectors are cheap to regenerate; keeps recall.sqlite tidy) and backfill any
    // facts missing a vector in the background. Without this, inject would embed
    // the entire fact set inline in the first semantic turn — many seconds on CPU.
    if (status.state !== 'ready') return;
    void (async () => {
      try {
        const retrieval = await getRetrieval();
        const e = retrieval.embeddings;
        if (e.mode !== 'local' || e.localModel !== status.model) return;
        const spec = resolveEmbedSpec(retrieval);
        // An imported model's dimension is not knowable from its folder, so it
        // is recorded from the load probe the first time the model comes up —
        // the only moment anything learns it.
        if (status.dim && isCustomModelId(spec.id) && spec.dim !== status.dim) {
          await saveCustomModel('embed', { ...spec, dim: status.dim });
        }
        const key = localModelCacheKey(spec);
        pruneVectorsExceptModel(key);
        // Activity (with progress) is reported by the pass itself; it never throws.
        await embedMissingFactVectors(localEmbeddings, key);
        // Same hygiene + backfill for thread-summary vectors (Level 1.5 search).
        await backfillSummaryVectors(localEmbeddings, key);
        // Same hygiene + backfill for the episodic message vectors (semantic
        // episodic search). Watermark-driven and self-guarding, so a concurrent
        // post-turn kick can't double-embed.
        pruneMessageVectorsExceptModel(key);
        // Activity (with progress) is reported by the pass itself.
        await embedNewMessages(localEmbeddings);
        // Indexed connected folders: top up their doc vectors now that the
        // model is up (the scan pass is incremental and self-guarding).
        await scanAllIndexedFolders();
      } catch (error) {
        // non-fatal: inject tops up lazily on the next semantic turn. Recorded
        // so a backfill that never completes after a model switch is visible.
        activity.fail('memory.factEmbed', error, 'Embedding facts');
      }
    })();
  });
  // Kick the download/load shortly after launch (instead of on the first turn
  // that needs it) so the model is usually ready before the user accumulates
  // enough facts to matter. The delay only yields the window/backend startup
  // burst — keep it short, or the Manage panel shows a misleading idle state
  // ("not downloaded yet") on every restart until the kick lands. Skipped under
  // E2E: hermetic runs must not hit the network.
  if (!deps.e2e) {
    setTimeout(() => {
      void getRetrieval().then((r) => {
        if (r.embeddings.mode === 'local') embedManager.ensure(resolveEmbedSpec(r));
        const rerankSpec = r.reranker.mode === 'local' && !usesGteMemory(r) ? resolveRerankSpec(r) : null;
        if (rerankSpec) embedManager.ensureRerank(rerankSpec);
        void gteMemory?.resolve();
      });
    }, 1_500);
  }
  return { embedManager, scanManager, disposeGteMemory: () => gteMemory?.dispose() };
}
