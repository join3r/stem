// Built-in provider models Stem writes into models.json until pi lists them.
import { describe, expect, it } from 'vitest';
import { applyCatalogBackfill, mergeDiscovered } from '../../src/server/pi/catalog-backfill';

const astra = { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' };

describe('applyCatalogBackfill', () => {
  it('strips the GPT-6.2 entries now that pi lists them itself', () => {
    const providers: Record<string, any> = {
      'openai-codex': { models: [{ id: 'gpt-6.2-astra' }, { id: 'gpt-6.2-sol' }] }
    };
    applyCatalogBackfill(providers);
    expect(providers).toEqual({});
  });

  it('is stable: a second pass changes nothing', () => {
    const providers: Record<string, any> = {};
    applyCatalogBackfill(providers);
    const once = JSON.stringify(providers);
    applyCatalogBackfill(providers);
    expect(JSON.stringify(providers)).toBe(once);
  });

  it('keeps hand-added models and other provider fields', () => {
    const providers: Record<string, any> = {
      'openai-codex': { baseUrl: 'https://proxy.example', models: [{ id: 'my-model' }] },
      ollama: { baseUrl: 'http://x', api: 'openai-completions', models: [{ id: 'q' }] }
    };
    applyCatalogBackfill(providers, { 'openai-codex': [astra] }, {});
    expect(providers['openai-codex'].baseUrl).toBe('https://proxy.example');
    expect(providers['openai-codex'].models.map((m: { id: string }) => m.id)).toEqual(['my-model', 'gpt-6.2-astra']);
    expect(providers.ollama.models).toEqual([{ id: 'q' }]);
  });

  it('removes retired entries and the block it alone created', () => {
    const providers: Record<string, any> = {};
    applyCatalogBackfill(providers, { 'openai-codex': [astra] }, {});
    expect(providers['openai-codex'].models).toEqual([astra]);
    applyCatalogBackfill(providers, {}, { 'openai-codex': ['gpt-6.2-astra'] });
    expect(providers).toEqual({});
  });

  it('removes retired entries but leaves the user’s own', () => {
    const providers: Record<string, any> = {
      'openai-codex': { models: [{ id: 'mine' }, astra] }
    };
    applyCatalogBackfill(providers, {}, { 'openai-codex': ['gpt-6.2-astra'] });
    expect(providers['openai-codex']).toEqual({ models: [{ id: 'mine' }] });
  });
});

describe('mergeDiscovered', () => {
  const astra63 = { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' };

  it('writes discovered models and removes ones discovery dropped', () => {
    const providers: Record<string, any> = {
      'openai-codex': { models: [{ id: 'mine' }, { id: 'gpt-6.25-old' }] }
    };
    const [backfill, retired] = mergeDiscovered(
      { checkedAt: 1, models: [astra63], owned: ['gpt-6.25-old', 'gpt-6.3-astra'] },
      {},
      {}
    );
    applyCatalogBackfill(providers, backfill, retired);
    expect(providers['openai-codex'].models).toEqual([{ id: 'mine' }, astra63]);
  });

  it('once pi lists the model itself, discovery drops it and the sync strips it', () => {
    const providers: Record<string, any> = { 'openai-codex': { models: [astra63] } };
    const [backfill, retired] = mergeDiscovered({ checkedAt: 2, models: [], owned: ['gpt-6.3-astra'] }, {}, {});
    applyCatalogBackfill(providers, backfill, retired);
    expect(providers).toEqual({});
  });

  it('a hand-written entry wins over a discovered one with the same id', () => {
    const hand = { id: 'gpt-6.3-astra', name: 'by hand' };
    const [backfill] = mergeDiscovered({ checkedAt: 1, models: [astra63], owned: [] }, { 'openai-codex': [hand] }, {});
    expect(backfill['openai-codex']).toEqual([hand]);
  });

  it('changes nothing without a discovery file', () => {
    const [backfill, retired] = mergeDiscovered(null, {}, {});
    expect(backfill).toEqual({});
    expect(retired).toEqual({});
  });
});
