// Settings suite — exercises the REAL settings store against the throwaway
// userData path from the electron stub. Focuses on the escapeAction field:
// persistence round-trip and the coerce fallback for missing/garbage values.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  updateChatFeatureSettings,
  backgroundRunFor,
  markOnboardingCompleted,
  memoryRunFor,
  readSettings,
  removeCustomModel,
  saveCustomModel,
  skillsRunFor,
  updateChatsSettings,
  updateMailSettings,
  updateDefaultModel,
  updateDefaults,
  updateEscapeAction,
  updateExecSettings,
  updateLocalProvider,
  updateMemorySettings,
  updateQuickChat,
  updateRetrievalSettings,
  updateSkillsSettings,
  updateTasksSettings
} from '../../src/server/workspace/settings';
import { settingsStorePath } from '../../src/server/workspace/paths';
import { RERANK_CATALOG } from '../../src/server/recall/rerank-catalog';

// The stored id, spelled out: a rename of the constant must not move it.
const GTE = 'gte-memory-20260905-epoch2';
import type { LocalRerankModelId } from '../../src/shared/types';

const path = settingsStorePath();

beforeEach(() => {
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
});
afterEach(() => {
  rmSync(path, { force: true });
});

describe('escapeAction setting', () => {
  it('defaults to off when no file exists', async () => {
    expect((await readSettings()).escapeAction).toBe('off');
  });

  it('round-trips single and twoStage through updateEscapeAction', async () => {
    expect((await updateEscapeAction('single')).escapeAction).toBe('single');
    expect((await readSettings()).escapeAction).toBe('single');
    expect((await updateEscapeAction('twoStage')).escapeAction).toBe('twoStage');
    expect((await readSettings()).escapeAction).toBe('twoStage');
    expect((await updateEscapeAction('off')).escapeAction).toBe('off');
  });

  it('falls back to off for a garbage persisted value', async () => {
    writeFileSync(path, JSON.stringify({ escapeAction: 'bogus' }));
    expect((await readSettings()).escapeAction).toBe('off');
  });

  it('falls back to off when the field is missing', async () => {
    writeFileSync(path, JSON.stringify({ quickChat: {} }));
    expect((await readSettings()).escapeAction).toBe('off');
  });
});

describe('onboarding + default-model settings', () => {
  it('defaults to not-completed and no default model', async () => {
    const s = await readSettings();
    expect(s.onboarding.completed).toBe(false);
    expect(s.defaults.model).toBeNull();
  });

  it('markOnboardingCompleted persists', async () => {
    expect((await markOnboardingCompleted()).onboarding.completed).toBe(true);
    expect((await readSettings()).onboarding.completed).toBe(true);
  });

  it('updateDefaultModel round-trips and clears back to null', async () => {
    expect((await updateDefaultModel('anthropic/claude-sonnet-4')).defaults.model).toBe('anthropic/claude-sonnet-4');
    expect((await readSettings()).defaults.model).toBe('anthropic/claude-sonnet-4');
    expect((await updateDefaultModel(null)).defaults.model).toBeNull();
  });

  it('updateDefaultModel leaves the background model alone', async () => {
    // The two are patched from different places — the model picker writes one on
    // every change — so a whole-object write here would silently discard the
    // background model the user chose in Settings → Models.
    await updateDefaults({ backgroundModel: 'anthropic/claude-haiku-4', backgroundEffort: 'low' });
    expect((await updateDefaultModel('anthropic/claude-sonnet-4')).defaults).toEqual({
      model: 'anthropic/claude-sonnet-4',
      backgroundModel: 'anthropic/claude-haiku-4',
      backgroundEffort: 'low'
    });
  });

  it('backgroundRunFor prefers a pin, then the background model, then nothing', async () => {
    await updateDefaults({
      model: 'anthropic/claude-opus-4',
      backgroundModel: 'anthropic/claude-haiku-4',
      backgroundEffort: 'low'
    });
    const withBackground = await readSettings();
    expect(backgroundRunFor(withBackground, 'subject', { model: 'x/pinned', effort: null })).toEqual({
      model: 'x/pinned',
      effort: 'low'
    });
    expect(backgroundRunFor(withBackground, 'subject', { model: null, effort: null })).toEqual({
      model: 'anthropic/claude-haiku-4',
      effort: 'low'
    });
    // Null, not defaults.model: complete() applies that last rung itself, and
    // resolving it here would freeze the chat model into every background call
    // instead of letting it follow.
    await updateDefaults({ backgroundModel: null });
    expect(backgroundRunFor(await readSettings(), 'subject', { model: null, effort: null }).model).toBeNull();
  });

  it('memoryRunFor skips the background model entirely', async () => {
    // The whole point of memory being outside the deal: turning Quick tasks
    // down to a small cheap model must not drag the one role that reads whole
    // transcripts down with it. Unpinned memory answers null, which complete()
    // resolves to defaults.model — the model you chat with.
    await updateDefaults({
      model: 'anthropic/claude-opus-4',
      backgroundModel: 'anthropic/claude-haiku-4',
      backgroundEffort: 'low'
    });
    await updateMemorySettings({ effort: 'high' });
    const s = await readSettings();
    expect(memoryRunFor(s, null)).toEqual({ model: null, effort: 'high' });
    expect(memoryRunFor(s, 'x/folder-override')).toEqual({ model: 'x/folder-override', effort: 'high' });
  });

  it('skillsRunFor skips the background model too — skills follow the chat model', async () => {
    // Skills used to be the third quick-tasks role, which meant the advertised
    // move — "point Background work at something small" — silently had every
    // skill AUTHORED by that small model. Same shape as memory now: unpinned
    // answers null, which complete() resolves to defaults.model, and the shared
    // cheap model is never consulted.
    await updateDefaults({
      model: 'anthropic/claude-opus-4',
      backgroundModel: 'anthropic/claude-haiku-4',
      backgroundEffort: 'low'
    });
    expect(skillsRunFor(await readSettings())).toEqual({ model: null, effort: null });

    await updateSkillsSettings({ model: 'x/skills-pin', effort: 'high' });
    expect(skillsRunFor(await readSettings())).toEqual({ model: 'x/skills-pin', effort: 'high' });
  });

  it('lets a quick-tasks role pin its own effort, and follows Quick tasks when it has not', async () => {
    // Each job in the Quick tasks group carries its own level, and the
    // two halves fall through INDEPENDENTLY: pinning a model must not silently
    // pin the effort with it (a subject moved to a bigger model still wants to
    // answer fast), and pinning an effort must not freeze the model.
    // The regression this guards is the cheap version of the feature, where a
    // role's effort was read from `defaults.backgroundEffort` outright and the
    // per-role select saved a value nothing ever looked at.
    await updateDefaults({ backgroundModel: 'anthropic/claude-haiku-4', backgroundEffort: 'low' });
    const s = await readSettings();
    expect(backgroundRunFor(s, 'subject', { model: null, effort: null })).toEqual({
      model: 'anthropic/claude-haiku-4',
      effort: 'low'
    });
    expect(backgroundRunFor(s, 'subject', { model: null, effort: 'high' })).toEqual({
      model: 'anthropic/claude-haiku-4',
      effort: 'high'
    });
    expect(backgroundRunFor(s, 'subject', { model: 'x/subject', effort: null })).toEqual({
      model: 'x/subject',
      effort: 'low'
    });
    expect(backgroundRunFor(s, 'subject', { model: 'x/subject', effort: 'off' })).toEqual({
      model: 'x/subject',
      effort: 'off'
    });
  });

  it('ends a job that nobody has set at its own floor, not at the model’s default', async () => {
    // The sane-defaults rung. Out of the box a subject is three words off your
    // first line — reasoning on that is time spent before the chat can be found
    // again.
    //
    // Crucially this is the LAST rung, not a pin. Setting Quick tasks still
    // moves it, which is what the group knob is for.
    const bare = await readSettings();
    expect(backgroundRunFor(bare, 'subject', { model: null, effort: null }).effort).toBe('off');

    await updateDefaults({ backgroundEffort: 'high' });
    const group = await readSettings();
    expect(backgroundRunFor(group, 'subject', { model: null, effort: null }).effort).toBe('high');
  });

  it('persists and coerces the per-role effort pins', async () => {
    // Each role's level lives beside its model in that role's own settings block,
    // and goes through the same gate as every other effort: a level pi would
    // refuse is stored as null, so the job runs at the model's own depth rather
    // than reading as a choice that took effect.
    await updateChatsSettings({ subjectEffort: 'off' });
    await updateExecSettings({ judgeEffort: 'low' });
    await updateSkillsSettings({ effort: 'high' });
    const saved = await readSettings();
    expect(saved.chats.subjectEffort).toBe('off');
    expect(saved.exec.judgeEffort).toBe('low');
    expect(saved.skills.effort).toBe('high');

    writeFileSync(
      path,
      JSON.stringify({
        chats: { subjectEffort: 'ludicrous' },
        exec: { judgeEffort: 42 },
        skills: { effort: '' }
      })
    );
    const junk = await readSettings();
    expect(junk.chats.subjectEffort).toBeNull();
    expect(junk.exec.judgeEffort).toBeNull();
    expect(junk.skills.effort).toBeNull();
  });

  it('keeps every saved skills mode, and gives a missing or unknown one the default', async () => {
    // The default moved from ask to auto on 2026-11-06. A user who picked ask
    // must keep it: only a fresh install, or a value that is not a mode, gets auto.
    for (const mode of ['off', 'ask', 'auto'] as const) {
      writeFileSync(path, JSON.stringify({ skills: { mode } }));
      expect((await readSettings()).skills.mode).toBe(mode);
    }
    writeFileSync(path, JSON.stringify({ skills: { mode: 'sometimes' } }));
    expect((await readSettings()).skills.mode).toBe('auto');
    writeFileSync(path, JSON.stringify({}));
    expect((await readSettings()).skills.mode).toBe('auto');
  });

  it('rejects an effort level that is not one of the known ones', async () => {
    // A level pi would refuse is worse than none: the job runs at the model's
    // own depth either way, but a stored one reads as a choice that took effect.
    writeFileSync(
      path,
      JSON.stringify({ defaults: { backgroundEffort: 'ludicrous' }, memory: { effort: 'high' } })
    );
    const s = await readSettings();
    expect(s.defaults.backgroundEffort).toBeNull();
    expect(s.memory.effort).toBe('high');
  });

  it('coerces garbage values back to defaults', async () => {
    writeFileSync(path, JSON.stringify({ onboarding: { completed: 'yes' }, defaults: { model: 42 } }));
    const s = await readSettings();
    expect(s.onboarding.completed).toBe(false);
    expect(s.defaults.model).toBeNull();
  });
});

describe('the fields a machine owns rather than Stem', () => {
  // The Quick Chat hotkey, the overlay's two visibility flags and the whole
  // "what's new" block moved to client.json in Phase 2 (see client-settings.test.ts).
  // What settings.json must still do is read a file that has them without
  // tripping, and stop carrying them forward — a settings.json written before the
  // split is what every existing install has.
  const LEGACY = {
    quickChat: {
      shortcut: 'Alt+Space',
      showOnAllDisplays: false,
      followAcrossSpaces: false,
      defaultEffort: 'high'
    },
    releaseNotes: { showOnUpdate: false, lastSeenVersion: '0.2.0' }
  };

  it('parses a pre-split settings.json and keeps the fields that are still Stem\'s', async () => {
    writeFileSync(path, JSON.stringify(LEGACY));
    const s = await readSettings();
    expect(s.quickChat.defaultEffort).toBe('high');
    expect(s).not.toHaveProperty('releaseNotes');
    expect(Object.keys(s.quickChat).sort()).toEqual([
      'defaultEffort',
      'defaultModel',
      'defaultServiceTier',
      'finishSound',
      'newThreadTimeoutMs'
    ]);
  });

  it('sheds them on the next write instead of persisting a value nobody reads', async () => {
    writeFileSync(path, JSON.stringify(LEGACY));
    await updateEscapeAction('single');
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(onDisk.releaseNotes).toBeUndefined();
    expect(onDisk.quickChat).not.toHaveProperty('shortcut');
  });

  it('accepts a patch carrying them and simply does not store them', async () => {
    // The client sends the user's whole Quick Chat patch; deciding what belongs
    // in this file is `coerce`'s job and nobody else's.
    const next = await updateQuickChat({ shortcut: 'Alt+Space', finishSound: true });
    expect(next.quickChat.finishSound).toBe(true);
    expect(next.quickChat).not.toHaveProperty('shortcut');
  });

  it('sheds the retired skip-Inbox toggle instead of storing it', async () => {
    // The Inbox is mail now; quick chats never sat in it to be skipped. A stale
    // client patching the old flag must not smuggle it back into the file.
    const next = await updateQuickChat({ skipInbox: true } as never);
    expect(next.quickChat).not.toHaveProperty('skipInbox');
  });

  it('no longer touches the seen-marker when onboarding completes', async () => {
    // The marker is a client's now — the version it records is the version
    // installed on that machine — so the seeding rides the same channel from the
    // other side of the wire.
    const s = await markOnboardingCompleted();
    expect(s.onboarding.completed).toBe(true);
    expect(s).not.toHaveProperty('releaseNotes');
  });
});

describe('scheduled-task notification setting', () => {
  it('defaults to the pop-up alert when no file exists', async () => {
    expect((await readSettings()).tasks.notify).toBe('alert');
  });

  it('round-trips nudge and inbox through updateTasksSettings', async () => {
    expect((await updateTasksSettings({ notify: 'inbox' })).tasks.notify).toBe('inbox');
    expect((await readSettings()).tasks.notify).toBe('inbox');
    expect((await updateTasksSettings({ notify: 'nudge' })).tasks.notify).toBe('nudge');
    expect((await readSettings()).tasks.notify).toBe('nudge');
  });

  it('falls back to alert for a garbage or missing value', async () => {
    // The quiet direction is the dangerous one to guess: a settings.json from an
    // older build has no `tasks` at all, and silently muting a watch task is not
    // something the user asked for.
    writeFileSync(path, JSON.stringify({ tasks: { notify: 'bogus' } }));
    expect((await readSettings()).tasks.notify).toBe('alert');
    writeFileSync(path, JSON.stringify({ quickChat: {} }));
    expect((await readSettings()).tasks.notify).toBe('alert');
  });
});

describe('local provider settings', () => {
  it('defaults to disabled with the servers\' standard URLs', async () => {
    const lp = (await readSettings()).localProviders;
    expect(lp.ollama).toEqual({ enabled: false, baseUrl: 'http://localhost:11434' });
    expect(lp.lmstudio).toEqual({ enabled: false, baseUrl: 'http://localhost:1234' });
    // The custom endpoint has no standard URL — the user supplies one.
    expect(lp.custom).toEqual({ enabled: false, baseUrl: '' });
  });

  it('round-trips a custom endpoint with a key and hand-entered model ids', async () => {
    await updateLocalProvider('custom', {
      enabled: true,
      baseUrl: 'https://gw.example.com/v1',
      apiKey: 'sk-secret',
      models: [' gpt-4o-ish ', '', 'llama-70b']
    });
    expect((await readSettings()).localProviders.custom).toEqual({
      enabled: true,
      baseUrl: 'https://gw.example.com/v1',
      apiKey: 'sk-secret',
      models: ['gpt-4o-ish', 'llama-70b'] // trimmed, blanks dropped
    });
    // Re-adding without a key clears the old one rather than inheriting it.
    await updateLocalProvider('custom', { apiKey: '', models: [] });
    expect((await readSettings()).localProviders.custom).toEqual({
      enabled: true,
      baseUrl: 'https://gw.example.com/v1'
    });
  });

  it('keeps multiple named custom endpoints independently', async () => {
    await updateLocalProvider('custom-hai-openai', {
      enabled: true,
      name: 'HAI OpenAI',
      baseUrl: 'http://localhost:6655/openai',
      api: 'openai-completions',
      apiKey: 'openai-key',
      models: ['gpt-5']
    });
    await updateLocalProvider('custom-hai-anthropic', {
      enabled: true,
      name: 'HAI Anthropic',
      baseUrl: 'http://localhost:6655/anthropic',
      api: 'anthropic-messages',
      apiKey: 'anthropic-key',
      models: ['claude-opus']
    });
    const providers = (await readSettings()).localProviders;
    expect(providers['custom-hai-openai']).toMatchObject({ name: 'HAI OpenAI', api: 'openai-completions' });
    expect(providers['custom-hai-anthropic']).toMatchObject({ name: 'HAI Anthropic', api: 'anthropic-messages' });
  });

  it('drops arbitrary dynamic provider keys while preserving valid named custom endpoints', async () => {
    writeFileSync(path, JSON.stringify({ localProviders: {
      'custom-good': { enabled: true, name: 'Good', baseUrl: 'http://good', models: ['m'] },
      evil: { enabled: true, baseUrl: 'http://evil', models: ['m'] }
    } }));
    const providers = (await readSettings()).localProviders;
    expect(providers['custom-good']).toMatchObject({ enabled: true, name: 'Good' });
    expect((providers as Record<string, unknown>).evil).toBeUndefined();
  });

  it('round-trips the anthropic-messages flavor on the custom endpoint', async () => {
    await updateLocalProvider('custom', {
      enabled: true,
      baseUrl: 'http://proxy.example:9999/anthropic/v1',
      api: 'anthropic-messages',
      apiKey: 'sk-secret',
      models: ['anthropic--claude-4.8-opus']
    });
    expect((await readSettings()).localProviders.custom).toEqual({
      enabled: true,
      baseUrl: 'http://proxy.example:9999/anthropic/v1',
      api: 'anthropic-messages',
      apiKey: 'sk-secret',
      models: ['anthropic--claude-4.8-opus']
    });
  });

  it('round-trips the openai-completions flavor on the custom endpoint (persisted verbatim, not defaulted-away)', async () => {
    // Two states must be distinguishable in a saved settings.json:
    //  - `api: 'openai-completions'` — user hand-picked OpenAI Chat Completions.
    //  - api field absent — the provider hasn't been through the new flavored
    //    Enable path (older Stem build, or fresh state).
    // Both fall back to the openai-completions default downstream, but the
    // persisted form differs so a future debug read can tell them apart.
    await updateLocalProvider('custom', {
      enabled: true,
      baseUrl: 'http://proxy.example:9999/openai/v1',
      api: 'openai-completions',
      apiKey: 'sk-secret',
      models: ['gpt-x']
    });
    expect((await readSettings()).localProviders.custom).toEqual({
      enabled: true,
      baseUrl: 'http://proxy.example:9999/openai/v1',
      api: 'openai-completions',
      apiKey: 'sk-secret',
      models: ['gpt-x']
    });
  });

  it('strips the api field for ollama/lmstudio (hand-edited settings.json cannot force it)', async () => {
    // Only `custom` may opt into anthropic-messages; a hand-edited settings.json
    // trying to set it on ollama must round-trip without the field.
    await updateLocalProvider('ollama', {
      enabled: true,
      baseUrl: 'http://localhost:11434',
      api: 'anthropic-messages' as never
    });
    expect((await readSettings()).localProviders.ollama).toEqual({
      enabled: true,
      baseUrl: 'http://localhost:11434'
    });
  });

  it('round-trips enable + custom URL per provider independently', async () => {
    await updateLocalProvider('ollama', { enabled: true, baseUrl: 'http://box:11434' });
    const lp = (await readSettings()).localProviders;
    expect(lp.ollama).toEqual({ enabled: true, baseUrl: 'http://box:11434' });
    expect(lp.lmstudio.enabled).toBe(false);
    // partial patch keeps the other field
    await updateLocalProvider('ollama', { enabled: false });
    expect((await readSettings()).localProviders.ollama).toEqual({ enabled: false, baseUrl: 'http://box:11434' });
  });

  it('coerces garbage values back to defaults', async () => {
    writeFileSync(path, JSON.stringify({ localProviders: { ollama: { enabled: 'yes', baseUrl: 42 }, bogus: {} } }));
    const lp = (await readSettings()).localProviders;
    expect(lp.ollama).toEqual({ enabled: false, baseUrl: 'http://localhost:11434' });
    expect(Object.keys(lp).sort()).toEqual(['custom', 'lmstudio', 'ollama']);
  });

  // Per-model overrides are the one field whose whole purpose is to survive
  // things — a rebuild of models.json, a disconnect, a coercion pass. Every one
  // of those is somewhere it could quietly be dropped instead.
  describe('per-model overrides', () => {
    const OVERRIDES = {
      'qwen3-32b': { reasoning: true, thinkingLevelMap: { off: 'off', high: 'high' } }
    };

    it('round-trips on the custom endpoint, and stays absent when unset', async () => {
      await updateLocalProvider('custom', { enabled: true, baseUrl: 'http://box:8000' });
      expect((await readSettings()).localProviders.custom).toEqual({
        enabled: true,
        baseUrl: 'http://box:8000'
      });
      await updateLocalProvider('custom', { modelOverrides: OVERRIDES });
      expect((await readSettings()).localProviders.custom.modelOverrides).toEqual(OVERRIDES);
    });

    it('survives the patch a disconnect sends', async () => {
      // ipc/auth.ts clears the key and the model list on disconnect and leaves
      // these alone on purpose: the strings take real debugging to find.
      await updateLocalProvider('custom', {
        enabled: true,
        baseUrl: 'http://box:8000',
        apiKey: 'sk-secret',
        models: ['qwen3-32b'],
        modelOverrides: OVERRIDES
      });
      await updateLocalProvider('custom', { enabled: false, apiKey: '', models: [] });
      expect((await readSettings()).localProviders.custom).toEqual({
        enabled: false,
        baseUrl: 'http://box:8000',
        modelOverrides: OVERRIDES
      });
    });

    it('is cleared by an empty object, so the box can be emptied', async () => {
      await updateLocalProvider('custom', { enabled: true, baseUrl: 'http://box:8000', modelOverrides: OVERRIDES });
      await updateLocalProvider('custom', { modelOverrides: {} });
      expect((await readSettings()).localProviders.custom.modelOverrides).toBeUndefined();
    });

    it('keeps a fragment the deeper guard would reject, so it can be corrected', async () => {
      // Dropping the text on read is the exact failure this feature exists to
      // end. models-config validates before writing models.json; settings only
      // check the shape.
      writeFileSync(
        path,
        JSON.stringify({
          localProviders: {
            custom: {
              enabled: true,
              baseUrl: 'http://box:8000',
              modelOverrides: { 'qwen3-32b': { reasoning: 'yes' }, '  ': {}, bad: 7 }
            }
          }
        })
      );
      // The non-object entry and the blank id go (they are not overrides at all);
      // the wrongly-typed value stays for the user to fix.
      expect((await readSettings()).localProviders.custom.modelOverrides).toEqual({
        'qwen3-32b': { reasoning: 'yes' }
      });
    });

    it('is a custom-endpoint field only', async () => {
      await updateLocalProvider('ollama', { enabled: true, modelOverrides: OVERRIDES });
      expect((await readSettings()).localProviders.ollama.modelOverrides).toBeUndefined();
    });
  });
});

describe('embeddings settings migration + coercion', () => {
  it('defaults to local / embeddinggemma-2 when no file exists', async () => {
    const emb = (await readSettings()).retrieval.embeddings;
    expect(emb.mode).toBe('local');
    expect(emb.localModel).toBe('embeddinggemma-2');
  });

  // The own-server mode was removed in 0.6.0. Whoever was on it lands on what a
  // fresh install gets rather than on Off, and the endpoint fields are dropped.
  it('moves the removed own-server mode to the built-in default, dropping its fields', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        retrieval: {
          embeddings: {
            mode: 'remote',
            localModel: 'multilingual-e5-small',
            baseUrl: 'http://box:9999',
            model: 'my-embed',
            apiKey: 'sk-1'
          }
        }
      })
    );
    expect((await readSettings()).retrieval.embeddings).toEqual({ mode: 'local', localModel: 'embeddinggemma-2' });
  });

  it('moves a legacy enabled:true endpoint to the built-in default too', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        retrieval: {
          embeddings: { baseUrl: 'http://box:9999', model: 'my-embed', apiKey: 'sk-1', enabled: true }
        }
      })
    );
    expect((await readSettings()).retrieval.embeddings).toEqual({ mode: 'local', localModel: 'embeddinggemma-2' });
  });

  it('migrates a legacy enabled:false endpoint to the local default', async () => {
    // enabled:false is indistinguishable from "never touched" (defaults persist),
    // so it takes the new local default; an explicit Off mode remains available.
    writeFileSync(
      path,
      JSON.stringify({
        retrieval: {
          embeddings: { baseUrl: 'http://localhost:11434', model: 'qwen3-embedding:8b', apiKey: null, enabled: false }
        }
      })
    );
    expect((await readSettings()).retrieval.embeddings.mode).toBe('local');
  });

  it('coerces garbage mode/localModel back to defaults', async () => {
    writeFileSync(path, JSON.stringify({ retrieval: { embeddings: { mode: 'bogus', localModel: 'bogus' } } }));
    const emb = (await readSettings()).retrieval.embeddings;
    expect(emb.mode).toBe('local');
    expect(emb.localModel).toBe('embeddinggemma-2');
  });

  it('moves an install on an embedder retired in 0.6.0 to the default', async () => {
    for (const retired of ['multilingual-e5-base', 'embeddinggemma-300m']) {
      writeFileSync(path, JSON.stringify({ retrieval: { embeddings: { mode: 'local', localModel: retired } } }));
      expect((await readSettings()).retrieval.embeddings.localModel).toBe('embeddinggemma-2');
    }
  });

  it('round-trips mode and localModel through updateRetrievalSettings', async () => {
    await updateRetrievalSettings({ embeddings: { mode: 'local', localModel: 'multilingual-e5-small' } });
    // A mode switch is a partial patch — the chosen model survives it.
    await updateRetrievalSettings({ embeddings: { mode: 'off' } });
    await updateRetrievalSettings({ embeddings: { mode: 'local' } });
    const emb = (await readSettings()).retrieval.embeddings;
    expect(emb.mode).toBe('local');
    expect(emb.localModel).toBe('multilingual-e5-small');
    // Off round-trips too (it is a real persisted mode, not just absence).
    await updateRetrievalSettings({ embeddings: { mode: 'off' } });
    expect((await readSettings()).retrieval.embeddings.mode).toBe('off');
  });
});

describe('reranker settings migration + coercion', () => {
  it('defaults to local / Stem GTE Memory when no file exists (the gate ships on)', async () => {
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', factModel: GTE });
  });

  it('moves the removed own-server mode to the fresh-install default, dropping its fields', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        retrieval: {
          reranker: {
            mode: 'remote',
            localModel: 'bge-reranker-v2-m3',
            baseUrl: 'http://box:8012',
            model: 'my-reranker',
            apiKey: 'sk-2'
          }
        }
      })
    );
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', factModel: GTE });
  });

  it('moves a legacy enabled:true endpoint to the fresh-install default too', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        retrieval: {
          reranker: { baseUrl: 'http://box:8012', model: 'my-reranker', apiKey: 'sk-2', enabled: true }
        }
      })
    );
    const rr = (await readSettings()).retrieval.reranker;
    expect(rr).toEqual({ mode: 'local', factModel: GTE });
  });

  it('migrates a legacy enabled:false endpoint to the local default (never had a mode choice)', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        retrieval: { reranker: { baseUrl: 'http://localhost:8080', model: '', apiKey: null, enabled: false } }
      })
    );
    expect((await readSettings()).retrieval.reranker.mode).toBe('local');
  });

  it('preserves an explicit off — defaulting the gate on must not override the user', async () => {
    writeFileSync(path, JSON.stringify({ retrieval: { reranker: { mode: 'off' } } }));
    expect((await readSettings()).retrieval.reranker.mode).toBe('off');
  });

  it('coerces garbage mode/localModel back to defaults and round-trips an explicit off', async () => {
    writeFileSync(path, JSON.stringify({ retrieval: { reranker: { mode: 'bogus', localModel: 'bogus' } } }));
    // No second model stands in for one Stem cannot name: the one default does.
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', factModel: GTE });
    await updateRetrievalSettings({ reranker: { mode: 'off' } });
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'off', factModel: GTE });
  });

  // Regression: the allowlist used to be a hand-kept copy of the catalog and
  // silently reverted 'qwen3-reranker-0.6b' to bge on save. Every catalog id
  // must round-trip.
  it('accepts every catalog reranker model in place of the default', async () => {
    for (const id of Object.keys(RERANK_CATALOG)) {
      await updateRetrievalSettings({ reranker: { mode: 'local', localModel: id as LocalRerankModelId } });
      expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', localModel: id });
    }
  });

  it('stores one model: GTE drops the catalog id, a catalog pick drops GTE', async () => {
    // The shape Stem wrote before 0.8.5: a catalog id kept beside the GTE choice.
    writeFileSync(path, JSON.stringify({ retrieval: { reranker: {
      mode: 'local', localModel: 'qwen3-reranker-0.6b', factModel: GTE
    } } }));
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', factModel: GTE });
    await updateRetrievalSettings({ reranker: { localModel: 'qwen3-reranker-0.6b', factModel: 'configured' } });
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', localModel: 'qwen3-reranker-0.6b' });
    expect(JSON.parse(readFileSync(path, 'utf8')).retrieval.reranker.factModel).toBeUndefined();
    await updateRetrievalSettings({ reranker: { factModel: GTE } });
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', factModel: GTE });
  });

  it('does not move a stored catalog choice to GTE', async () => {
    // A reranker section from before the field existed is a user who set up
    // recall already; the release popup offers GTE, the coercion must not force it.
    writeFileSync(path, JSON.stringify({ retrieval: { reranker: { mode: 'local', localModel: 'qwen3-reranker-0.6b' } } }));
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', localModel: 'qwen3-reranker-0.6b' });
    // An unrecognized fact model beside it changes nothing either.
    writeFileSync(path, JSON.stringify({ retrieval: { reranker: {
      mode: 'local', localModel: 'bge-reranker-v2-m3', factModel: 'unknown-model'
    } } }));
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', localModel: 'bge-reranker-v2-m3' });
  });

  it('a fresh install starts on Stem GTE Memory, with no catalog model beside it', async () => {
    const fresh = (await readSettings()).retrieval.reranker;
    expect(fresh).toEqual({ mode: 'local', factModel: GTE });
    // A file with no reranker section at all is the same first launch.
    writeFileSync(path, JSON.stringify({ retrieval: { embeddings: { mode: 'local' } } }));
    expect((await readSettings()).retrieval.reranker.factModel).toBe(GTE);
    // And the default survives the first unrelated write.
    await updateRetrievalSettings({ embeddings: { mode: 'local' } });
    expect((await readSettings()).retrieval.reranker.factModel).toBe(GTE);
  });
});

// Models the user imported that Stem has no catalog entry for. Two things are
// load-bearing here: a stage may select one (the id is no longer a closed set),
// and an entry must not be droppable while it is the one in use — coercion would
// then move the stage to a curated model on the next read, which reads as a
// model switch the user never made.
describe('imported (non-catalog) models', () => {
  const bge = {
    repo: 'BAAI/bge-small-en-v1.5',
    label: 'BGE Small',
    dtype: 'q8',
    approxSizeMB: 130,
    dim: null,
    prefixes: { query: '', passage: '' }
  };

  it('defaults to no imported models', async () => {
    const r = (await readSettings()).retrieval;
    expect(r.customEmbedModels).toEqual([]);
    expect(r.customRerankModels).toEqual([]);
  });

  it('saves an entry, derives its id from the repo, and lets a stage select it', async () => {
    const saved = await saveCustomModel('embed', bge);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.retrieval.customEmbedModels).toEqual([{ ...bge, id: 'custom:BAAI/bge-small-en-v1.5' }]);
    await updateRetrievalSettings({ embeddings: { mode: 'local', localModel: 'custom:BAAI/bge-small-en-v1.5' } });
    expect((await readSettings()).retrieval.embeddings.localModel).toBe('custom:BAAI/bge-small-en-v1.5');
  });

  it('rejects an id that names neither a catalog model nor an imported one', async () => {
    await updateRetrievalSettings({ embeddings: { mode: 'local', localModel: 'custom:nobody/nothing' } });
    expect((await readSettings()).retrieval.embeddings.localModel).toBe('embeddinggemma-2');
    await updateRetrievalSettings({ reranker: { mode: 'local', localModel: 'custom:nobody/nothing' } });
    expect((await readSettings()).retrieval.reranker).toEqual({ mode: 'local', factModel: GTE });
  });

  it('refuses a description with no usable repo id, and one that could climb out of the cache', async () => {
    for (const repo of ['', 'no-slash', '../../etc', 'a/b/c']) {
      const result = await saveCustomModel('embed', { ...bge, repo });
      expect(result.ok).toBe(false);
    }
    expect((await readSettings()).retrieval.customEmbedModels).toEqual([]);
  });

  it('replaces rather than duplicates when the same model is described again', async () => {
    await saveCustomModel('embed', bge);
    const again = await saveCustomModel('embed', { ...bge, label: 'BGE (renamed)', dim: 384 });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.retrieval.customEmbedModels).toHaveLength(1);
    expect(again.retrieval.customEmbedModels[0]).toMatchObject({ label: 'BGE (renamed)', dim: 384 });
  });

  it('prefills a reranker floor from the curated model with the same scoring mode', async () => {
    const saved = await saveCustomModel('rerank', {
      repo: 'me/some-reranker',
      label: 'Some reranker',
      dtype: 'q8',
      approxSizeMB: 400,
      scoring: 'causal-yes-no'
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const qwen = RERANK_CATALOG['qwen3-reranker-0.6b'];
    expect(saved.retrieval.customRerankModels[0]).toMatchObject({
      scoring: 'causal-yes-no',
      minRelevantScore: qwen.minRelevantScore,
      factGateScore: qwen.factGateScore
    });
  });

  it('refuses to remove the entry that is currently selected', async () => {
    await saveCustomModel('embed', bge);
    await updateRetrievalSettings({ embeddings: { mode: 'local', localModel: 'custom:BAAI/bge-small-en-v1.5' } });
    const refused = await removeCustomModel('embed', 'custom:BAAI/bge-small-en-v1.5');
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error).toContain('selected model');
    expect((await readSettings()).retrieval.customEmbedModels).toHaveLength(1);
    // …and succeeds once something else is selected. The weights stay on disk.
    await updateRetrievalSettings({ embeddings: { localModel: 'multilingual-e5-small' } });
    const removed = await removeCustomModel('embed', 'custom:BAAI/bge-small-en-v1.5');
    expect(removed.ok).toBe(true);
    expect((await readSettings()).retrieval.customEmbedModels).toEqual([]);
  });

  it('says so when asked to remove a model that is not in the list', async () => {
    const result = await removeCustomModel('rerank', 'custom:nobody/nothing');
    expect(result.ok).toBe(false);
  });

  it('drops a persisted entry that is not describable, and the selection with it', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        retrieval: {
          embeddings: { mode: 'local', localModel: 'custom:BAAI/bge-small-en-v1.5' },
          customEmbedModels: [{ ...bge, dtype: 'made-up' }]
        }
      })
    );
    const r = (await readSettings()).retrieval;
    expect(r.customEmbedModels).toEqual([]);
    expect(r.embeddings.localModel).toBe('embeddinggemma-2');
  });
});

describe('exec settings', () => {
  it('defaults to enabled + assisted with an auto judge and an empty allowlist', async () => {
    const exec = (await readSettings()).exec;
    expect(exec).toEqual({
      enabled: true,
      approvalMode: 'assisted',
      judgeModel: null,
      judgeEffort: null,
      judgeAllow: '',
      judgeDeny: '',
      judgeEnvironment: '',
      allowlist: [],
      allowRegex: [],
      deviceAllowlists: {},
      scratchTtlDays: 30,
      windowsShell: 'git-bash',
      gitBashPath: null
    });
  });

  it('launders the per-device allowlists like the shared one, and drops empty or malformed buckets', async () => {
    await updateExecSettings({
      deviceAllowlists: {
        'mac-1': ['  yt-dlp ', 'yt-dlp', '', 'x'.repeat(300)],
        'gone-1': [],
        'bad-1': 'not-a-list'
      } as never
    });
    expect((await readSettings()).exec.deviceAllowlists).toEqual({ 'mac-1': ['yt-dlp'] });
  });

  it('keeps "Never" for scratch, and refuses a TTL that would sweep everything now', async () => {
    // null is a real answer here, so it has to survive the coercion that turns
    // every other unusable value into the default.
    expect((await updateExecSettings({ scratchTtlDays: null })).exec.scratchTtlDays).toBeNull();
    for (const bad of [0, -1, Number.NaN]) {
      expect((await updateExecSettings({ scratchTtlDays: bad })).exec.scratchTtlDays).toBe(30);
    }
    expect((await updateExecSettings({ scratchTtlDays: 7 })).exec.scratchTtlDays).toBe(7);
  });

  it('round-trips a patch through updateExecSettings', async () => {
    const next = await updateExecSettings({ enabled: false, judgeModel: 'anthropic/claude-haiku-4' });
    expect(next.exec.enabled).toBe(false);
    expect(next.exec.judgeModel).toBe('anthropic/claude-haiku-4');
    const grown = await updateExecSettings({
      allowlist: ['git push', 'npm'],
      allowRegex: ['kubectl(?:\\s+.*)?\\s+get(?:\\s+.*)?'],
      approvalMode: 'yolo'
    });
    expect(grown.exec.allowlist).toEqual(['git push', 'npm']);
    expect(grown.exec.allowRegex).toEqual(['kubectl(?:\\s+.*)?\\s+get(?:\\s+.*)?']);
    expect(grown.exec.approvalMode).toBe('yolo');
    expect((await readSettings()).exec.enabled).toBe(false);
  });

  it('coerces a garbage allowlist: drops non-strings/empties, trims, dedupes', async () => {
    writeFileSync(
      path,
      JSON.stringify({ exec: { enabled: 'yes', judgeModel: '  ', allowlist: ['git push ', 'git push', 7, '', null] } })
    );
    const exec = (await readSettings()).exec;
    expect(exec.enabled).toBe(true);
    expect(exec.judgeModel).toBeNull();
    expect(exec.allowlist).toEqual(['git push']);
  });

  it('coerces regex rules: trims, dedupes, and drops malformed entries', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        exec: {
          allowRegex: ['  kubectl .* get .*  ', 'kubectl .* get .*', '(', '', 7, 'x'.repeat(201)]
        }
      })
    );
    expect((await readSettings()).exec.allowRegex).toEqual(['kubectl .* get .*']);
  });

  it('coerces an unknown approval mode back to assisted', async () => {
    writeFileSync(path, JSON.stringify({ exec: { approvalMode: 'chaotic-evil' } }));
    expect((await readSettings()).exec.approvalMode).toBe('assisted');
    writeFileSync(path, JSON.stringify({ exec: { approvalMode: 'manual' } }));
    expect((await readSettings()).exec.approvalMode).toBe('manual');
  });

  it('defaults windowsShell to git-bash and keeps it without a saved path', async () => {
    writeFileSync(path, JSON.stringify({ exec: { windowsShell: 'powershell', gitBashPath: 7 } }));
    expect((await readSettings()).exec.windowsShell).toBe('git-bash');
    expect((await readSettings()).exec.gitBashPath).toBeNull();
    writeFileSync(path, JSON.stringify({ exec: { windowsShell: 'git-bash' } }));
    expect((await readSettings()).exec.windowsShell).toBe('git-bash');
    writeFileSync(path, JSON.stringify({ exec: { windowsShell: 'cmd' } }));
    expect((await readSettings()).exec.windowsShell).toBe('cmd');
    const next = await updateExecSettings({
      windowsShell: 'git-bash',
      gitBashPath: 'C:\\Program Files\\Git\\bin\\bash.exe'
    });
    expect(next.exec.windowsShell).toBe('git-bash');
    expect(next.exec.gitBashPath).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
  });
});

describe('mail settings', () => {
  it('defaults the exchange cap to 10 and round-trips a patch', async () => {
    expect((await readSettings()).mail).toEqual({ exchangeCap: 10 });
    const next = await updateMailSettings({ exchangeCap: 5 });
    expect(next.mail.exchangeCap).toBe(5);
    expect((await readSettings()).mail.exchangeCap).toBe(5);
  });

  it('clamps the cap to a sane band and coerces junk to the default', async () => {
    // 0 would refuse every consultation; an absurd cap makes the guard decorative.
    writeFileSync(path, JSON.stringify({ mail: { exchangeCap: 0 } }));
    expect((await readSettings()).mail.exchangeCap).toBe(1);
    writeFileSync(path, JSON.stringify({ mail: { exchangeCap: 9999 } }));
    expect((await readSettings()).mail.exchangeCap).toBe(100);
    writeFileSync(path, JSON.stringify({ mail: { exchangeCap: 'lots' } }));
    expect((await readSettings()).mail.exchangeCap).toBe(10);
  });
});

describe('chats settings', () => {
  it('defaults to writing subjects everywhere, on the backend model, with two preview lines', async () => {
    expect((await readSettings()).chats).toEqual({
      subjects: 'everywhere',
      subjectModel: null,
      subjectEffort: null,
      previewLines: 2
    });
  });

  it('round-trips a patch through updateChatsSettings', async () => {
    const next = await updateChatsSettings({ subjects: 'inbox', subjectModel: 'anthropic/claude-haiku-4' });
    expect(next.chats.subjects).toBe('inbox');
    expect(next.chats.subjectModel).toBe('anthropic/claude-haiku-4');
    // A later patch must not reset the fields it doesn't mention.
    const lines = await updateChatsSettings({ previewLines: 0 });
    expect(lines.chats.previewLines).toBe(0);
    expect(lines.chats.subjects).toBe('inbox');
    expect((await readSettings()).chats.previewLines).toBe(0);
  });

  it('drops the retired global autoFile switch (filing is per folder now)', async () => {
    writeFileSync(path, JSON.stringify({ chats: { autoFile: false } }));
    expect((await readSettings()).chats).not.toHaveProperty('autoFile');
  });

  it('keeps every valid previewLines value, including the one that equals the default', async () => {
    for (const n of [0, 1, 2] as const) {
      writeFileSync(path, JSON.stringify({ chats: { previewLines: n } }));
      expect((await readSettings()).chats.previewLines).toBe(n);
    }
  });

  it('coerces junk back to the defaults rather than to off', async () => {
    // A settings.json written by an older build has no `chats` at all; silently
    // switching the feature off for those users is the wrong failure direction.
    writeFileSync(
      path,
      JSON.stringify({ chats: { subjects: 'sometimes', subjectModel: '  ', subjectEffort: 'ludicrous', previewLines: 9 } })
    );
    expect((await readSettings()).chats).toEqual({
      subjects: 'everywhere',
      subjectModel: null,
      subjectEffort: null,
      previewLines: 2
    });
  });
});


describe('chat features setting', () => {
  it('starts with coding, computer and browser off and no target, and image generation on', async () => {
    writeFileSync(path, JSON.stringify({}));
    expect((await readSettings()).chatFeatures).toEqual({
      coding: { allow: false, target: null },
      computer: { allow: false, target: null },
      browser: { allow: false, target: null },
      images: { allow: true },
      voice: { allow: true }
    });
  });

  it('keeps image generation switched off once saved off', async () => {
    writeFileSync(path, JSON.stringify({}));
    const next = await updateChatFeatureSettings({ images: { allow: false } });
    expect(next.chatFeatures.images).toEqual({ allow: false });
    expect((await readSettings()).chatFeatures.images).toEqual({ allow: false });
  });

  it('keeps voice chat switched off once saved off', async () => {
    writeFileSync(path, JSON.stringify({}));
    const next = await updateChatFeatureSettings({ voice: { allow: false } });
    expect(next.chatFeatures.voice).toEqual({ allow: false });
    expect((await readSettings()).chatFeatures.voice).toEqual({ allow: false });
  });

  it('keeps well-formed targets, trims them, and drops blank or malformed ones', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        chatFeatures: {
          coding: { allow: true, target: { agent: ' claude ', device: ' dev-1 ' } },
          computer: { allow: 'yes', target: { device: '   ' } },
          browser: { allow: true, target: { device: ' mac-2 ' } }
        }
      })
    );
    expect((await readSettings()).chatFeatures).toEqual({
      coding: { allow: true, target: { agent: 'claude', device: 'dev-1' } },
      computer: { allow: false, target: null },
      browser: { allow: true, target: { device: 'mac-2' } },
      images: { allow: true },
      voice: { allow: true }
    });
    writeFileSync(path, JSON.stringify({ chatFeatures: { coding: { allow: true, target: { device: 'dev-1' } } } }));
    // A target with no agent is "let the model choose", not half a target.
    expect((await readSettings()).chatFeatures.coding).toEqual({ allow: true, target: null });
  });

  it('patches one feature without touching the other', async () => {
    writeFileSync(path, JSON.stringify({ chatFeatures: { computer: { allow: true, target: { device: 'mac-1' } } } }));
    const next = await updateChatFeatureSettings({ coding: { allow: true, target: { agent: 'codex' } } });
    expect(next.chatFeatures).toEqual({
      coding: { allow: true, target: { agent: 'codex' } },
      computer: { allow: true, target: { device: 'mac-1' } },
      browser: { allow: false, target: null },
      images: { allow: true },
      voice: { allow: true }
    });
  });
});

describe('harness agents setting', () => {
  it('keeps command overrides and drops the retired per-agent model pin on read', async () => {
    writeFileSync(
      path,
      JSON.stringify({
        harness: {
          enabled: true,
          agents: { claude: { model: 'claude-fable-5' }, opencode: { command: 'opencode acp', model: 'x' } }
        }
      })
    );
    const s = await readSettings();
    // The global enable switch is gone (coding is a persona-pin capability);
    // a stored value is dropped rather than resurrected.
    expect(s.harness).not.toHaveProperty('enabled');
    // Models live on persona pins now (PersonaHarnessPin.model); a stored
    // global pin must not leak into runs through some other path.
    expect(s.harness.agents).toEqual({ opencode: { command: 'opencode acp' } });
  });
});
