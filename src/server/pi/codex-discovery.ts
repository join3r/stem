// ChatGPT models that appeared after the pi release Stem ships.
//
// pi bundles its model catalog at build time, so a model OpenAI launches today
// would stay out of the picker until pi cuts a release, Stem bumps to it and
// every user installs the new build. The ChatGPT backend publishes the list it
// serves to Codex (`/backend-api/codex/models`, the call Codex CLI makes at
// start): Stem reads that list with the user's own ChatGPT sign-in, and every
// listed model pi does not know yet is written to models.json (see
// catalog-backfill.ts), modelled on its closest sibling pi does know.
//
// Once a pi bump lists the model itself, discovery stops writing it and the
// sync removes Stem's entry, so pi's own metadata takes over.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { OPENAI_CODEX_MODELS } from '@earendil-works/pi-ai/providers/openai-codex.models';
import { accountIdFromToken } from '../voice/realtime';
import { replaceFile } from '../replace-file';
import { piHome } from '../workspace/paths';
import type { BackfillModel } from './catalog-backfill';

type Fetch = typeof fetch;

export const CODEX_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models';
/**
 * The backend filters the list by the asking client's version. A high version
 * asks for everything; an older one is the fallback should it refuse that.
 */
const CLIENT_VERSIONS = ['999.0.0', '0.167.0'];

/** One entry of the ChatGPT backend's Codex model list (the fields Stem reads). */
export interface RemoteCodexModel {
  slug: string;
  display_name?: string;
  visibility?: string;
  supported_in_api?: boolean;
  context_window?: number;
  input_modalities?: string[];
  supported_reasoning_levels?: Array<{ effort?: string }>;
}

/** The ChatGPT backend's Codex model list, or an error saying why not. */
export async function fetchCodexModelList(token: string, fetchImpl: Fetch = fetch): Promise<RemoteCodexModel[]> {
  const account = accountIdFromToken(token);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    originator: 'pi',
    accept: 'application/json',
    ...(account ? { 'chatgpt-account-id': account } : {})
  };
  let lastError = '';
  for (const version of CLIENT_VERSIONS) {
    const res = await fetchImpl(`${CODEX_MODELS_URL}?client_version=${version}`, {
      headers,
      signal: AbortSignal.timeout(15_000)
    });
    if (!res.ok) {
      lastError = `HTTP ${res.status}`;
      continue;
    }
    const body = (await res.json()) as { models?: unknown };
    if (!Array.isArray(body.models)) throw new Error('ChatGPT answered without a model list.');
    return body.models.filter(
      (m): m is RemoteCodexModel => !!m && typeof m === 'object' && typeof (m as RemoteCodexModel).slug === 'string'
    );
  }
  throw new Error(`ChatGPT refused the model list (${lastError}).`);
}

/** The ChatGPT models the bundled pi release lists. */
function bundledCodexModels(): BackfillModel[] {
  return (Object.values(OPENAI_CODEX_MODELS) as unknown as BackfillModel[]).filter((m) => m && typeof m.id === 'string');
}

/**
 * The ChatGPT models pi knows: the bundled ones plus the newer catalog pi
 * itself downloads from pi.dev every few hours (models-store.json in pi's
 * home). A model pi.dev already describes is left to pi, so Stem's guessed
 * entry never shadows pi's own.
 */
export async function knownCodexModels(storePath = join(piHome(), 'models-store.json')): Promise<BackfillModel[]> {
  const known = bundledCodexModels();
  try {
    const store = JSON.parse(await readFile(storePath, 'utf8')) as { 'openai-codex'?: { models?: unknown } };
    const models = store['openai-codex']?.models;
    if (Array.isArray(models)) {
      known.push(...models.filter((m): m is BackfillModel => !!m && typeof m === 'object' && typeof (m as BackfillModel).id === 'string'));
    }
  } catch {
    // quiet: no store yet (pi has not reached pi.dev) means only the bundled catalog is known.
  }
  return known;
}

/** "gpt-6.2-astra" → [6, 2]; ids without a version sort last. */
function versionOf(id: string): number[] {
  const m = /(\d+(?:\.\d+)*)/.exec(id);
  return m ? m[1].split('.').map(Number) : [];
}

function compareVersionsDesc(a: string, b: string): number {
  const va = versionOf(a);
  const vb = versionOf(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? -1) - (va[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

/** "gpt-6.3-astra" → "astra": the line a model belongs to. */
function familyOf(id: string): string {
  return id.split('-').pop() ?? '';
}

const PI_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * pi's thinkingLevelMap from the efforts the backend says a model takes: a
 * level it takes maps to itself, one it doesn't to the next one up, and Off
 * only when it takes "none".
 */
export function thinkingLevelMapFor(efforts: string[]): Record<string, string | null> {
  const map: Record<string, string | null> = { off: efforts.includes('none') ? 'none' : null };
  for (let i = 0; i < PI_LEVELS.length; i++) {
    const level = PI_LEVELS[i];
    const up = PI_LEVELS.slice(i).find((l) => efforts.includes(l));
    map[level] = up ?? null;
  }
  return map;
}

/** "GPT-6.3-Astra" → "GPT-6.3 Astra", matching how pi names its own. */
function displayName(remote: RemoteCodexModel): string {
  const name = remote.display_name?.trim() || remote.slug;
  return name.replace(/^(GPT-\d+(?:\.\d+)*)-(?=[A-Za-z])/, '$1 ');
}

/**
 * The models.json entries for every model the backend lists for picking that
 * the bundled pi doesn't know. Each copies its newest sibling in the same line
 * (Astra from the newest Astra pi lists, and so on; the newest model of any
 * line when there is none), then takes the name, context window, inputs and
 * effort levels from the backend. Cost is the sibling's: an estimate, and
 * ChatGPT sign-ins pay with the plan anyway.
 */
export function discoveredCodexModels(remote: RemoteCodexModel[], builtin: BackfillModel[]): BackfillModel[] {
  if (!builtin.length) return [];
  const known = new Set(builtin.map((m) => m.id));
  const newestFirst = [...builtin].sort((a, b) => compareVersionsDesc(a.id, b.id));
  const out: BackfillModel[] = [];
  for (const r of remote) {
    if (known.has(r.slug) || r.visibility !== 'list' || r.supported_in_api === false) continue;
    const template = newestFirst.find((m) => familyOf(m.id) === familyOf(r.slug)) ?? newestFirst[0];
    // models.json entries name no provider or catalog type of their own.
    const base: Record<string, unknown> = structuredClone({ ...template });
    delete base.provider;
    delete base.type;
    const efforts = (r.supported_reasoning_levels ?? []).map((l) => l.effort).filter((e): e is string => typeof e === 'string');
    const input = (r.input_modalities ?? []).filter((x) => x === 'text' || x === 'image');
    out.push({
      ...base,
      id: r.slug,
      name: displayName(r),
      ...(typeof r.context_window === 'number' && r.context_window > 0 ? { contextWindow: r.context_window } : {}),
      ...(input.includes('text') ? { input } : {}),
      ...(efforts.length ? { thinkingLevelMap: thinkingLevelMapFor(efforts) } : {})
    });
    known.add(r.slug);
  }
  return out;
}

/** What discovery last found, kept beside models.json for the sync to read. */
export interface DiscoveryCache {
  checkedAt: number;
  /** Entries to write for the openai-codex provider. */
  models: BackfillModel[];
  /** Every id discovery ever wrote, so the sync can remove ones no longer wanted. */
  owned: string[];
}

export function discoveryCachePath(): string {
  return process.env.STEM_CODEX_DISCOVERY_FILE ?? join(piHome(), 'stem-discovered-models.json');
}

export async function readDiscoveryCache(path = discoveryCachePath()): Promise<DiscoveryCache | null> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as Partial<DiscoveryCache>;
    if (!Array.isArray(raw.models) || !Array.isArray(raw.owned)) return null;
    return {
      checkedAt: typeof raw.checkedAt === 'number' ? raw.checkedAt : 0,
      models: raw.models.filter((m): m is BackfillModel => !!m && typeof m.id === 'string'),
      owned: raw.owned.filter((id): id is string => typeof id === 'string')
    };
  } catch {
    // quiet: no file (never checked, or not signed in to ChatGPT) means nothing discovered.
    return null;
  }
}

async function writeDiscoveryCache(cache: DiscoveryCache, path = discoveryCachePath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(cache, null, 2));
  await replaceFile(tmp, path);
}

/**
 * Ask ChatGPT which models it serves and record the ones pi doesn't list.
 * `changed` means models.json must be synced and pi restarted to show it;
 * `added` names every model Stem now adds.
 */
export async function refreshCodexDiscovery(
  token: string,
  opts: { fetchImpl?: Fetch; path?: string; builtin?: BackfillModel[] } = {}
): Promise<{ changed: boolean; added: string[] }> {
  const remote = await fetchCodexModelList(token, opts.fetchImpl);
  const models = discoveredCodexModels(remote, opts.builtin ?? (await knownCodexModels()));
  const previous = await readDiscoveryCache(opts.path);
  const owned = [...new Set([...(previous?.owned ?? []), ...models.map((m) => m.id)])];
  const changed = JSON.stringify(previous?.models ?? []) !== JSON.stringify(models);
  await writeDiscoveryCache({ checkedAt: Date.now(), models, owned }, opts.path);
  return { changed, added: models.map((m) => m.id) };
}
