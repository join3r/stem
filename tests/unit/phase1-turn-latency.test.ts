import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recallStore } from '../../src/server/recall/store';
import { setRetrievalClients } from '../../src/server/recall/retrieval';
import { buildRecallContext } from '../../src/server/recall/inject';
import { createEmbedSchedule } from '../../src/server/recall/embed-schedule';
import { DEFAULT_EMBED_BUDGETS, scheduledEmbed, type EmbeddingsClient } from '../../src/server/recall/embeddings';
import { createEmbedWorkerManager } from '../../src/server/recall/embed-manager';
import { createGteMemory, GTE_MEMORY_ID } from '../../src/server/recall/gte-memory';
import type { WorkerTransport } from '../../src/server/recall/embed-worker-host';
import { semanticSearchDocsCoreOrThrow, semanticSearchMessagesCore } from '../../src/server/recall/search-core';
import { selectSkills, type SkillRecordish } from '../../src/server/skills/inject';
import { ensureSkillVectors } from '../../src/server/skills/vectors';
import { PiRuntime } from '../../src/server/pi/runtime';
import { newTurnContext } from '../../src/server/pi/normalize';
import type { RerankClient } from '../../src/server/recall/rerank';
import type { RetrievalSettings } from '../../src/shared/types';

let tempDir: string;

function vec(values: number[]): Float32Array {
  return Float32Array.from(values);
}

function buf(values: number[]): Buffer {
  const f = vec(values);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'stem-phase1-latency-'));
  recallStore.resetFacts();
  recallStore.resetEpisodic({ skipVacuum: true });
});

afterEach(() => {
  setRetrievalClients({ embeddings: null, rerank: null });
  rmSync(tempDir, { recursive: true, force: true });
});

afterAll(() => {
  recallStore.close();
});

describe('Phase 1 turn-latency optimizations', () => {
  it('embeds small stale skill updates with urgent:true instead of sleeping through the 10s query lull', async () => {
    const schedule = createEmbedSchedule({ lullMs: 5_000 });
    const observedOpts: Array<{ kind: string; urgent?: boolean; count: number }> = [];
    const client: EmbeddingsClient = {
      available: async () => true,
      modelId: async () => 'local:test-embed',
      embed: async (texts, kind = 'passage', opts) => {
        observedOpts.push({ kind, urgent: opts?.urgent, count: texts.length });
        return scheduledEmbed(
          async (batch) => batch.map(() => vec([1, 0, 0])),
          texts,
          kind,
          DEFAULT_EMBED_BUDGETS,
          schedule,
          opts
        );
      }
    };

    const records: SkillRecordish[] = [
      { slug: 's1', name: 'Check invoice', description: 'Find and summarize invoices in email', body: 'Steps...' },
      { slug: 's2', name: 'Deploy app', description: 'Run deployment script for production', body: 'Steps...' }
    ];

    const t0 = Date.now();
    await selectSkills('please check my invoice from telekom', records, {
      embeddings: client,
      rerank: null,
      examples: new Map([['s1', ['find my invoice', 'check telekom bill']]])
    });
    const elapsed = Date.now() - t0;

    // Without urgent:true this would sleep for lullMs (5000 ms) right after the query embed.
    expect(elapsed).toBeLessThan(1_000);
    expect(observedOpts[0]).toEqual({ kind: 'query', urgent: undefined, count: 1 });
    expect(observedOpts.slice(1).every((c) => c.kind === 'passage' && c.urgent === true)).toBe(true);
  });

  it('batches skill+example pairs into one IPC rerank call when scoresPairsIndependently is true and matches per-pair output', async () => {
    const embed: EmbeddingsClient = {
      available: async () => true,
      modelId: async () => 'local:test-embed',
      embed: async (texts) => texts.map((t) => (t.includes('invoice') ? vec([1, 0]) : vec([0.8, 0.6])))
    };
    const records: SkillRecordish[] = [
      { slug: 'invoice', name: 'Invoice Check', description: 'Check incoming invoices', body: 'Body 1' },
      { slug: 'deploy', name: 'Deploy', description: 'Deploy service', body: 'Body 2' }
    ];
    const examples = new Map<string, readonly string[]>([
      ['invoice', ['check my bill', 'find invoice']],
      ['deploy', ['ship to prod', 'deploy release']]
    ]);
    const scoreOf = (doc: string) => (doc.includes('bill') ? 1.5 : doc.includes('invoice') ? -2.0 : -6.0);

    const singleIpcCalls: string[][] = [];
    const independentRr: RerankClient = {
      scoresPairsIndependently: true,
      available: async () => true,
      minRelevantScore: async () => -4.5,
      skillExampleFloor: async () => -3.5,
      rerank: async (_q, docs) => {
        singleIpcCalls.push(docs);
        return docs.map((d, index) => ({ index, score: scoreOf(d) })).sort((a, b) => b.score - a.score);
      }
    };

    const perPairCalls: string[][] = [];
    const perPairRr: RerankClient = {
      available: async () => true,
      minRelevantScore: async () => -4.5,
      skillExampleFloor: async () => -3.5,
      rerank: async (_q, docs) => {
        perPairCalls.push(docs);
        return docs.map((d, index) => ({ index, score: scoreOf(d) })).sort((a, b) => b.score - a.score);
      }
    };

    const a = await selectSkills('please check my telekom bill', records, { embeddings: embed, rerank: independentRr, examples });
    const b = await selectSkills('please check my telekom bill', records, { embeddings: embed, rerank: perPairRr, examples });

    expect(singleIpcCalls).toHaveLength(1);
    expect(singleIpcCalls[0]).toHaveLength(6); // 2 skills * (1 desc + 2 examples)
    expect(perPairCalls).toHaveLength(6);
    expect(a.inlined).toEqual(b.inlined);
    expect(a.indexed).toEqual(b.indexed);
  });

  it('sends cancel-rerank on abort/timeout and promote-rerank when a live turn joins an in-flight prefetch', async () => {
    const sent: Array<Record<string, unknown>> = [];
    let onMsg: ((msg: unknown) => void) | null = null;
    const transport: WorkerTransport = {
      send: (msg) => sent.push(msg as Record<string, unknown>),
      onMessage: (cb) => { onMsg = cb; },
      onExit: () => {},
      kill: () => {}
    };
    const manager = createEmbedWorkerManager({
      spawn: () => transport,
      cacheDir: () => tempDir,
      rerankTimeoutMs: 60
    });
    const settings: RetrievalSettings = {
      embeddings: { mode: 'local', localModel: 'embeddinggemma-2' },
      reranker: { mode: 'local', localModel: 'bge-reranker-v2-m3', factModel: GTE_MEMORY_ID },
      customEmbedModels: [],
      customRerankModels: []
    };
    const gte = createGteMemory({
      directory: tempDir,
      manager,
      getSettings: async () => settings,
      onFailure: () => {},
      verify: async () => {}
    });
    await gte.resolve();
    await new Promise((r) => setTimeout(r, 10));
    await gte.resolve();
    onMsg!({ type: 'rerank-status', status: { model: GTE_MEMORY_ID, state: 'ready' } });
    const client = await gte.resolve();
    expect(client).not.toBeNull();
    expect(client!.scoresPairsIndependently).toBe(true);

    // 1. Aborted prefetch sends cancel-rerank to the worker.
    const ac = new AbortController();
    const aborted = client!.rerank('draft query', ['doc a', 'doc b'], 2, { priority: 'prefetch', signal: ac.signal });
    const firstReq = sent.find((m) => m.type === 'rerank')!;
    expect(firstReq.priority).toBe('prefetch');
    ac.abort();
    await expect(aborted).rejects.toThrow(/aborted/i);
    expect(sent.some((m) => m.type === 'cancel-rerank' && m.id === firstReq.id)).toBe(true);

    // 2. Live turn joining an in-flight prefetch promotes it to turn priority.
    const sharedPrefetch = client!.rerank('same query', ['doc x'], 1, { priority: 'prefetch' });
    const sharedReq = sent.filter((m) => m.type === 'rerank').at(-1)!;
    const sharedTurn = client!.rerank('same query', ['doc x'], 1, { priority: 'turn' });
    expect(sent.some((m) => m.type === 'promote-rerank' && m.id === sharedReq.id)).toBe(true);
    onMsg!({ type: 'rerank-result', id: sharedReq.id, results: [{ index: 0, score: 2.5 }] });
    expect(await sharedTurn).toEqual([{ index: 0, score: 2.5 }]);
    expect(await sharedPrefetch).toEqual([{ index: 0, score: 2.5 }]);

    // 3. Timeout also sends cancel-rerank so the worker stops grinding.
    const timedOut = manager.rerank('slow', ['d1'], 1);
    const slowReq = sent.filter((m) => m.type === 'rerank').at(-1)!;
    await expect(timedOut).rejects.toThrow(/timed out/i);
    expect(sent.some((m) => m.type === 'cancel-rerank' && m.id === slowReq.id)).toBe(true);

    gte.dispose();
  });

  it('runs episodic search concurrently with fact reranking, reuses its memo byte-identically, and invalidates on new capture', async () => {
    const model = 'local:test-embed';
    const factId = recallStore.upsertFact('The user prefers trains over flights.', 'explicit')!;
    recallStore.upsertFactVector(factId, model, vec([1, 0]));
    // Seed enough background messages so FTS5 bm25 IDF clears FTS_SCORE_CEILING (-0.1).
    const baseTs = Math.floor(Date.now() / 1000) - 3600;
    for (let i = 0; i < 6; i++) {
      recallStore.recordMessage({ threadId: `bg-${i}`, role: 'user', text: `Unrelated gardening note number ${i} about tomatoes`, ts: baseTs - i * 10 });
    }
    recallStore.recordMessage({ threadId: 'past-1', role: 'user', text: 'Booked a train ticket to Vienna yesterday', ts: baseTs });

    const embed: EmbeddingsClient = {
      available: async () => true,
      modelId: async () => model,
      embed: async (texts) => texts.map(() => vec([1, 0]))
    };
    setRetrievalClients({ embeddings: embed, rerank: null });

    let releaseRerank!: () => void;
    let rerankStarted = false;
    const rr: RerankClient & { factGateScore(): Promise<number> } = {
      available: async () => true,
      factGateScore: async () => -1.5,
      rerank: async (_q, docs) => {
        rerankStarted = true;
        await new Promise<void>((r) => { releaseRerank = r; });
        return docs.map((_, index) => ({ index, score: 3.0 }));
      }
    };

    const run1 = buildRecallContext('train ticket Vienna', { factReranker: rr, currentThreadId: 'active' });
    // Let embed + episodic FTS run while rerank is still blocked.
    await new Promise((r) => setTimeout(r, 25));
    expect(rerankStarted).toBe(true);
    releaseRerank();
    const firstBlock = await run1;
    expect(firstBlock).toContain('The user prefers trains over flights.');
    expect(firstBlock).toContain('Booked a «train» «ticket» to «Vienna» yesterday');

    // Second identical call produces a 100% byte-identical block.
    const fastRr: RerankClient & { factGateScore(): Promise<number> } = {
      available: async () => true,
      factGateScore: async () => -1.5,
      rerank: async (_q, docs) => docs.map((_, index) => ({ index, score: 3.0 }))
    };
    const secondBlock = await buildRecallContext('train ticket Vienna', { factReranker: fastRr, currentThreadId: 'active' });
    expect(secondBlock).toBe(firstBlock);

    // Capturing a new episodic message immediately invalidates the memo via getEpisodicStamp().
    recallStore.recordMessage({ threadId: 'past-2', role: 'user', text: 'Train to Vienna departs from platform 4', ts: Math.floor(Date.now() / 1000) - 60 });
    const thirdBlock = await buildRecallContext('train ticket Vienna', { factReranker: fastRr, currentThreadId: 'active' });
    expect(thirdBlock).toContain('platform 4');
    expect(thirdBlock).not.toBe(firstBlock);
  });

  it('2-phase semanticSearchMessagesCore and semanticSearchDocsCoreOrThrow filter roles in SQL and return exact best-chunk snippets', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE messages (id INTEGER PRIMARY KEY, thread_id TEXT, turn_id TEXT, role TEXT, ts INTEGER, text TEXT);
      CREATE TABLE message_chunks (message_id INTEGER, chunk_index INTEGER, text TEXT, end_offset INTEGER);
      CREATE TABLE message_chunk_vectors (message_id INTEGER, chunk_index INTEGER, model TEXT, vec BLOB);
      CREATE TABLE message_vectors (message_id INTEGER, model TEXT, vec BLOB);
    `);
    db.prepare(`INSERT INTO messages VALUES (1, 't1', 'u1', 'assistant', 100, 'assistant long match')`).run();
    db.prepare(`INSERT INTO message_chunks VALUES (1, 0, 'assistant long match', 20)`).run();
    db.prepare(`INSERT INTO message_chunk_vectors VALUES (1, 0, 'm', ?)`).run(buf([1, 0]));

    db.prepare(`INSERT INTO messages VALUES (2, 't1', 'u2', 'user', 200, 'prefix chunk zero | winning chunk one')`).run();
    db.prepare(`INSERT INTO message_chunks VALUES (2, 0, 'prefix chunk zero', 17)`).run();
    db.prepare(`INSERT INTO message_chunks VALUES (2, 1, 'winning chunk one', 37)`).run();
    db.prepare(`INSERT INTO message_chunk_vectors VALUES (2, 0, 'm', ?)`).run(buf([0.5, 0.86]));
    db.prepare(`INSERT INTO message_chunk_vectors VALUES (2, 1, 'm', ?)`).run(buf([0.99, 0.14]));

    const hits = semanticSearchMessagesCore(db, vec([1, 0]), 'm', {
      limit: 5,
      minCosine: 0.7,
      roles: ['user']
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.id).toBe(2);
    expect(hits[0]!.snippet).toBe('winning chunk one');
    expect(hits[0]!.text).toBe('prefix chunk zero | winning chunk one');
    db.close();

    const docDb = new DatabaseSync(':memory:');
    docDb.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, rel_path TEXT, title TEXT, mtime INTEGER, text TEXT);
      CREATE TABLE doc_vectors (doc_id INTEGER, model TEXT, vec BLOB);
    `);
    docDb.prepare(`INSERT INTO docs VALUES (10, 'notes/a.md', 'A', 1000, 'Alpha content')`).run();
    docDb.prepare(`INSERT INTO docs VALUES (11, 'notes/b.md', 'B', 2000, 'Beta content')`).run();
    docDb.prepare(`INSERT INTO doc_vectors VALUES (10, 'm', ?)`).run(buf([0.1, 0.99]));
    docDb.prepare(`INSERT INTO doc_vectors VALUES (11, 'm', ?)`).run(buf([0.98, 0.2]));

    const docHits = semanticSearchDocsCoreOrThrow(docDb, vec([1, 0]), 'm', { limit: 5, minCosine: 0.7 });
    expect(docHits).toHaveLength(1);
    expect(docHits[0]!.id).toBe(11);
    expect(docHits[0]!.relPath).toBe('notes/b.md');
    expect(docHits[0]!.text).toBe('Beta content');
    docDb.close();
  });

  it('caches parsed skill vectors in RAM across turns and refreshes when a skill changes', async () => {
    const embedCalls: string[][] = [];
    const embedder = {
      model: 'local:test-embed',
      embed: async (texts: string[]) => {
        embedCalls.push(texts);
        return texts.map((_, i) => vec([i + 1, 0]));
      }
    };
    const r1 = [{ slug: 'a', name: 'Skill A', description: 'First description' }];
    const m1 = await ensureSkillVectors(r1, embedder);
    const m2 = await ensureSkillVectors(r1, embedder);
    expect(embedCalls).toHaveLength(1);
    expect(Array.from(m2.get('a')!)).toEqual(Array.from(m1.get('a')!));

    const r2 = [{ slug: 'a', name: 'Skill A', description: 'Updated description' }];
    await ensureSkillVectors(r2, embedder);
    expect(embedCalls).toHaveLength(2);
  });

  it('lazy judge loader preserves exact pre-prompt JSONL snapshot even after new lines are appended', async () => {
    const runtime = new PiRuntime({
      workspaceRoot: join(tempDir, 'workspace'),
      sessionsDir: join(tempDir, 'sessions'),
      piHome: join(tempDir, 'pi-home')
    });
    const sessionFile = join(tempDir, 'chat-1.jsonl');
    const prePromptLines = [
      JSON.stringify({ type: 'session', version: 3, id: 't-lazy', cwd: tempDir }),
      JSON.stringify({ id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: 'Earlier user message' } })
    ].join('\n') + '\n';
    writeFileSync(sessionFile, prePromptLines, 'utf8');

    const internal = runtime as unknown as {
      sessionFiles: Map<string, string>;
      attachJudgeContext(turn: ReturnType<typeof newTurnContext>, tid: string, input: { input: string }, isNew: boolean): Promise<void>;
      resolveTurnJudge(turn: ReturnType<typeof newTurnContext>): Promise<{ userWords: string[]; actions: unknown[]; reply?: string } | undefined>;
    };
    internal.sessionFiles.set('t-lazy', sessionFile);

    const turn = newTurnContext('t-lazy', 'turn-1');
    await internal.attachJudgeContext(turn, 't-lazy', { input: 'Current turn message' }, false);
    // Not parsed yet before any tool call!
    expect(turn.judge).toBeUndefined();
    expect(turn.judgeLoader).toBeDefined();

    // Simulate pi appending a new user message AFTER sendPrompt.
    appendFileSync(
      sessionFile,
      `${JSON.stringify({ id: 'e2', parentId: 'e1', type: 'message', message: { role: 'user', content: 'POST-PROMPT APPENDED TEXT' } })}\n`
    );

    const resolved = await internal.resolveTurnJudge(turn);
    expect(resolved?.userWords).toEqual(['Earlier user message', 'Current turn message']);
    expect(resolved?.userWords.join(' ')).not.toContain('POST-PROMPT APPENDED TEXT');
    expect(resolved?.reply).toBe('Current turn message');
  });
});
