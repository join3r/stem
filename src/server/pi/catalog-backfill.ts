// Models a provider already serves that the pi release Stem ships doesn't list
// yet. pi's registry is bundled at build time, so a model OpenAI launches today
// stays invisible until pi cuts a release and Stem bumps to it. models.json lets
// a built-in provider gain models (an entry with a new id is added, one with an
// existing id replaces the built-in), so Stem writes the missing ones there.
//
// Two sources fill it: CATALOG_BACKFILL, written by hand, and the models
// discovery found ChatGPT serving (codex-discovery.ts). When pi is bumped past
// a hand-written entry, move its id to RETIRED_BACKFILL_IDS: the sync then
// strips the entry from users' models.json and pi's built-in metadata takes
// over. Discovered entries retire themselves the same way.

import { readDiscoveryCache, type DiscoveryCache } from './codex-discovery';

/** One model entry in pi's models.json shape. */
export interface BackfillModel {
  id: string;
  [key: string]: unknown;
}

/**
 * Per built-in provider, the models to add by hand. Empty while the bundled pi
 * lists everything Stem knows of; models ChatGPT launches later reach the picker
 * through discovery (codex-discovery.ts) without a Stem release.
 */
export const CATALOG_BACKFILL: Record<string, BackfillModel[]> = {};

/** Ids Stem backfilled in earlier builds and must now remove again. */
export const RETIRED_BACKFILL_IDS: Record<string, string[]> = {
  // Listed by hand until pi 1.6.0 shipped them.
  'openai-codex': ['gpt-6.2-astra', 'gpt-6.2-sol']
};

interface ProviderBlock {
  models?: Array<{ id: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

/**
 * Bring each built-in provider's backfilled models in line with
 * {@link CATALOG_BACKFILL}, in place. Entries the user added by hand keep their
 * place; only ids Stem owns (current or retired) are rewritten or removed. A
 * provider block left with nothing in it is deleted, so models.json goes back
 * to exactly what it was before Stem touched it.
 */
export function applyCatalogBackfill(
  providers: Record<string, ProviderBlock>,
  backfill: Record<string, BackfillModel[]> = CATALOG_BACKFILL,
  retired: Record<string, string[]> = RETIRED_BACKFILL_IDS
): void {
  const touched = new Set([...Object.keys(backfill), ...Object.keys(retired)]);
  for (const provider of touched) {
    const wanted = backfill[provider] ?? [];
    const owned = new Set([...wanted.map((m) => m.id), ...(retired[provider] ?? [])]);
    const block: ProviderBlock = providers[provider] ?? {};
    const kept = (block.models ?? []).filter((m) => !owned.has(m.id));
    const models = [...kept, ...wanted.map((m) => ({ ...m }))];
    if (models.length) block.models = models;
    else delete block.models;
    if (Object.keys(block).length) providers[provider] = block;
    else delete providers[provider];
  }
}

/**
 * The hand-written backfill plus what discovery last found, applied to the
 * providers of models.json in place.
 */
export async function applyStemCatalog(providers: Record<string, ProviderBlock>): Promise<void> {
  const [backfill, retired] = mergeDiscovered(await readDiscoveryCache());
  applyCatalogBackfill(providers, backfill, retired);
}

const CODEX = 'openai-codex';

export function mergeDiscovered(
  discovered: DiscoveryCache | null,
  backfill: Record<string, BackfillModel[]> = CATALOG_BACKFILL,
  retired: Record<string, string[]> = RETIRED_BACKFILL_IDS
): [Record<string, BackfillModel[]>, Record<string, string[]>] {
  if (!discovered) return [backfill, retired];
  const hand = backfill[CODEX] ?? [];
  const handIds = new Set(hand.map((m) => m.id));
  const found = discovered.models.filter((m) => !handIds.has(m.id));
  return [
    { ...backfill, ...(hand.length || found.length ? { [CODEX]: [...hand, ...found] } : {}) },
    { ...retired, [CODEX]: [...new Set([...(retired[CODEX] ?? []), ...discovered.owned])] }
  ];
}
