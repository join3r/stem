import { registerServer } from './guard';
import type { IpcDeps } from './deps';
import { markOnboardingCompleted, readSettings, updateDefaultModel, updateLocalProvider } from '../workspace/settings';
import { localProviderHealth, probeLocalProvider, probeLocalProviderOn, syncModelsConfig } from '../pi/models-config';
import { parseModelOverrides } from '../pi/model-overrides';
import { relayCallback } from '../pi/oauth-courier';
import { planUsage } from '../voice/realtime';
import { isCustomProviderId, isLocalProviderId } from '../../shared/providers';
import type {
  ApiKeyProviderId,
  AuthProviderId,
  LocalProviderApi,
  LocalProviderId,
  LocalProviderPatch,
  PlanUsage
} from '../../shared/types';

/** The user code the E2E fake shows for the device-code flow (asserted by the wizard spec). */
const E2E_DEVICE_CODE = 'STEM-E2E1';
/** How long that fake keeps the device-code step on screen before completing. */
const E2E_DEVICE_CODE_HOLD_MS = 750;

const USAGE_CACHE_MS = 60_000;
let usageCache: { at: number; value: PlanUsage } | null = null;

/** Provider sign-in (onboarding wizard) + local providers (Ollama / LM Studio / custom). */
export function registerAuthIpc(deps: IpcDeps): void {
  registerServer('auth:providerLogin', async (_e, provider: AuthProviderId) => {
    usageCache = null;
    if (deps.e2e) {
      // Scripted fake: surface the URL step, then complete, so the wizard's
      // whole state machine is exercised without a browser or network. The
      // fake backend flips to authenticated via its login(). xai stands in for
      // the device-code flow — the only one that shows a user code — so that
      // branch is reachable hermetically too.
      if (provider === 'xai') {
        deps.emit('auth:event', {
          kind: 'device-code',
          userCode: E2E_DEVICE_CODE,
          verificationUri: 'https://oauth.example.test/device'
        });
        // A real device flow only completes once the user confirms the code in
        // the browser, i.e. the code stays on screen. Without a hold the fake
        // would emit `done` in the same tick and the step would flash past
        // unobservably — including to the test that guards it renders at all.
        await new Promise((resolve) => setTimeout(resolve, E2E_DEVICE_CODE_HOLD_MS));
      } else {
        deps.emit('auth:event', { kind: 'auth-url', url: 'https://oauth.example.test/authorize' });
      }
      const status = await deps.runtime().login();
      deps.emit('auth:event', { kind: 'done', ok: true, provider });
      void deps.scheduler()?.start(); // mirror onAuthenticated()
      return { ok: true, status };
    }
    const res = await deps.providerAuth()!.login(provider);
    if (!res.ok) return res;
    return { ok: true, status: await deps.onAuthenticated() };
  });
  registerServer('auth:setApiKey', async (_e, provider: ApiKeyProviderId, key: string) => {
    if (deps.e2e) {
      // Test seam: a key containing "e2e-reject" is refused the way a provider
      // refuses a bad key, so the wizard's error and retry path can be driven.
      if (key.includes('e2e-reject')) return { ok: false, error: 'Invalid API key (401). Check the key and try again.' };
      const status = await deps.runtime().login();
      void deps.scheduler()?.start(); // mirror onAuthenticated()
      return { ok: true, status };
    }
    try {
      await deps.providerAuth()!.setApiKey(provider, key);
    } catch (e) {
      // quiet: the wizard puts this string under the key field.
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return { ok: true, status: await deps.onAuthenticated() };
  });
  registerServer('auth:respond', (_e, requestId: string, value: string) => {
    deps.providerAuth()?.respond(requestId, value);
  });
  // A client caught an OAuth callback that was addressed to this server's own
  // loopback listener, because the browser was on the client's machine and
  // 127.0.0.1 there is not 127.0.0.1 here. Replayed to the waiting flow, which
  // is the only thing this channel can do with it — see pi/oauth-courier.ts for
  // why a delivery has to match a sign-in that is actually outstanding.
  registerServer('auth:deliverCallback', async (_e, redirectUri: string, params: Record<string, unknown>) => {
    try {
      await relayCallback(redirectUri, params);
      return { ok: true };
    } catch (e) {
      // quiet: the client that caught the callback is the one waiting on this
      // answer, and a delivery that matched no outstanding sign-in has to say so.
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  // Authoritative liveness probe for a stored credential — used reactively to
  // classify a failed turn (expired/revoked OAuth token vs. a transient error).
  registerServer('auth:check', async (_e, provider: string) => {
    if (deps.e2e) return { alive: true };
    return { alive: await deps.providerAuth()!.isAlive(provider) };
  });
  registerServer(
    'providers:testLocal',
    async (_e, _id: LocalProviderId, baseUrl: string, apiKey?: string, api?: LocalProviderApi, deviceId?: string | null) => {
      // Test seam: an address containing "e2e-unreachable" fails like a server that is not running.
      if (deps.e2e && baseUrl.includes('e2e-unreachable')) return { ok: false, error: 'connect ECONNREFUSED' };
      if (deps.e2e) return { ok: true, models: ['stem-e2e-model'] };
      return deviceId ? probeLocalProviderOn(deviceId, baseUrl, apiKey ?? undefined, api ?? undefined) : probeLocalProvider(baseUrl, apiKey, api);
    }
  );
  registerServer('providers:localHealth', () => localProviderHealth());
  // The ChatGPT plan's 5-hour and weekly windows for the provider tile. Cached
  // briefly: Settings re-reads it on every visit, and the numbers move slowly.
  registerServer('providers:chatgptUsage', async (): Promise<PlanUsage> => {
    if (deps.e2e) return { ok: false, reason: 'No plan usage in tests.' };
    if (usageCache && Date.now() - usageCache.at < USAGE_CACHE_MS) return usageCache.value;
    const token = await deps
      .providerAuth()
      ?.accessToken('openai-codex')
      // quiet: a failed refresh reads as signed out, which the answer says.
      .catch(() => undefined);
    if (!token) return { ok: false, reason: 'Not signed in to ChatGPT.' };
    const value = await planUsage(token);
    usageCache = { at: Date.now(), value };
    return value;
  });
  // "Check again" in Settings: the same sync the 30s refresh runs, now, and the
  // restart that makes pi see a changed list (deferred while a turn streams).
  registerServer('providers:refreshLocal', async () => {
    if (deps.e2e) return {};
    await deps.runtime().refreshLocalModels?.();
    return localProviderHealth();
  });
  registerServer('providers:updateLocal', async (_e, id: LocalProviderId, patch: LocalProviderPatch) => {
    if (!isLocalProviderId(id)) return { ok: false, error: 'Invalid local provider id.' };
    // A named endpoint is only ever shown by its name, so one without a name
    // would be a row nobody can tell apart. The id shape itself was checked above.
    if (isCustomProviderId(id) && id !== 'custom') {
      const existing = (await readSettings()).localProviders[id];
      if (!(patch.name ?? existing?.name)?.trim()) return { ok: false, error: 'Named custom endpoints need a name.' };
    }
    if (deps.e2e) return { ok: true, status: await deps.runtime().login() };
    // Gate the overrides BEFORE anything is persisted. pi fails models.json as a
    // unit, so a single bad type here would empty the whole provider map and take
    // Ollama and LM Studio down with the endpoint being edited — the form gets
    // the reasons back instead, and nothing is written.
    if (patch.modelOverrides !== undefined) {
      const parsed = parseModelOverrides(patch.modelOverrides);
      if (!parsed.ok) return { ok: false, error: parsed.errors.join('\n') };
    }
    try {
      const settings = await updateLocalProvider(id, patch);
      const cfg = settings.localProviders[id];
      // models.json first: the credential write goes through pi's provider
      // login, which only knows providers already present in models.json.
      // syncModelsConfig re-reads settings under its own lock — the patch above
      // is already persisted, so it sees this change or a newer one, never older.
      await syncModelsConfig();
      // The endpoint's own key, or the placeholder for keyless local servers
      // (see ProviderAuth.setApiKey).
      if (cfg.enabled) await deps.providerAuth()!.setApiKey(id, cfg.apiKey?.trim() || 'local');
      else await deps.providerAuth()!.removeProvider(id);
      // pi reads models.json and auth.json only at spawn — restart before
      // onAuthenticated() lists models so the new registry is visible to it.
      await deps.runtime().restart();
    } catch (e) {
      // quiet: the endpoint form shows this instead of closing.
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return { ok: true, status: await deps.onAuthenticated() };
  });
  registerServer('providers:disconnect', async (_e, providerId: string) => {
    usageCache = null;
    if (deps.e2e) return { ok: true, status: await deps.runtime().status() };
    try {
      await deps.providerAuth()!.removeProvider(providerId);
      if (isLocalProviderId(providerId)) {
        // Drop the endpoint's secret with it — re-adding asks for the key again.
        // modelOverrides deliberately stays: the strings take real debugging to
        // find, and an override only applies to a model id that matches, so one
        // left from another endpoint is inert. The add form pre-fills it back —
        // for a named endpoint, whenever the typed name resolves to this id — so
        // it is never applied invisibly.
        await updateLocalProvider(providerId, { enabled: false, apiKey: '', models: [] });
        await syncModelsConfig();
      }
      // The default model must not outlive the provider that served it: pi refuses
      // to start when a spawn names a provider it no longer knows, which would
      // brick the backend for every remaining provider. Cleared here rather than
      // left to onAuthenticated()'s re-pick, which needs a live model list — and
      // therefore the very backend the stale default keeps from starting.
      const { defaults } = await readSettings();
      if (defaults.model?.startsWith(`${providerId}/`)) await updateDefaultModel(null);
      await deps.runtime().restart();
    } catch (e) {
      // quiet: Settings keeps the provider on screen with this as the reason, so
      // a half-finished disconnect is not mistaken for a finished one.
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return { ok: true, status: await deps.onAuthenticated() };
  });
  registerServer('auth:cancel', () => {
    deps.providerAuth()?.cancel();
  });
  registerServer('auth:completeOnboarding', () => markOnboardingCompleted());
}
