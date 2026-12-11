// New ChatGPT models found through the backend's Codex model list.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoveredCodexModels,
  knownCodexModels,
  readDiscoveryCache,
  refreshCodexDiscovery,
  thinkingLevelMapFor,
  type RemoteCodexModel
} from '../../src/server/pi/codex-discovery';
import { OPENAI_CODEX_MODELS } from '@earendil-works/pi-ai/providers/openai-codex.models';

const bundled = Object.values(OPENAI_CODEX_MODELS) as any[];

const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((effort) => ({ effort }));
const remote = (slug: string, extra: Partial<RemoteCodexModel> = {}): RemoteCodexModel => ({
  slug,
  display_name: slug.toUpperCase(),
  visibility: 'list',
  supported_in_api: true,
  context_window: 400000,
  input_modalities: ['text', 'image'],
  supported_reasoning_levels: efforts,
  ...extra
});

describe('discoveredCodexModels', () => {
  it('adds GPT-6.3 Astra modelled on the newest Astra pi lists', () => {
    const [m, ...rest] = discoveredCodexModels([
      remote('gpt-6.2-astra'),
      remote('gpt-6.3-astra', { display_name: 'GPT-6.3-Astra', context_window: 400000 })
    ], bundled);
    expect(rest).toEqual([]);
    const sibling = (OPENAI_CODEX_MODELS as Record<string, any>)['gpt-6.2-astra'];
    expect(m).toMatchObject({
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      contextWindow: 400000,
      input: ['text', 'image'],
      cost: sibling.cost,
      thinkingLevelMap: { off: null, minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }
    });
    // models.json entries carry no provider or catalog type of their own.
    expect(m).not.toHaveProperty('provider');
    expect(m).not.toHaveProperty('type');
  });

  it('skips hidden models, ones the API cannot serve, and ones pi already lists', () => {
    expect(
      discoveredCodexModels([
        remote('gpt-reserve', { visibility: 'hide' }),
        remote('gpt-7-x', { supported_in_api: false }),
        remote('gpt-6.1-sol')
      ], bundled)
    ).toEqual([]);
  });

  it('a new line copies the newest model pi lists', () => {
    const [m] = discoveredCodexModels([remote('gpt-7-nova')], [
      { id: 'gpt-6-sol', api: 'a', contextWindow: 1 },
      { id: 'gpt-6.2-sol', api: 'b', contextWindow: 2 }
    ]);
    expect(m).toMatchObject({ id: 'gpt-7-nova', api: 'b', contextWindow: 400000 });
  });
});

describe('knownCodexModels', () => {
  let dir = '';
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  it('counts the models pi downloaded from pi.dev as known', async () => {
    dir = mkdtempSync(join(tmpdir(), 'stem-store-'));
    const store = join(dir, 'models-store.json');
    writeFileSync(store, JSON.stringify({ 'openai-codex': { models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }] } }));
    const known = await knownCodexModels(store);
    expect(discoveredCodexModels([remote('gpt-6.3-astra')], known)).toEqual([]);
    // No store file: only the bundled catalog.
    expect((await knownCodexModels(join(dir, 'missing.json'))).length).toBe(bundled.length);
  });
});

describe('thinkingLevelMapFor', () => {
  it('maps a missing level to the next one up and Off only with "none"', () => {
    expect(thinkingLevelMapFor(['none', 'medium', 'high'])).toEqual({
      off: 'none',
      minimal: 'medium',
      low: 'medium',
      medium: 'medium',
      high: 'high',
      xhigh: null,
      max: null
    });
  });
});

describe('refreshCodexDiscovery', () => {
  let dir = '';
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  function answering(models: RemoteCodexModel[], status = 200): typeof fetch {
    return (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      expect(String(url)).toMatch(/^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?client_version=/);
      expect(headers.Authorization).toBe('Bearer tok');
      return new Response(JSON.stringify({ models }), { status });
    }) as unknown as typeof fetch;
  }

  it('records new models, reports a change once, and remembers what it wrote', async () => {
    dir = mkdtempSync(join(tmpdir(), 'stem-discovery-'));
    const path = join(dir, 'd.json');
    expect((await refreshCodexDiscovery('tok', { path, builtin: bundled, fetchImpl: answering([remote('gpt-6.3-astra')]) })).changed).toBe(true);
    expect((await refreshCodexDiscovery('tok', { path, builtin: bundled, fetchImpl: answering([remote('gpt-6.3-astra')]) })).changed).toBe(false);
    // pi now lists it: discovery drops it but keeps ownership so the sync strips it.
    const builtin = [{ id: 'gpt-6.2-astra' }, { id: 'gpt-6.3-astra' }];
    expect((await refreshCodexDiscovery('tok', { path, builtin, fetchImpl: answering([remote('gpt-6.3-astra')]) })).changed).toBe(true);
    expect(await readDiscoveryCache(path)).toMatchObject({ models: [], owned: ['gpt-6.3-astra'] });
  });

  it('a refused list leaves the last discovery in place', async () => {
    dir = mkdtempSync(join(tmpdir(), 'stem-discovery-'));
    const path = join(dir, 'd.json');
    await refreshCodexDiscovery('tok', { path, builtin: bundled, fetchImpl: answering([remote('gpt-6.3-astra')]) });
    await expect(refreshCodexDiscovery('tok', { path, builtin: bundled, fetchImpl: answering([], 401) })).rejects.toThrow(/HTTP 401/);
    expect((await readDiscoveryCache(path))?.models.map((m) => m.id)).toEqual(['gpt-6.3-astra']);
  });
});
