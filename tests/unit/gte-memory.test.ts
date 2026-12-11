import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalRerankStatus, RetrievalSettings } from '../../src/shared/types';
import type { EmbedWorkerManager } from '../../src/server/recall/embed-manager';
import {
  capGteQuery, createGteMemory, GTE_FACT_FLOOR, GTE_MAX_CURRENT_CHARS, GTE_MEMORY_ID,
  GTE_SKILL_EXAMPLE_FLOOR, GTE_SKILL_FLOOR, gteMemoryEligible, verifyGteFactModel
} from '../../src/server/recall/gte-memory';
import { createLocalRerankClient } from '../../src/server/recall/rerank-local';
import { RerankUnavailableError } from '../../src/server/recall/rerank';
import {
  getFactRerankClient, getFactRerankStatus, getRerankClient, getSkillRerankClient, setRetrievalClients
} from '../../src/server/recall/retrieval';

function settings(): RetrievalSettings {
  return {
    embeddings: { mode: 'local', localModel: 'qwen3-embedding-0.6b' },
    reranker: { mode: 'local', localModel: 'qwen3-reranker-0.6b', factModel: GTE_MEMORY_ID },
    customEmbedModels: [], customRerankModels: []
  };
}

function manager(model = GTE_MEMORY_ID) {
  let status: LocalRerankStatus = { model, state: 'ready' };
  const fake = {
    ensureRerank: vi.fn(),
    reconfigureRerank: vi.fn(),
    dispose: vi.fn(),
    rerankStatus: vi.fn(() => status),
    rerank: vi.fn(async (_query: string, _docs: string[], _topN: number) => [{ index: 0, score: 2.5 }])
  };
  return {
    fake,
    manager: fake as unknown as EmbedWorkerManager,
    setStatus: (next: LocalRerankStatus) => { status = next; }
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(verify = vi.fn(async (_directory: string): Promise<void> => undefined)) {
  const current = settings();
  const h = manager();
  const onFailure = vi.fn();
  const gte = createGteMemory({
    directory: '/synthetic/offline-gte', manager: h.manager,
    getSettings: async () => current, onFailure, verify
  });
  return { ...h, current, gte, verify, onFailure };
}

afterEach(() => { setRetrievalClients({}); });

describe('Stem GTE Memory eligibility', () => {
  it('requires explicit GTE selection even when the model is installed and ready', async () => {
    const h = harness();
    delete h.current.reranker.factModel;
    h.gte.start();
    await flush();
    expect(gteMemoryEligible(h.current)).toBe(false);
    expect(await h.gte.resolve()).toBeNull();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
    expect(await h.gte.status()).toEqual({ installed: true, status: { model: GTE_MEMORY_ID, state: 'idle' } });
  });

  it('switches both facts and skills between GTE and Qwen', async () => {
    const h = harness();
    const qwen = { available: async () => true, rerank: vi.fn(async () => [{ index: 0, score: 1 }]) };
    setRetrievalClients({ rerank: qwen, factRerank: h.gte.resolve, factStatus: h.gte.status });
    h.gte.start();
    await flush();
    expect((await getFactRerankClient())?.modelId).toBe(GTE_MEMORY_ID);
    expect((await getSkillRerankClient())?.modelId).toBe(GTE_MEMORY_ID);
    expect((await getFactRerankStatus()).status.state).toBe('ready');
    h.current.reranker.factModel = 'configured';
    expect(await getFactRerankClient()).toBe(qwen);
    expect(await getSkillRerankClient()).toBe(qwen);
    expect(getRerankClient()).toBe(qwen);
    expect(h.fake.reconfigureRerank).toHaveBeenCalledWith(null);
    expect((await getFactRerankStatus()).status.state).toBe('idle');
    h.current.reranker.factModel = GTE_MEMORY_ID;
    expect((await getFactRerankClient())?.modelId).toBe(GTE_MEMORY_ID);
    expect((await getSkillRerankClient())?.modelId).toBe(GTE_MEMORY_ID);
    expect(getRerankClient()).toBe(qwen);
  });

  it('reports unavailable capability when the model is not installed', async () => {
    expect(await getFactRerankStatus()).toEqual({ installed: false, status: { model: GTE_MEMORY_ID, state: 'idle' } });
  });

  it('requires a built-in GTE embedder and the reranker in local mode, not any catalog reranker', () => {
    expect(gteMemoryEligible(settings())).toBe(true);
    const gemma = settings();
    gemma.embeddings.localModel = 'embeddinggemma-2';
    expect(gteMemoryEligible(gemma)).toBe(true);
    for (const stage of ['embeddings', 'reranker'] as const) {
      const off = settings();
      off[stage].mode = 'off';
      expect(gteMemoryEligible(off)).toBe(false);
    }
    const embed = settings();
    embed.embeddings.localModel = 'custom:unmeasured-model';
    expect(gteMemoryEligible(embed)).toBe(false);
    // GTE replaces the catalog reranker; whatever is stored beside it is irrelevant.
    const bge = settings();
    bge.reranker.localModel = 'bge-reranker-v2-m3';
    expect(gteMemoryEligible(bge)).toBe(true);
  });

  it('can verify while disabled, but loads only when the measured setup is selected', async () => {
    const h = harness();
    h.current.embeddings.localModel = 'multilingual-e5-small';
    h.gte.start();
    await flush();
    expect(h.verify).toHaveBeenCalledOnce();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
    expect(await h.gte.resolve()).toBeNull();
    h.current.embeddings.localModel = 'embeddinggemma-2';
    expect(await h.gte.resolve()).not.toBeNull();
    expect(h.fake.ensureRerank).toHaveBeenCalledOnce();
    h.current.reranker.mode = 'off';
    expect(await h.gte.resolve()).toBeNull();
    expect(h.fake.ensureRerank).toHaveBeenCalledOnce();
    expect(h.fake.reconfigureRerank).toHaveBeenCalledWith(null);
  });
});

describe('Stem GTE Memory validation and client', () => {
  it('shows verification progress and failure only while GTE is selected', async () => {
    const pending = deferred();
    const h = harness(vi.fn(() => pending.promise));
    expect((await h.gte.status()).status.state).toBe('loading');
    pending.reject(new Error('wrong model hash'));
    await flush();
    expect((await h.gte.status()).status).toEqual({ model: GTE_MEMORY_ID, state: 'error', error: 'wrong model hash' });
    h.current.reranker.factModel = 'configured';
    expect((await h.gte.status()).status.state).toBe('idle');
  });

  it('explains incompatible embeddings instead of showing the GTE worker as ready', async () => {
    const h = harness();
    h.current.embeddings.localModel = 'multilingual-e5-small';
    expect((await h.gte.status()).status).toMatchObject({ state: 'error', error: expect.stringContaining('Qwen3 Embedding') });
  });
  it('does not load or expose even a ready backend until verification completes', async () => {
    const pending = deferred();
    const h = harness(vi.fn((_directory: string) => pending.promise));
    h.gte.start();
    h.gte.start();
    expect(await h.gte.resolve()).toBeNull();
    expect(h.verify).toHaveBeenCalledExactlyOnceWith('/synthetic/offline-gte');
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
    pending.resolve();
    await flush();
    expect(h.fake.ensureRerank).toHaveBeenCalledWith(expect.objectContaining({
      id: GTE_MEMORY_ID, localPath: '/synthetic/offline-gte',
      dtype: 'q8', scoring: 'gte-scalar', factGateScore: GTE_FACT_FLOOR
    }));
    const client = await h.gte.resolve();
    expect(client).not.toBeNull();
    expect(await client!.available()).toBe(true);
    expect(client!.modelId).toBe(GTE_MEMORY_ID);
    expect(client!.maxFacts).toBe(16);
    expect(await client!.factGateScore!()).toBe(-1.6370911598205566);
    expect(await client!.minRelevantScore!()).toBe(GTE_SKILL_FLOOR);
    expect(await client!.skillExampleFloor!()).toBe(GTE_SKILL_EXAMPLE_FLOOR);
    expect(client!.factQuery!('What next?', ['discarded', 'Earlier one', 'Earlier two'])).toBe(
      'Earlier messages from the user in this conversation:\n- Earlier one\n- Earlier two\n\nCurrent message: What next?'
    );
    expect(client!.factQuery!('Only current', [])).toBe('Only current');
    // The worker scores every pair it is sent (a pair is scored alone), sorted.
    h.fake.rerank.mockResolvedValueOnce([{ index: 1, score: 3 }, { index: 0, score: 2.5 }]);
    expect(await client!.rerank('contextual query', ['fact one', 'fact two'], 2)).toEqual([
      { index: 1, score: 3 }, { index: 0, score: 2.5 }
    ]);
    expect(h.fake.rerank).toHaveBeenCalledExactlyOnceWith('contextual query', ['fact one', 'fact two'], 2);
    expect(await client!.rerank('empty', [], 0)).toEqual([]);
    expect(h.fake.rerank).toHaveBeenCalledOnce();
  });

  it('reports a verification failure once and never loads the rejected model', async () => {
    const pending = deferred();
    const h = harness(vi.fn((_directory: string) => pending.promise));
    h.gte.start();
    const error = new Error('pinned tokenizer mismatch');
    pending.reject(error);
    await flush();
    expect(h.onFailure).toHaveBeenCalledExactlyOnceWith(error);
    expect(await h.gte.resolve()).toBeNull();
    h.gte.start();
    expect(await h.gte.resolve()).toBeNull();
    expect(h.verify).toHaveBeenCalledOnce();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
  });

  it('withdraws the floor and refuses inference if a resolved backend later fails', async () => {
    const h = harness();
    h.gte.start();
    await flush();
    const client = await h.gte.resolve();
    h.setStatus({ model: GTE_MEMORY_ID, state: 'error', error: 'worker exited' });
    expect(await client!.available()).toBe(false);
    expect(await client!.factGateScore!()).toBeNull();
    expect(await client!.skillExampleFloor!()).toBeNull();
    await expect(client!.rerank('query', ['doc'], 1)).rejects.toBeInstanceOf(RerankUnavailableError);
    expect(h.fake.rerank).not.toHaveBeenCalled();
  });

  it('explicitly retries a failed worker while respecting the current selection', async () => {
    const h = harness();
    h.gte.start();
    await flush();
    h.setStatus({ model: GTE_MEMORY_ID, state: 'error', error: 'worker exited' });
    h.gte.retry();
    await h.gte.resolve();
    expect(h.fake.ensureRerank).toHaveBeenLastCalledWith(expect.objectContaining({ id: GTE_MEMORY_ID }), { force: true });
    h.fake.ensureRerank.mockClear();
    h.gte.retry();
    h.current.reranker.factModel = 'configured';
    await h.gte.resolve();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
  });
});

describe('Stem GTE Memory shutdown', () => {
  it.each(['success', 'failure'] as const)('does not restart after pending verification finishes with %s', async (outcome) => {
    const pending = deferred();
    const h = harness(vi.fn((_directory: string) => pending.promise));
    h.gte.start();
    expect(h.verify).toHaveBeenCalledOnce();
    h.gte.dispose();
    h.gte.dispose();
    expect(h.fake.dispose).toHaveBeenCalledOnce();
    if (outcome === 'success') pending.resolve();
    else pending.reject(new Error('verification ended after shutdown'));
    await flush();
    h.gte.start();
    expect(await h.gte.resolve()).toBeNull();
    expect(h.verify).toHaveBeenCalledOnce();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
    expect(h.fake.reconfigureRerank).not.toHaveBeenCalled();
    expect(h.onFailure).not.toHaveBeenCalled();
  });

  it('blocks startup and resolution when their pending settings reads finish after disposal', async () => {
    const pending = deferred();
    const h = manager();
    const getSettings = vi.fn(async () => { await pending.promise; return settings(); });
    const verify = vi.fn(async () => undefined);
    const gte = createGteMemory({
      directory: '/synthetic/offline-gte', manager: h.manager, getSettings, verify, onFailure: vi.fn()
    });
    gte.start();
    await flush();
    expect(getSettings).toHaveBeenCalledOnce();
    const resolving = gte.resolve();
    expect(getSettings).toHaveBeenCalledTimes(2);
    gte.dispose();
    pending.resolve();
    expect(await resolving).toBeNull();
    await flush();
    gte.start();
    expect(await gte.resolve()).toBeNull();
    gte.dispose();
    expect(getSettings).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledOnce();
    expect(h.fake.dispose).toHaveBeenCalledOnce();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
    expect(h.fake.reconfigureRerank).not.toHaveBeenCalled();
  });

  it('invalidates an already resolved client and disposes its manager exactly once', async () => {
    const h = harness();
    h.gte.start();
    await flush();
    const client = await h.gte.resolve();
    expect(await client!.available()).toBe(true);
    h.fake.ensureRerank.mockClear();
    h.gte.dispose();
    h.gte.dispose();
    expect(h.fake.dispose).toHaveBeenCalledOnce();
    expect(await client!.available()).toBe(false);
    expect(await client!.factGateScore!()).toBeNull();
    await expect(client!.rerank('query', ['fact'], 1)).rejects.toBeInstanceOf(RerankUnavailableError);
    expect(await h.gte.resolve()).toBeNull();
    h.gte.start();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
    expect(h.fake.rerank).not.toHaveBeenCalled();
  });
});

describe('selected reranker registry', () => {
  it('uses one GTE worker for facts and skills with separately calibrated floors', async () => {
    const h = harness();
    const qwenManager = manager('qwen3-reranker-0.6b');
    const qwen = createLocalRerankClient(async () => h.current, qwenManager.manager);
    setRetrievalClients({ rerank: qwen, factRerank: h.gte.resolve });
    h.gte.start();
    await flush();
    const facts = await getFactRerankClient();
    expect(facts).not.toBe(qwen);
    expect(facts!.modelId).toBe(GTE_MEMORY_ID);
    const skills = await getSkillRerankClient();
    expect(skills).toBe(facts);
    expect(await skills!.minRelevantScore!()).toBe(GTE_SKILL_FLOOR);
    expect(await skills!.factGateScore!()).toBe(GTE_FACT_FLOOR);
    await skills!.rerank('skill query', ['skill description'], 1);
    expect(h.fake.rerank).toHaveBeenCalledExactlyOnceWith('skill query', ['skill description'], 1);
    expect(qwenManager.fake.rerank).not.toHaveBeenCalled();
  });

  it('falls back to the normal client while validation is pending or fails', async () => {
    const pending = deferred();
    const h = harness(vi.fn((_directory: string) => pending.promise));
    const qwen = createLocalRerankClient(async () => h.current, manager('qwen3-reranker-0.6b').manager);
    setRetrievalClients({ rerank: qwen, factRerank: h.gte.resolve });
    expect(await getFactRerankClient()).toBe(qwen);
    expect(await getSkillRerankClient()).toBe(qwen);
    pending.reject(new Error('missing model'));
    await flush();
    expect(await getFactRerankClient()).toBe(qwen);
    expect(await getSkillRerankClient()).toBe(qwen);
    expect(getRerankClient()).toBe(qwen);
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
  });

  it('never stands Qwen3 in for a GTE that is warming, errored, or on the wrong model', async () => {
    const h = harness();
    const qwenManager = manager('qwen3-reranker-0.6b');
    const qwen = createLocalRerankClient(async () => h.current, qwenManager.manager);
    setRetrievalClients({ rerank: qwen, factRerank: h.gte.resolve });
    h.gte.start();
    await flush();
    for (const status of [
      ...(['idle', 'loading', 'downloading', 'error'] as const).map((state) => ({ model: GTE_MEMORY_ID, state })),
      { model: 'different-model', state: 'ready' as const }
    ]) {
      h.setStatus(status);
      for (const client of [await getFactRerankClient(), await getSkillRerankClient()]) {
        // Whatever comes back must not rank: recall runs without a reranker.
        expect(await client?.available() ?? false).toBe(false);
      }
    }
    expect(qwenManager.fake.ensureRerank).not.toHaveBeenCalled();
    // Choosing a catalog reranker is what brings Qwen3 back.
    h.current.reranker.factModel = 'configured';
    expect(await getFactRerankClient()).toBe(qwen);
    expect(await getSkillRerankClient()).toBe(qwen);
    setRetrievalClients({});
    expect(await getFactRerankClient()).toBeNull();
  });
});

describe('pinned GTE file verification', () => {
  const directories: string[] = [];
  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });
  async function directory() {
    const path = await mkdtemp(join(tmpdir(), 'stem-gte-verification-test-'));
    directories.push(path);
    return path;
  }

  it('rejects a relative model path before attempting file access', async () => {
    await expect(verifyGteFactModel('relative/model')).rejects.toThrow('must be absolute');
  });

  it('rejects an absent artifact in an absolute model directory', async () => {
    await expect(verifyGteFactModel(await directory())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects wrong file bytes without trusting a model directory name', async () => {
    const path = await directory();
    await writeFile(join(path, 'config.json'), '{"model_type":"new"}\n');
    await expect(verifyGteFactModel(path)).rejects.toThrow('does not match the pinned release: config.json');
  });
});

describe('GTE managed download lifecycle', () => {
  function managed() {
    const current = settings();
    const h = manager();
    const pending = deferred();
    const prepare = vi.fn(async (_directory: string, _options: { signal: AbortSignal; onProgress: (percent: number) => void }) => pending.promise);
    const verify = vi.fn(async () => undefined);
    const onFailure = vi.fn();
    const onProgress = vi.fn();
    const gte = createGteMemory({ directory: '/synthetic/cache/gte', manager: h.manager,
      getSettings: async () => current, prepare, verify, onFailure, onProgress });
    return { ...h, current, pending, prepare, verify, onFailure, onProgress, gte };
  }

  it('advertises download capability without downloading until selected', async () => {
    const h = managed();
    delete h.current.reranker.factModel;
    h.gte.start();
    await flush();
    expect(await h.gte.status()).toEqual({ installed: false, downloadable: true,
      status: { model: GTE_MEMORY_ID, state: 'idle' } });
    expect(h.prepare).not.toHaveBeenCalled();
    h.current.reranker.factModel = GTE_MEMORY_ID;
    await h.gte.resolve();
    await flush();
    expect(h.prepare).toHaveBeenCalledOnce();
    h.prepare.mock.calls[0][1].onProgress(47);
    expect((await h.gte.status()).status).toMatchObject({ state: 'downloading', progressPct: 47 });
    expect(h.onProgress).toHaveBeenCalledOnce();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
    h.pending.resolve();
    await flush();
    expect(h.verify).toHaveBeenCalledOnce();
    expect(await h.gte.status()).toMatchObject({ installed: true, downloadable: true, status: { state: 'ready' } });
    h.gte.dispose();
  });

  it('cancels a deselected download and ignores its late completion', async () => {
    const h = managed();
    await h.gte.resolve();
    await flush();
    const options = h.prepare.mock.calls[0][1];
    h.current.reranker.factModel = 'configured';
    await h.gte.resolve();
    expect(options.signal.aborted).toBe(true);
    options.onProgress(99);
    expect(h.onProgress).not.toHaveBeenCalled();
    h.pending.resolve();
    await flush();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
    h.current.reranker.factModel = GTE_MEMORY_ID;
    await h.gte.resolve();
    await flush();
    expect(h.prepare).toHaveBeenCalledTimes(2);
    expect(h.fake.ensureRerank).toHaveBeenCalled();
    h.gte.dispose();
  });

  it('reports a failed download without retry storms and retries on request', async () => {
    const h = managed();
    await h.gte.resolve();
    await flush();
    h.pending.reject(new Error('Download interrupted'));
    await flush();
    expect((await h.gte.status()).status).toMatchObject({ state: 'error', error: 'Download interrupted' });
    await h.gte.resolve();
    expect(h.prepare).toHaveBeenCalledOnce();
    h.prepare.mockResolvedValueOnce();
    h.gte.retry();
    await flush();
    expect(h.prepare).toHaveBeenCalledTimes(2);
    expect((await h.gte.status()).status.state).toBe('ready');
    h.gte.dispose();
  });

  it('aborts managed preparation on shutdown without loading or reporting failure', async () => {
    const h = managed();
    await h.gte.resolve();
    await flush();
    h.gte.dispose();
    expect(h.prepare.mock.calls[0][1].signal.aborted).toBe(true);
    h.pending.reject(new Error('aborted'));
    await flush();
    expect(h.onFailure).not.toHaveBeenCalled();
    expect(h.fake.ensureRerank).not.toHaveBeenCalled();
  });
});

describe('Stem GTE Memory remembered pair scores', () => {
  // A fake worker that scores each pair alone, as embed-worker.ts does: the
  // score is a function of (query, doc) only, and results come back sorted.
  function scoringManager() {
    const h = manager();
    const score = (q: string, d: string) => (q.length * 7 + d.length * 13 + d.charCodeAt(0)) % 17 - 8;
    h.fake.rerank.mockImplementation(async (query: string, docs: string[], topN: number) =>
      docs.map((d, index) => ({ index, score: score(query, d) })).sort((a, b) => b.score - a.score).slice(0, topN));
    return { h, score };
  }

  async function readyClient(h: ReturnType<typeof manager>) {
    const gte = createGteMemory({
      directory: '/synthetic/offline-gte', manager: h.manager,
      getSettings: async () => settings(), onFailure: vi.fn(), verify: async () => undefined
    });
    gte.start();
    await flush();
    const client = await gte.resolve();
    if (!client) throw new Error('GTE client not ready');
    return client;
  }

  it('answers exactly as the worker would, and scores a pair only once', async () => {
    const { h, score } = scoringManager();
    const client = await readyClient(h);
    const docs = ['alpha fact', 'beta', 'gamma longer fact', 'delta', 'beta'];
    const first = await client.rerank('trip plans', docs, docs.length);
    const direct = docs.map((d, index) => ({ index, score: score('trip plans', d) })).sort((a, b) => b.score - a.score);
    expect(first).toEqual(direct);
    // One worker request, and the duplicate doc went once.
    expect(h.fake.rerank).toHaveBeenCalledTimes(1);
    expect(h.fake.rerank.mock.calls[0][1]).toEqual(['alpha fact', 'beta', 'gamma longer fact', 'delta']);

    // The same request again: no worker call, same answer.
    expect(await client.rerank('trip plans', docs, docs.length)).toEqual(first);
    expect(h.fake.rerank).toHaveBeenCalledTimes(1);

    // Partly known: only the new pair goes to the worker; topN still applies.
    const more = ['delta', 'epsilon new', 'alpha fact'];
    const mixed = await client.rerank('trip plans', more, 2);
    expect(h.fake.rerank).toHaveBeenCalledTimes(2);
    expect(h.fake.rerank.mock.calls[1][1]).toEqual(['epsilon new']);
    expect(mixed).toEqual(more.map((d, index) => ({ index, score: score('trip plans', d) }))
      .sort((a, b) => b.score - a.score).slice(0, 2));
  });

  it('shares a pair still being scored instead of asking twice', async () => {
    const { h } = scoringManager();
    const client = await readyClient(h);
    const [a, b] = await Promise.all([client.rerank('q', ['x', 'y'], 2), client.rerank('q', ['y', 'x'], 2)]);
    expect(h.fake.rerank).toHaveBeenCalledTimes(1);
    expect(a.map((r) => r.score).sort()).toEqual(b.map((r) => r.score).sort());
  });

  it('does not remember a failed request', async () => {
    const { h } = scoringManager();
    const client = await readyClient(h);
    h.fake.rerank.mockRejectedValueOnce(new Error('worker crashed'));
    await expect(client.rerank('q', ['x'], 1)).rejects.toThrow('worker crashed');
    expect(await client.rerank('q', ['x'], 1)).toHaveLength(1);
    expect(h.fake.rerank).toHaveBeenCalledTimes(2);
  });

  it('head-caps long GTE rerank queries to 1,500 code points while preserving contextual prefixes and sharing pair cache', async () => {
    const { h } = scoringManager();
    const client = await readyClient(h);
    // Plain query longer than GTE_MAX_CURRENT_CHARS (with surrogate pairs) is head-capped cleanly.
    const prefix = '😀'.repeat(GTE_MAX_CURRENT_CHARS);
    const longPlainA = prefix + ' trailing text A';
    const longPlainB = prefix + ' different trailing text B';
    expect(capGteQuery(longPlainA)).toBe(prefix);
    await client.rerank(longPlainA, ['fact one'], 1);
    expect(h.fake.rerank).toHaveBeenCalledTimes(1);
    expect(h.fake.rerank.mock.calls[0][0]).toBe(prefix);
    // A second query with the same 1,500-codepoint head hits pairScores memo with zero extra worker calls.
    await client.rerank(longPlainB, ['fact one'], 1);
    expect(h.fake.rerank).toHaveBeenCalledTimes(1);

    // Contextual factQuery keeps earlier messages intact and caps only the Current message section.
    const longCurrent = 'a'.repeat(GTE_MAX_CURRENT_CHARS) + 'Z'.repeat(500);
    const contextual = client.factQuery!(longCurrent, ['Prior turn one', 'Prior turn two']);
    const cappedContextual = capGteQuery(contextual);
    expect(cappedContextual).toBe(client.factQuery!('a'.repeat(GTE_MAX_CURRENT_CHARS), ['Prior turn one', 'Prior turn two']));
    await client.rerank(contextual, ['fact two'], 1);
    expect(h.fake.rerank).toHaveBeenCalledTimes(2);
    expect(h.fake.rerank.mock.calls[1][0]).toBe(cappedContextual);
  });
});
