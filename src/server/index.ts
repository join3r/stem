import { eventTurnId, isSettledMethod } from '../shared/settledTurns';
import { GTE_MEMORY_ID, usesGteMemory } from '../shared/recall-recommended';
import { onMailWorkChanged, recordInnerWork } from './mail/work';
import { join } from 'node:path';
import dns from 'node:dns';
import net from 'node:net';
import { createBackend, type ChatBackend } from './backend';
import {
  chatListOf,
  registerAuthIpc,
  registerChatsIpc,
  registerDevicesIpc,
  registerUpgradeIpc,
  registerMcpIpc,
  registerMemoryIpc,
  registerMemoryCheckIpc,
  memoryCheckLlm,
  registerMailIpc,
  registerInterStemIpc,
  registerPersonasIpc,
  registerPinsIpc,
  registerVoiceIpc,
  registerServer,
  registerShareIpc,
  registerWorkspaceIpc,
  type IpcDeps
} from './ipc';
import { degrade } from './degrade';
import { refreshCodexDiscovery } from './pi/codex-discovery';
import { createServerUpgrader } from './upgrade';
import { InterStemService } from './interstem/service';
import { log } from './log';
import { ensureWorkspace } from './workspace/bootstrap';
import { publishProtectedRootsNow } from './workspace/connected-folders';
import { transportedRawPath } from './files/staging';
import { readChatAudio } from './files/chat-audio';
import { piHome } from './workspace/paths';
import type { TaskScheduler } from './scheduler';
import { MailRouter } from './mail/router';
import { answerMemoryCheck } from './recall/deep-check';
import { nameAfterFirstReply, runMailSubjectPass, type MailSubjectDeps } from './mail/subject';
import { getPersona, onPersonasChanged, resolveClientPersona } from './workspace/personas';
import { listPeople, onPeopleChanged } from './workspace/people';
import { registerPeopleIpc } from './ipc/people';
import { setPeopleContactsSource } from './recall/people-suggest';
import { contactMemoryScheduler } from './interstem/contact-memory';
import { personaTurnFields } from './workspace/persona-turn';
import { initTaskScheduler } from './startup/scheduler';
import { repointRetiredPersonas } from './startup/retired-personas';
import type { ExecService } from './exec/service';
import { detectGitBash } from './exec/git-bash';
import { startScratchSweeper, stopScratchSweeper } from './exec/scratch';
import { initExecService } from './startup/exec';
import { initComputerControl } from './startup/computer';
import { initBrowserControl } from './startup/browser';
import { initHarness } from './startup/harness';
import type { HarnessService } from './harness/service';
import { registerHarnessIpc } from './harness/ipc';
import { registerLlmHostIpc } from './llm-device/ipc';
import { closeLlmRelay } from './llm-device/router';
import { closeHarnessDeviceRouter, harnessDeviceRouter } from './harness/device-host';
import { initSkills } from './startup/skills';
import { cleanWindowContext } from './pi/window-context';
import { practiceSkillFor, practiceStarted, practiceTurnSettled, setPracticeStopper, setRecordingDraftPush } from './startup/record-skills';
import {
  closeTransport,
  pushToClients,
  setPendingApprovalsSource,
  setPendingHarnessApprovalsSource,
  startTransport,
  type TransportEndpoint
} from './startup/transport';
import { setActivityEmitter } from './activity';
import { foldTurnEvent, liveTurnCount, liveTurnIdFor, noteTurnStart } from './live-turns';
import { ChatQueue } from './chat-queue';
import { startTurnOnce } from './start-turn-once';
import { pushApprovalRequest, pushMailReceived, pushPersonMail, pushTurnFinished, type ApprovalPushKind } from './push';
import { mailShareOpened } from './share/notice';
import { mailConversationFor, onMailChanged, onMailReceived, taskMailHistory, taskRunThreadIds } from './workspace/mail';
import { closeApns } from './push/apns';
import { closeDeviceMcpRouter } from './mcp-device/router';
import { closeExecDeviceRouter, resolveHarnessTarget } from './exec-device/router';
import { closeComputerDeviceRouter } from './computer-device/router';
import { closeBrowserDeviceRouter } from './browser-device/router';
import { initRetrieval } from './startup/retrieval';
import { initRecallTasks } from './startup/recall-tasks';
import { ensureUsageTracking } from './skills/usage';
import { initFolderIndexTasks } from './startup/folder-index-tasks';
import { initAutoFileTasks } from './startup/autofile-tasks';
import { closeFolderIndexes } from './folder-index';
import { ProviderAuth } from './pi/provider-auth';
import { isRecallEnabled } from './workspace/memory';
import { captureFromEvent } from './recall/capture';
import { resolveEmbedSpec } from './recall/embed-catalog';
import type { EmbedWorkerManager } from './recall/embed-manager';
import { resolveRerankSpec } from './recall/rerank-catalog';
import { getFactRerankClient, getFactRerankStatus, retryFactRerank } from './recall/retrieval';
import type { ScanWorkerManager } from './recall/scan-manager';
import { backfillChatIndex, reindexChatThread } from './chatsearch/index-sync';
import {
  markOnboardingCompleted,
  readSettings,
  updateChatsSettings,
  updateCustomInstructions,
  updateDefaultModel,
  updateDefaults,
  updateEscapeAction,
  updateExecSettings,
  updateHarnessSettings,
  updateChatFeatureSettings,
  updateMemorySettings,
  updateWebSearch,
  updateQuickChat,
  updateRetrievalSettings,
  updateSkillsSettings,
  updateTasksSettings,
  updateMailSettings
} from './workspace/settings';
import { needsBackendRestart, needsWebSearchConfigWrite, writeWebSearchConfig } from './pi/web-search';
import type {
  ChatsSettings,
  DefaultsSettings,
  ChatFormat,
  CustomInstructionsSettings,
  EscapeAction,
  ExecDecision,
  ExecHostShellInfo,
  ExecSettings,
  HarnessSettings,
  ChatFeatureSettings,
  MemoryModelSettings,
  ModelSummary,
  WebSearchSettings,
  PartialRetrievalSettings,
  RetrievalStage,
  RetrievalTestResult,
  SkillsSettings,
  TasksSettings,
  MailSettings,
  QuickChatSettings,
  RuntimeStatus,
  StartTurnInput,
  PrefetchTurnInput,
  StartTurnResult
} from '../shared/types';
import type { CallerContext } from './ipc/guard';

// The headless composition root. Everything Stem does that is not a window lives
// under this directory, and startServer() is where the pieces are wired together:
// workspace bootstrap, the pi backend, exec, the scheduler, skills, retrieval,
// Recall's background passes, folder indexing, the ~110 channel handlers, and the
// one tap on the backend's event stream that feeds all of them.
//
// It imports no client code and must never import Electron. startServer() brings
// the transport up with everything else and hands back the URL it is listening on;
// from there the relationship is entirely a socket, and a client's credential is
// its own business (shared disk, or a pairing code). There is no
// direct call path left between the two halves, in either direction — which is
// the property that makes `stem-server` on another machine a deployment question
// rather than a code question.

// Prefer IPv4 for all of the server's outbound networking. auth.openai.com (and
// other OAuth token endpoints) are dual-stack, but many networks have no working
// IPv6 route; fetch would then try an AAAA address and die with a bare
// "fetch failed" (EHOSTUNREACH) instead of falling back — breaking the OAuth token
// exchange right after the browser shows "authentication successful". Ordering
// IPv4 first, plus enabling Happy Eyeballs (parallel v4/v6 with fallback), makes
// the token exchange behave like curl and the system browser. Guarded for older
// runtimes that lack the setters.
dns.setDefaultResultOrder?.('ipv4first');
net.setDefaultAutoSelectFamily?.(true);
net.setDefaultAutoSelectFamilyAttemptTimeout?.(1000);

export interface ServerOptions {
  /**
   * True when the app was launched into an alternate profile (--fresh /
   * --profile). Such a profile must land in the onboarding wizard unauthenticated,
   * so pi's auth is not seeded from the user's global ~/.pi.
   */
  alternateProfile: boolean;
  /** The electron-vite dev server, when one is running; null in production. */
  devUrl: string | null;
}

export interface ServerHandle {
  /** Where clients reach this server. Not a credential — see transport/auth.ts. */
  endpoint: TransportEndpoint;
  /**
   * Spawn pi + connect MCP now rather than on the first prompt, and start the
   * scheduler if we are signed in. Fire-and-forget: the client calls it once the
   * UI has painted, to keep the spawn + MCP child processes off that path.
   */
  prewarm(): Promise<void>;
  /** Drain in-flight work and stop everything. Has its own SIGKILL backstop. */
  shutdown(): Promise<void>;
}

// Test seam: when STEM_E2E is set, createBackend() returns the hermetic
// FakeBackend (see backend/fake.ts) — real dispatch, event routing, renderers,
// Recall, and scheduler over deterministic scripted turns. The remaining
// E2E branches below fake only what lives OUTSIDE the backend seam: network
// probes, browser OAuth, and the embedding worker (model downloads).
const E2E = !!process.env.STEM_E2E;

let runtime: ChatBackend | null = null;
let execService: ExecService | null = null;
/** Coding agents (coding_agent tool): service + the embedded acpx host's teardown. */
let harness: { service: HarnessService; close: () => Promise<void> } | null = null;
/** Scheduled-tasks engine (cron/once → autonomous turns). Created in startServer. */
let scheduler: TaskScheduler | null = null;
let mailRouter: MailRouter | null = null;
/** Inter-Stem mail (server/interstem): addresses, relay streams, the send queue. */
let interStem: InterStemService | null = null;
// In-app provider sign-in (OAuth / API key) for the onboarding wizard; created in
// startServer alongside the runtime.
let providerAuth: ProviderAuth | null = null;
// Local embedding worker manager (created in startServer; null until then and
// under E2E, where downloading model weights would break hermeticity).
let embedManager: EmbedWorkerManager | null = null;
// Recall scan worker manager (cosine scans + episodic VACUUM off the main event
// loop). Created in startServer; the worker itself spawns lazily.
let scanManager: ScanWorkerManager | null = null;
// When the user last started/stopped a turn, on any surface. Drives the
// scheduler's isUserActive signal so scheduled runs defer while they're chatting.
let lastInteractiveAt = 0;
// How long after the last interaction the user still counts as "active".
const USER_ACTIVE_WINDOW_MS = 2 * 60 * 1000;
let scheduleMemoryRebuild: () => void = () => {};
let scheduleFolderIndexScan: (delayMs?: number) => void = () => {};
let scheduleAutoFile: (delayMs?: number) => void = () => {};
let scheduleFolderLearn: (delayMs?: number) => void = () => {};
// Late-bound by initRecallTasks; initSkills (wired earlier in boot) closes over it.
let scheduleCurateAfterCreate: (() => void) | null = null;

/**
 * The one server → client path (see startup/transport.ts). Every connected client
 * gets it; each one filters by threadId itself, exactly as the main window always
 * did, so there is no per-audience bookkeeping here.
 *
 * Recorded even when nothing is connected: the transport keeps a bounded ring of
 * recent frames behind the monotonic id, so a client whose stream dropped
 * mid-turn is given the gap back when it returns rather than a truncated answer.
 * Past the ring it is told to resync and refetches instead.
 */
function emit(channel: string, payload: unknown): void {
  pushToClients(channel, payload);
}

/** Chat messages sent while a reply runs (server/chat-queue.ts). */
const chatQueue = new ChatQueue({
  liveTurn: liveTurnIdFor,
  // Assigned where backend:startTurn is registered; a drain only ever runs
  // after a turn, so after that.
  startTurn: (caller, input) => {
    if (!startQueuedTurn) throw new Error('The chat backend is not ready.');
    return startQueuedTurn(caller, input);
  },
  steerTurn: (turnId, message) => runtime?.steerTurn?.(turnId, message) ?? Promise.resolve(null),
  steerConsumed: (steerId) => runtime?.steerConsumed?.(steerId) ?? false,
  emit: (payload) => emit('chats:queueChanged', payload)
});
let startQueuedTurn: ((caller: CallerContext, input: StartTurnInput) => Promise<StartTurnResult>) | null = null;

/**
 * The other half of "something happened": wake a phone that is not looking at
 * the stream. Every call is beside an emit(), never instead of one — the SSE
 * frame is what a client acts on, and the push only asks it to come and look.
 *
 * Off unless APNs is configured, which it is not on an ordinary install, and
 * silent while somebody is at a machine. See server/push/.
 */
function pushApproval(kind: ApprovalPushKind, params: unknown): void {
  // Every one of the four cards carries these two, under these names (see
  // ExecApprovalRequest / McpAdminProposal / InstructionsProposal / SkillProposal).
  const card = params as { id?: string | number; threadId?: string } | undefined;
  if (card?.id === undefined) return;
  pushApprovalRequest(kind, { id: card.id, ...(card.threadId ? { threadId: card.threadId } : {}) });
}

/** Pick a sensible app default from the models the signed-in providers expose. */
function chooseDefaultModel(models: ModelSummary[]): string | null {
  const pick =
    models.find((m) => m.provider === 'openai-codex' && m.id.endsWith('gpt-6.2-sol')) ??
    // A pi catalog without 6.2 (an older bundled pi) still lands on the Sol line.
    models.find((m) => m.provider === 'openai-codex' && m.id.endsWith('gpt-6.1-sol')) ??
    models.find((m) => m.provider === 'anthropic' && /sonnet/i.test(m.id)) ??
    models.find((m) => m.provider === 'anthropic') ??
    // pi lists xai as 4.3 / build-0.1 / 4.5 / 4.6 / 4.7, so the models[0] fallback
    // would put a Grok-only user on a non-flagship model. 4.7 is pi's own default for
    // xai; the bare-provider rung behind it survives the catalog churn xAI is prone
    // to (pi has already dropped Grok 3 and the 4.20 variants).
    models.find((m) => m.provider === 'xai' && m.id.endsWith('grok-4.7')) ??
    models.find((m) => m.provider === 'xai') ??
    models[0];
  return pick?.id ?? null;
}

/**
 * Ask ChatGPT which models it serves now, so one launched after this build's
 * pi release reaches the picker without a Stem update (pi/codex-discovery.ts).
 * Nothing to do when not signed in to ChatGPT.
 */
let codexDiscovery: Promise<void> | null = null;
function discoverCodexModels(): Promise<void> {
  if (E2E) return Promise.resolve();
  codexDiscovery ??= (async () => {
    // quiet: a failed refresh reads as signed out, and then there is nothing to ask.
    const token = await providerAuth?.accessToken('openai-codex').catch(() => undefined);
    if (!token) return;
    const { changed, added } = await refreshCodexDiscovery(token);
    if (changed) log('pi', 'ChatGPT serves models this pi does not list; adding them', { added });
    if (changed) await runtime?.refreshModelCatalog?.();
  })()
    .catch((err) => degrade('pi.codexDiscovery', 'kept the last known list of ChatGPT models', err))
    .finally(() => {
      codexDiscovery = null;
    });
  return codexDiscovery;
}
const CODEX_DISCOVERY_DELAY_MS = 20_000;
const CODEX_DISCOVERY_EVERY_MS = 60 * 60 * 1000;

/**
 * Post-sign-in sequence: persist a default model matching the new provider,
 * restart pi so it re-reads auth.json (it loads credentials once at spawn),
 * and bring up the scheduler. Returns the fresh status for the renderer.
 */
async function onAuthenticated(): Promise<RuntimeStatus> {
  try {
    // listModels spawns pi if needed (doubles as the wizard's prewarm) and is
    // already filtered to providers with credentials.
    const models = await runtime!.listModels();
    const current = (await readSettings()).defaults.model;
    if (!current || !models.some((m) => m.id === current)) {
      // Re-pick when unset or the provider that served the default is gone; an
      // empty list (last provider disconnected) clears it back to the constant.
      await updateDefaultModel(chooseDefaultModel(models));
    }
  } catch (err) {
    // The re-pick is the only thing that clears a default whose provider is
    // gone, and pi refuses to start on a spawn that names one — so a model list
    // that failed here leaves the backend bricked with nothing said about why.
    degrade('auth', 'kept the stored default model unchecked', err);
  }
  // Apply fresh credentials + the new default to the running process.
  await runtime!.restart().catch((err) => {
    // pi reads auth.json and models.json once, at spawn. A restart that did not
    // happen means the credential the user just finished adding never reaches
    // the backend, and the status returned below comes from a process that has
    // never seen it — the wizard then shows a sign-in that looks complete.
    degrade('auth', 'finished sign-in without a backend that has the new credential', err);
  });
  void scheduler?.start();
  recoverDroppedMail();
  void discoverCodexModels();
  return runtime!.status();
}

/** How long after the first signed-in moment the one-time mail naming sweep starts. */
const MAIL_SUBJECT_PASS_DELAY_MS = 30_000;

/** What mail naming calls the model through (see server/mail/subject.ts). */
function mailSubjectDeps(): MailSubjectDeps {
  return { complete: (prompt, opts) => runtime!.complete(prompt, opts) };
}

/**
 * A web-search credential only reaches the search tools on a fresh pi process
 * (see needsBackendRestart), so an edit has to respawn the backend. Debounced
 * because the Settings pane persists keys per keystroke — a restart per character
 * would be absurd — and skipped while a turn is streaming, so pasting a key can
 * never kill a reply in progress. The next spawn picks the file up regardless, so
 * a skipped restart costs correctness nothing beyond the current process.
 */
/**
 * Boot-time mail redelivery (see MailRouter.recoverDroppedDeliveries), run at
 * most once per process at the first signed-in moment — the same moments the
 * scheduler starts, because a redelivery is a turn and needs a working
 * backend just like a scheduled run. Once only: the second signed-in moment
 * (a mid-session login) is not a restart, and the boot pass's own deliveries
 * may still be in flight.
 */
let mailRecoveryDone = false;
function recoverDroppedMail(): void {
  if (mailRecoveryDone || !mailRouter) return;
  mailRecoveryDone = true;
  // The one-time naming sweep over older conversations rides the same moment:
  // it needs a signed-in backend too. Held back a little so boot's own work
  // (redeliveries, catch-up runs, prewarm) gets the completion slot first.
  setTimeout(() => {
    runMailSubjectPass(mailSubjectDeps()).then(
      (n) => {
        if (n) log('mail', 'wrote subjects for older conversations', { conversations: n });
      },
      (err) => degrade('mail', 'left older conversations with their first-line subjects', err)
    );
  }, MAIL_SUBJECT_PASS_DELAY_MS).unref();
  mailRouter.recoverDroppedDeliveries().then(
    (n) => {
      if (n) log('mail', 'redelivered mail dropped by the last shutdown', { conversations: n });
    },
    (err) => degrade('mail', 'left restart-dropped mail undelivered', err)
  );
  // The sibling sweep for mail waiting on a paired computer: usually the
  // device's reconnect re-announces and flushes, but a device already online
  // at this moment has no announcement left to fire.
  mailRouter.flushDeviceQueuesAtBoot().then(
    (n) => {
      if (n) log('mail', 'delivered mail that was waiting for a computer', { conversations: n });
    },
    (err) => degrade('mail', 'left device-queued mail waiting', err)
  );
}

const WEB_SEARCH_RESTART_DEBOUNCE_MS = 2_000;
let webSearchRestartTimer: NodeJS.Timeout | null = null;

function scheduleWebSearchRestart(): void {
  if (webSearchRestartTimer) clearTimeout(webSearchRestartTimer);
  webSearchRestartTimer = setTimeout(() => {
    webSearchRestartTimer = null;
    // quiet: a restart that fails leaves exactly the state a restart skipped for
    // an in-flight turn leaves — the key is on disk and the next spawn reads it.
    // ensureStarted brings the process back on the next send either way.
    if (runtime && !runtime.isTurnRunning()) void runtime.restart().catch(() => undefined);
  }, WEB_SEARCH_RESTART_DEBOUNCE_MS);
}

/**
 * Every channel the server answers. The registry this fills IS the surface any
 * authenticated client may call (see ipc/guard.ts); the client-owned channels —
 * native pickers, reveal-in-file-manager, the Quick Chat windows — are absent by
 * construction, because they are not the server's to answer.
 */
function registerIpc(): void {
  registerServer('runtime:status', (): Promise<RuntimeStatus> => runtime!.status());
  registerServer('runtime:login', async () => {
    const status = await runtime!.login();
    // Signing in mid-session: start the scheduler now (idempotent) so tasks load and
    // catch-up runs without waiting for a restart.
    if (status.ok) {
      void scheduler?.start();
      recoverDroppedMail();
    }
    return status;
  });

  // Per-domain surfaces (auth/providers, skills/files/cfolders/tasks, MCP +
  // approvals, memory, chats/folders) live in ./ipc/*; they reach the late-bound
  // singletons through getters so registration can happen up front.
  const deps: IpcDeps = {
    e2e: E2E,
    runtime: () => runtime!,
    scheduler: () => scheduler,
    providerAuth: () => providerAuth,
    embedManager: () => embedManager,
    emit,
    onAuthenticated,
    scheduleMemoryRebuild: () => scheduleMemoryRebuild(),
    scheduleFolderIndexScan: (delayMs) => scheduleFolderIndexScan(delayMs),
    scheduleAutoFile: (delayMs) => scheduleAutoFile(delayMs),
    scheduleFolderLearn: (delayMs) => scheduleFolderLearn(delayMs)
  };
  registerAuthIpc(deps);
  registerWorkspaceIpc(deps);
  registerMcpIpc(deps);
  registerMemoryIpc(deps);
  registerChatsIpc(deps);
  registerPinsIpc(deps);
  registerVoiceIpc(deps);
  registerPersonasIpc({ runtime: () => runtime! });
  // Fired by the store on every registry write — editor saves and on-read
  // migrations alike — so every connected client's
  // persona list (the composer's To: field included) stays current.
  onPersonasChanged(() => emit('personas:changed', undefined));
  registerPeopleIpc({ runtime: () => runtime! });
  onPeopleChanged(() => emit('people:changed', undefined));
  // Fill the per-turn snapshot (recall/people-context.ts) before the first turn.
  void listPeople();
  setPeopleContactsSource(async () => (interStem ? (await interStem.status()).contacts : []));
  registerMailIpc({ router: () => mailRouter, runtime: () => runtime! });
  registerInterStemIpc({ service: () => interStem, router: () => mailRouter });
  registerShareIpc({ runtime: () => runtime!, interStem: () => interStem, onOpened: mailShareOpened });
  registerMemoryCheckIpc({ router: () => mailRouter, runtime: () => runtime!, emit });
  // The payload names the conversations the write touched, so a client re-reads
  // only those (shared/mail-delta.ts); none named = re-read the list.
  onMailChanged((conversationIds) => emit('mail:changed', conversationIds ? { conversationIds } : undefined));
  // What is learned from mail with other people, tagged with their address
  // (interstem/contact-memory.ts): a while after mail changed.
  const contactMemory = contactMemoryScheduler({
    llm: () => (runtime ? memoryCheckLlm(() => runtime!) : null),
    enabled: () => isRecallEnabled()
  });
  onMailChanged(() => contactMemory.schedule());
  onMailWorkChanged((event) => emit('mail:workChanged', event));
  onMailReceived(pushMailReceived);
  // The first reply in a conversation is its cue to trade a made-up subject
  // for a written one (server/mail/subject.ts); the rewrite is a store write,
  // so mail:changed carries it to every client's list.
  onMailReceived((item) => {
    if (runtime) void nameAfterFirstReply(mailSubjectDeps(), item);
  });
  registerDevicesIpc();
  registerLlmHostIpc();
  registerUpgradeIpc(createServerUpgrader({ emit: (status) => emit('serverUpgrade:changed', status) }));
  registerHarnessIpc({
    // A device announcing it runs coding agents is the wake-up the mail
    // device-queue waits for (clients re-announce on every reconnect).
    onAnnounce: (deviceId, enabled) => {
      if (!enabled) return;
      void mailRouter?.flushDeviceQueue(deviceId).then(
        (n) => {
          if (n) log('mail', 'delivered mail that was waiting for a computer', { deviceId, conversations: n });
        },
        (err) => degrade('mail', 'left device-queued mail waiting', err)
      );
    }
  });

  // The composer's draft while the user pauses typing: the turn's retrieval
  // runs now so Send finds it done (PiRuntime.prefetchTurn). Answers at once;
  // the work goes on in the background, and nothing about it is reported.
  registerServer('backend:prefetchTurn', async (_e, input: PrefetchTurnInput) => {
    if (!runtime?.prefetchTurn) return;
    if (typeof input?.text !== 'string' || input.text.length > 20_000) return;
    // quiet: a persona this client may not use gets no prefetch; Send reports the refusal.
    const persona = input.personaId ? await resolveClientPersona(input.personaId).catch(() => undefined) : null;
    if (persona === undefined) return;
    runtime.prefetchTurn({
      threadId: typeof input.threadId === 'string' ? input.threadId : undefined,
      text: input.text,
      private: input.private === true,
      recall: persona?.recall !== false
    });
  });
  registerServer('backend:startTurn', (e, input: StartTurnInput) =>
    startTurnOnce(input.turnId, () => startTurnTracked(e, input))
  );
  // A start in flight counts as busy for the chat queue (server/chat-queue.ts):
  // the prompt build can take seconds before the turn is live, and a message
  // sent in that gap must wait for this turn rather than race it.
  async function startTurnTracked(e: CallerContext, input: StartTurnInput): Promise<StartTurnResult> {
    const end = chatQueue.beginStart(input.threadId);
    try {
      return await startTurnNow(e, input);
    } finally {
      end();
    }
  }
  // Messages sent while a chat's reply runs: queued here, sent as one next
  // turn when it ends, or steered into it (server/chat-queue.ts).
  registerServer('chats:enqueue', async (e, input: StartTurnInput) => {
    const rawAttachment = await transportedRawPath(e, (input.attachments ?? []).map((att) => att.path));
    if (rawAttachment) {
      throw new Error(
        'Attachments over the transport carry upload handles or inline bytes, never server paths — POST the file to /upload first.'
      );
    }
    lastInteractiveAt = Date.now();
    return chatQueue.enqueue(e, input);
  });
  startQueuedTurn = startTurnTracked;
  registerServer('chats:queueList', (_e, threadId?: string | null) => chatQueue.list(threadId ?? undefined));
  registerServer('chats:queueUpdate', (_e, id: string, text: string) => chatQueue.update(id, text));
  registerServer('chats:queueRemove', (_e, id: string) => chatQueue.remove(id));
  registerServer('chats:queueTake', (_e, threadId: string) => chatQueue.take(threadId));
  registerServer('chats:queueSend', (_e, threadId: string) => chatQueue.send(threadId));
  registerServer('chats:queueSteer', (_e, id: string) => chatQueue.steer(id));
  async function startTurnNow(e: CallerContext, input: StartTurnInput): Promise<StartTurnResult> {
    // From a transported device, an attachment path can only name a file on
    // the SERVER — the remote clients upload first and pass staging handles
    // (desktop/proxy.ts), so a bare path from one is a request to read
    // server-local files into the model's context (SEC-002). Only a device
    // marked local (shares this server's disk) may keep passing paths.
    const rawAttachment = await transportedRawPath(e, (input.attachments ?? []).map((att) => att.path));
    if (rawAttachment) {
      throw new Error(
        'Attachments over the transport carry upload handles or inline bytes, never server paths — POST the file to /upload first.'
      );
    }
    // The user is actively chatting: yield any scheduler-owned turn (frees the
    // foreground gate) and hold scheduled runs off for a while.
    lastInteractiveAt = Date.now();
    scheduler?.preemptForUser();
    // The two per-surface settings are resolved HERE rather than by the caller:
    // the client says which surface it is and the server reads the user's
    // settings for it. Main gets the Main web-search toggle and the Main custom
    // instructions (the bridge extension activates/deactivates the search tools
    // for the turn to match); Quick Chat honors its own toggle and inherits the
    // Main instructions with its own extra appended.
    const settings = await readSettings();
    const ci = settings.customInstructions;
    const quickChat = input.surface === 'quickChat';
    // Chat-as-persona: the client sends only an id; the registry decides what
    // it means (role prompt, pins) and whether a client may use it at all —
    // resolveClientPersona refuses any persona whose `clients` flag is off.
    // The persona's pinned model/effort win over the client's selection, the
    // scheduler's precedence for its persona runs.
    const persona = input.personaId ? await resolveClientPersona(input.personaId) : null;
    // notes: false — an interactive chat renders no persona preamble, so the
    // memory index would be fetched for nothing.
    const personaFields = persona ? await personaTurnFields(persona, { notes: false }) : null;
    // A draft card's "Practice run": the client names a draft; only a ready
    // draft of this same chat becomes the turn's practice block.
    const practiceSkill = await practiceSkillFor(input.threadId, input.practiceDraftId);
    const started = await runtime!.startTurn({
      ...input,
      ...(personaFields?.model ? { model: personaFields.model } : {}),
      ...(personaFields?.effort ? { effort: personaFields.effort } : {}),
      webSearch: quickChat ? settings.webSearch.quickChat : settings.webSearch.main,
      instructions: quickChat
        ? [ci.main, ci.quickChat].map((s) => s.trim()).filter(Boolean).join('\n')
        : ci.main,
      // Server-internal: a client claiming a persona OBJECT would run its turn
      // under an arbitrary system prompt on a persona-reserved worker, and a
      // client claiming `mail` would get the mail bridge (send_mail into a
      // real conversation) plus unattended exec semantics on an interactive
      // turn. Only the mail router (which calls the runtime directly) sets
      // these — a client asks by id, resolved and gated above.
      persona: personaFields?.persona,
      mail: undefined,
      practiceSkill: practiceSkill ?? undefined,
      // Only Quick Chat asks about a window; anything else claiming one is dropped.
      windowContext: quickChat ? cleanWindowContext(input.windowContext) ?? undefined : undefined,
      originDeviceId: e?.deviceId
    });
    if (practiceSkill && input.practiceDraftId && started.turnId) {
      await practiceStarted(input.practiceDraftId, started.turnId).catch((error: unknown) =>
        degrade('skills.record', 'a practice run started without its marker on the draft', error)
      );
    }
    // Start the turn's clock the moment there is a turn. Waiting for its first
    // event (which is where the fold otherwise learns of it) means a turn that
    // hangs without ever streaming anything has no start time at all, and its
    // eventual failure is measured as "unknown" and pushes nothing — silence for
    // precisely the turns worth a notification. An input the backend answered
    // itself (a remembered fact) has no turn and no clock.
    //
    // Internal threads are skipped for the same reason the event handler below
    // ignores them: their events never reach the fold, so a mark made here would
    // have nothing to clear it.
    if (started.threadId && started.turnId && !runtime!.isInternalThread(started.threadId)) {
      noteTurnStart(started.threadId, started.turnId, input.scheduled ? { kind: 'background' } : { kind: 'interactive', deviceId: e?.deviceId });
    }
    return started;
  }
  registerServer('backend:interruptTurn', (e, turnId: string) => {
    lastInteractiveAt = Date.now();
    log('pi.interrupt', 'client requested interruption', { turnId, deviceId: e?.deviceId ?? 'local' });
    return runtime!.interruptTurn(turnId, 'client requested interruption');
  });
  // Mint an empty thread up front. Quick Chat is the only caller: it pre-creates
  // the thread before its first prompt so the turn's events route to the overlay
  // from the very first event. The main window never needs this — startTurn opens
  // a thread implicitly when it has no threadId.
  registerServer('backend:createThread', (_e, model?: string, format?: ChatFormat | null) => {
    // createThread enters the backend's foreground gate, exactly as startTurn
    // does, so it has to yield a scheduler-owned turn the same way — otherwise a
    // Quick Chat prompt typed during a scheduled run would sit behind it.
    lastInteractiveAt = Date.now();
    scheduler?.preemptForUser();
    return runtime!.createThread(model, format ?? undefined);
  });
  registerServer('backend:newConversation', () => runtime!.newConversation());
  registerServer('backend:listModels', () => runtime!.listModels());

  registerServer('runtime:restart', async () => {
    await runtime!.restart();
    return runtime!.status();
  });

  registerServer('chats:open', async (_e, threadId: string) => {
    // Nothing here about the Quick Chat hand-off. Opening a thread the overlay is
    // showing is an implicit hand-off, but that transition is entirely client
    // state, so the client runs it BEFORE forwarding the open — see the wrapped
    // channels in desktop/proxy.ts. A client that refuses the transition never
    // sends the call at all, which is how its throw still reaches the renderer.
    //
    // Read is a local file read and isn't gated, so the open returns immediately.
    // Pre-warm pi (switch_session) in the background — it's redundant for
    // correctness since startTurn calls ensureActive itself, but it makes the
    // first send faster. Crucially it no longer blocks the open behind the
    // foreground gate / any in-flight turn.
    //
    // quiet: startTurn calls ensureActive itself, so a pre-warm that failed costs
    // the first send its latency and nothing else — the read below is a local
    // file read and does not go near the backend.
    void runtime!.resumeThread(threadId).catch(() => {});
    const history = await runtime!.readThread(threadId);
    return { threadId, ...history };
  });

  // The same transcript, without the pre-warm — a pure read, which is what a
  // caller that is not a person opening a chat wants. The pre-warm above enters
  // the backend's foreground gate, so a client walking a list of threads through
  // chats:open would queue a session switch per thread behind whatever the user
  // is actually doing. Nothing about the reader is the server's business; this
  // is just "read a thread and change nothing".
  registerServer('chats:history', async (_e, threadId: string) => {
    const history = await runtime!.readThread(threadId);
    return { threadId, ...history };
  });

  // One image a chat shows (generate_image output or an attachment with an id),
  // as a data URL. Bytes never ride the event stream or the history payload;
  // clients fetch each picture on demand and cache it.
  registerServer('chats:image', async (_e, threadId: string, imageId: string) => {
    const hit = await runtime!.findThreadImage(threadId, imageId);
    return hit ? { dataUrl: `data:${hit.mimeType};base64,${hit.data}`, mime: hit.mimeType } : null;
  });

  // One sound a chat shows (share_audio), as a data URL, fetched on demand
  // like a picture. The bytes live in the audio store, not the session file.
  registerServer('chats:audio', async (_e, threadId: string, audioId: string) => {
    const hit = await readChatAudio(threadId, audioId);
    return hit ? { dataUrl: `data:${hit.mime};base64,${hit.data.toString('base64')}`, mime: hit.mime } : null;
  });


  // ---- settings ----
  registerServer('settings:get', () => readSettings());
  registerServer('settings:updateQuickChat', async (_e, patch: Partial<QuickChatSettings>) => {
    // Persisting is all this side does. The global accelerator, the overlay's
    // all-Spaces flag and the pill's cached preferences are not settings at all
    // once they leave the file — they are grabs on somebody's machine — so the
    // client applies them the moment this returns (a wrapped channel, see
    // desktop/proxy.ts).
    return updateQuickChat(patch);
  });
  registerServer('settings:updateWebSearch', async (_e, patch: Partial<WebSearchSettings>) => {
    const next = await updateWebSearch(patch);
    // The per-context on/off booleans are applied per turn (the runtime writes the
    // gate the bridge reads, based on the originating context) — nothing to do here.
    // A backend/key change is different: it lives in <piHome>/web-search.json, which
    // pi-web-access reads, so rewrite that file whenever those fields move.
    if (needsWebSearchConfigWrite(patch)) {
      await writeWebSearchConfig(next.webSearch).catch((err: unknown) =>
        log('websearch', 'failed to write web-search.json', { error: String(err) })
      );
      if (needsBackendRestart(patch)) scheduleWebSearchRestart();
    }
    return next;
  });
  // No "what's new" channels here: the popup is decided from the version
  // installed on a CLIENT and the RELEASE_NOTES.md shipped beside it, so
  // `releaseNotes:get`, `releaseNotes:markSeen` and `settings:updateReleaseNotes`
  // are answered by the desktop (src/desktop/local/index.ts). A server with two
  // Macs on two builds has no single correct answer to give.
  registerServer('settings:updateEscapeAction', async (_e, action: EscapeAction) => {
    // Just persist — the renderer reads escapeAction fresh from settings (mount +
    // window focus) and acts on it locally in the composer.
    return updateEscapeAction(action);
  });
  registerServer('settings:updateMemory', async (_e, patch: Partial<MemoryModelSettings>) => {
    // Just persist — the LlmClient closures read the model fresh from settings on
    // each memory turn, so the change applies to the next distill/tidy-up.
    return updateMemorySettings(patch);
  });
  registerServer('settings:updateSkills', async (_e, patch: Partial<SkillsSettings>) => {
    // Just persist — the curator's LlmClient reads the model fresh from settings on
    // each pass, so the change applies to the next curation run.
    return updateSkillsSettings(patch);
  });
  registerServer('settings:updateDefaults', async (_e, patch: Partial<DefaultsSettings>) => {
    // Just persist. Every background role reads defaults fresh on each call, and
    // the model you chat with is re-read by the next spawn — nothing to restart.
    return updateDefaults(patch);
  });
  registerServer('settings:updateChats', async (_e, patch: Partial<ChatsSettings>) => {
    // Just persist — the subject writer reads mode and model fresh on every new
    // thread, and the renderer reads previewLines back for itself.
    return updateChatsSettings(patch);
  });
  registerServer('settings:updateTasks', async (_e, patch: Partial<TasksSettings>) => {
    // Just persist — the scheduler's notify bridge reads the mode fresh on every
    // notify_user, so the change applies to the very next run.
    return updateTasksSettings(patch);
  });
  registerServer('settings:updateMail', async (_e, patch: Partial<MailSettings>) => {
    // Just persist — the mail router reads the cap fresh on every send_mail and
    // chain hop, so the change applies to the very next exchange.
    return updateMailSettings(patch);
  });
  registerServer('settings:updateExec', async (_e, patch: Partial<ExecSettings>) => {
    // Just persist — the ExecService reads the policy fresh from settings on each
    // run_command request, so the change applies to the next command.
    return updateExecSettings(patch);
  });
  registerServer('settings:updateHarness', async (_e, patch: Partial<HarnessSettings>) => {
    // Just persist — the HarnessService reads the registry overrides fresh on
    // each coding_agent request, so the change applies to the next call. No
    // enable switch lives here: coding is a persona-pin capability.
    return updateHarnessSettings(patch);
  });
  registerServer('settings:updateChatFeatures', async (_e, patch: Partial<ChatFeatureSettings>) => {
    // Just persist — each chat turn reads it when its turn-context gate is
    // written, so the change applies to the next message.
    return updateChatFeatureSettings(patch);
  });
  registerServer('harness:listModels', async (_e, input?: { agent?: string; host?: string }) => {
    // The persona editor's live probe: which models the agent offers on the
    // host the persona is pinned to. Never rejects; the editor renders the error.
    if (!harness) return { ok: false, error: 'Coding agents are not set up on this Stem.' };
    return harness.service.listModels(input ?? {});
  });
  registerServer('exec:resolveApproval', async (_e, id: string, decision: ExecDecision) => {
    // The boolean matters: false means the card had already expired (or was
    // answered on another surface) and the tool call went on without this
    // answer. Swallowing it here is what let a click land on nothing while the
    // card vanished exactly as if it had worked — the client says so instead.
    return execService?.resolveApproval(id, decision) ?? false;
  });
  registerServer('harness:resolveApproval', async (_e, id: string, optionId: string) => {
    // Same contract as exec's: false means the card was already gone (expired,
    // or answered on another surface), and the client says so.
    return harness?.service.resolveApproval(id, optionId) ?? false;
  });
  registerServer(
    'exec:hostShellInfo',
    async (): Promise<ExecHostShellInfo> => ({
      platform: process.platform as ExecHostShellInfo['platform'],
      gitBashPath: await detectGitBash()
    })
  );
  registerServer('settings:updateCustomInstructions', async (_e, patch: Partial<CustomInstructionsSettings>) => {
    // Just persist — backend:startTurn reads the instructions fresh per turn (for
    // both surfaces), so the change applies to the next turn with no restart.
    return updateCustomInstructions(patch);
  });
  registerServer('settings:updateRetrieval', async (_e, patch: PartialRetrievalSettings) => {
    // Persist — the embeddings/rerank clients read their config fresh from settings
    // on each turn, so the change applies to the next fact-ranking pass. The local
    // worker is the one stateful piece: kick it immediately on a mode/model change
    // so the download/load starts now rather than on the next turn.
    const before = (await readSettings()).retrieval;
    const next = await updateRetrievalSettings(patch);
    const after = next.retrieval;
    if (
      embedManager &&
      (before.embeddings.mode !== after.embeddings.mode ||
        before.embeddings.localModel !== after.embeddings.localModel)
    ) {
      if (after.embeddings.mode === 'local') embedManager.reconfigure(resolveEmbedSpec(after));
      else if (before.embeddings.mode === 'local') embedManager.reconfigure(null);
    }
    if (
      embedManager &&
      (before.reranker.mode !== after.reranker.mode || before.reranker.localModel !== after.reranker.localModel
        || usesGteMemory(before) !== usesGteMemory(after))
    ) {
      // GTE runs in its own worker (gte-memory.ts); choosing it unloads the catalog reranker.
      const spec = after.reranker.mode === 'local' && !usesGteMemory(after) ? resolveRerankSpec(after) : null;
      if (spec) embedManager.reconfigureRerank(spec);
      else if (before.reranker.mode === 'local' && !usesGteMemory(before)) embedManager.reconfigureRerank(null);
    }
    if (patch.reranker || patch.embeddings) emit('reranker:factStatus', await getFactRerankStatus());
    return next;
  });
  registerServer('settings:testRetrieval', async (_e, stage: RetrievalStage): Promise<RetrievalTestResult> => {
    // Live one-shot probe of the configured backend so the user can confirm it
    // actually responds (the fact-ranking path is otherwise silent).
    const retrieval = (await readSettings()).retrieval;
    const startedAt = Date.now();
    if (stage === 'embeddings') {
      const emb = retrieval.embeddings;
      if (emb.mode === 'off') return { ok: false, detail: 'Embeddings are off.' };
      // Local mode: Test doubles as the "start/retry the download" button — force
      // past the error-retry gate, then report where the worker is right now.
      if (!embedManager) return { ok: false, detail: 'Embedding worker not started yet.' };
      const spec = resolveEmbedSpec(retrieval);
      embedManager.ensure(spec, { force: true });
      const st = embedManager.status();
      if (st.state === 'error') return { ok: false, detail: st.error ?? 'model failed to load' };
      if (st.state !== 'ready' || st.model !== spec.id) {
        return {
          ok: true,
          detail: st.state === 'downloading' ? `downloading model — ${st.progressPct ?? 0}%` : 'loading model…'
        };
      }
      try {
        const [vec] = await embedManager.embed(['Stem retrieval test'], 'query');
        return { ok: true, detail: `${vec.length}-dim · ${Date.now() - startedAt} ms · local` };
      } catch (err) {
        // quiet: this handler IS the Test button — the failure is its answer,
        // rendered next to the field the user is editing.
        return { ok: false, detail: err instanceof Error ? err.message : 'embed failed' };
      }
    }
    const rr = retrieval.reranker;
    if (rr.mode === 'off') return { ok: false, detail: 'Reranker is off.' };
    if (rr.factModel === GTE_MEMORY_ID) {
      retryFactRerank();
      const gte = await getFactRerankStatus();
      if (!gte.installed && !gte.downloadable) return { ok: false, detail: 'Stem GTE Memory is unavailable on this Stem host.' };
      if (gte.status.state === 'error') return { ok: false, detail: gte.status.error ?? 'Stem GTE Memory failed to load.' };
      if (gte.status.state !== 'ready') return { ok: true, detail: 'Preparing Stem GTE Memory; wait for Ready before comparing.' };
      const client = await getFactRerankClient();
      if (client?.modelId !== GTE_MEMORY_ID) {
        return { ok: false, detail: 'Stem GTE Memory is not active. Check the selected model and try again.' };
      }
      try {
        const ranked = await client.rerank('pets', ['I have a dog', 'the sky is blue'], 2);
        return { ok: true, detail: `ranked ${ranked.length} · ${Date.now() - startedAt} ms · Stem GTE Memory` };
      } catch (error) {
        // quiet: return the probe failure to the settings UI that requested it.
        return { ok: false, detail: error instanceof Error ? error.message : 'GTE rerank failed' };
      }
    }
    // Local mode: Test doubles as the "start/retry the download" button, same
    // contract as the embeddings branch above.
    if (!embedManager) return { ok: false, detail: 'Embedding worker not started yet.' };
    const spec = resolveRerankSpec(retrieval);
    if (!spec) return { ok: false, detail: 'No reranker model is selected.' };
    embedManager.ensureRerank(spec, { force: true });
    const st = embedManager.rerankStatus();
    if (st.state === 'error') return { ok: false, detail: st.error ?? 'model failed to load' };
    if (st.state !== 'ready' || st.model !== spec.id) {
      return {
        ok: true,
        detail: st.state === 'downloading' ? `downloading model — ${st.progressPct ?? 0}%` : 'loading model…'
      };
    }
    try {
      const ranked = await embedManager.rerank('pets', ['I have a dog', 'the sky is blue'], 2);
      return { ok: true, detail: `ranked ${ranked.length} · ${Date.now() - startedAt} ms · local` };
    } catch (err) {
      // quiet: the Test button's answer, same as the embeddings branch.
      return { ok: false, detail: err instanceof Error ? err.message : 'rerank failed' };
    }
  });
}

/**
 * Bring the whole server up, in the order the pieces depend on each other, and
 * hand back the two levers a host needs. Resolves once everything is wired; the
 * expensive parts (the pi spawn, the chat-search backfill) are deliberately not
 * awaited here.
 */
export async function startServer(opts: ServerOptions): Promise<ServerHandle> {
  await ensureWorkspace();
  // Before the scheduler loads its tasks (see startup/retired-personas.ts).
  await repointRetiredPersonas().catch((err) => degrade('personas', 'left tasks and mail pointing at a retired persona', err));
  // Publish the read-only connected-folder roots so the backend extension enforces
  // them from the first turn (also rewritten on every Folders-tab mutation).
  await publishProtectedRootsNow().catch((err) => {
    // This file is the only thing the extension reads to know a folder is
    // read-only. Unpublished, the gate is whatever the last successful write
    // said — so a folder switched to read-only in a previous session comes up
    // writable to the assistant, and nothing on the Folders tab looks wrong.
    degrade('folders', 'started without publishing the read-only folder roots', err);
  });
  // pi is the only backend; it satisfies ChatBackend so everything below is
  // backend-agnostic. Alternate profiles (--fresh / --profile) skip seeding auth
  // from the user's global ~/.pi so they start unauthenticated in the onboarding wizard.
  runtime = createBackend({ seedGlobalAuth: !opts.alternateProfile });

  // In-app provider sign-in for the onboarding wizard. Writes the same isolated
  // auth.json the pi subprocess reads; progress is pushed to the client.
  providerAuth = new ProviderAuth(join(piHome(), 'auth.json'), (event) => emit('auth:event', event));
  // New ChatGPT models: checked shortly after start (off the boot path) and hourly.
  setTimeout(() => void discoverCodexModels(), CODEX_DISCOVERY_DELAY_MS).unref();
  setInterval(() => void discoverCodexModels(), CODEX_DISCOVERY_EVERY_MS).unref();

  // True while a turn runs on any surface — a desktop window, a phone — or the
  // user interacted within `idleMs`. Drives the scheduler's defer/preempt signal
  // and lets the recall background passes yield to interactive work. A phone
  // counts even though nobody is at the Mac: a live conversation is a live
  // conversation.
  const busyWithin = (idleMs: number): boolean =>
    liveTurnCount() > 0 || Date.now() - lastInteractiveAt < idleMs;

  // The mail router: turns MailItems into persona turns and settled turns back
  // into reply mail. Created with the runtime; the IPC layer reaches it through
  // the late-bound getter registerIpc wires.
  interStem = new InterStemService({
    onChange: () => emit('interstem:changed', undefined),
    // A person wrote: the desktop shows a notification, the phone gets a push
    // naming them (the push path decides whether a label may travel).
    onMail: ({ conversationId, from, name, subject }) => {
      emit('interstem:mail', { conversationId, from, ...(name ? { name } : {}), ...(subject ? { subject } : {}) });
      pushPersonMail(conversationId, name ? `${name} <${from}>` : from);
    },
    onJoined: ({ conversationId, address }) => {
      emit('interstem:mail', { conversationId, from: address, joined: true });
    },
    // A verified contact with auto-draft on: release their mail and draft at once.
    onAutoDraft: (conversationId, itemId, personaId) => {
      void (async () => {
        const chosen = personaId && (await getPersona(personaId)) ? personaId : 'normal';
        await mailRouter?.draftExternal(conversationId, chosen, '', { auto: { itemId } });
      })().catch((e) => degrade('interstem', 'could not start an automatic draft', e));
    }
  });
  mailRouter = new MailRouter({
    runtime,
    onChange: (conversationId) => emit('mail:changed', conversationId ? { conversationIds: [conversationId] } : undefined),
    // The user's mail in a conversation with another Stem goes out through the
    // relay; progress lands on the item (external.status).
    externalSend: (conversationId, itemId) => {
      void interStem?.send(conversationId, itemId).catch((e) => degrade('interstem', 'could not queue a send', e));
    },
    // What the coding agent itself said during a code persona's turn, taken
    // when the persona's reply mail lands so the Inbox can show both. Late
    // bound: the harness service is built after the router.
    agentReplies: (threadId) => harness?.service.takeAgentReplies(threadId) ?? [],
    generatedImages: (threadId) => runtime!.takeGeneratedImages(threadId),
    // A parked command the user allowed runs once without the safety check.
    // Late bound like agentReplies: exec and harness are built after the router.
    grantOnce: (kind, threadId, grant) =>
      kind === 'exec' ? execService?.grantOnce(threadId, grant) : harness?.service.grantOnce(threadId, grant),
    // The memory check's thread: replies are read against its open questions.
    ownedReply: (_owner, conversationId, body) => answerMemoryCheck(memoryCheckLlm(() => runtime!), conversationId, body),
    resumeScheduledRun: async (taskId, threadId, body) => {
      if (!scheduler) throw new Error('The scheduler is not running.');
      await scheduler.resumeParkedRun(taskId, threadId, body);
    },
    // The offline hold's oracle: is the persona pin's computer able to run
    // coding agents right now? Null when the reference names no usable target
    // at all — then the delivery runs and coding_agent reports the problem.
    codingDevice: async (deviceRef) => {
      const target = await resolveHarnessTarget(deviceRef);
      if (!target.ok) return null;
      const entry = await harnessDeviceRouter().hostFor(target.deviceId);
      const online = entry?.enabled === true && harnessDeviceRouter().isAvailable(target.deviceId);
      return { deviceId: target.deviceId, label: target.label, online };
    }
  });
  // Connect every verified address's relay stream. No addresses, no network.
  void interStem.start().catch((e) => degrade('interstem', 'could not start inter-Stem mail', e));
  // The send_mail/spawn_agent tools inside a persona's delivery turn route
  // here; the runtime supplies the conversation + sender off the live turn.
  runtime.setMailBridge({
    send: (req, ctx) => mailRouter!.bridgeSend(req, ctx),
    spawnAgent: (req, ctx) => mailRouter!.bridgeSpawn(req, ctx),
    rememberNote: (req, ctx) => mailRouter!.bridgeRememberNote(req, ctx),
    readNotes: (ids, ctx) => mailRouter!.bridgeReadNotes(ids, ctx)
  });

  scheduler = initTaskScheduler({
    runtime,
    emit,
    isUserActive: () => busyWithin(USER_ACTIVE_WINDOW_MS),
    // notify_user in a scheduled run lands as mail, grouped per task.
    deliverTaskMail: (input) => mailRouter!.deliverTaskMail(input),
    // …and the run's final reply lands on that mail once the run settles.
    attachTaskResult: (input) => mailRouter!.attachTaskResult(input),
    // A deleted task's mail stays; the run threads its mail items kept alive go.
    taskRunThreadIds,
    // What the task already mailed rides into each run's preamble.
    taskMailHistory,
    // A task scheduled from mail reports back into that conversation.
    mailConversationFor,
    // Raising a window and bouncing a dock are things only a machine with a
    // screen can do, so they leave as pushes rather than calls. There is no
    // allowlist deciding who hears them — every SSE client gets every channel
    // (see transport/server.ts) — so these reach a paired phone too and are
    // ignored there, because nothing on the phone subscribes to them. Waking a
    // phone for a task is a separate, deliberate act: an APNs push, sent by
    // push/index.ts under its own suppression rules.
    revealMainWindow: () => emit('client:revealMainWindow', null),
    requestAttention: () => emit('client:requestAttention', null)
  });

  // Command execution (the run_command tool): the ExecService owns the tiered
  // policy + spawn; approval cards go straight out to the client (both of its
  // surfaces mount the card) and to any connected phone — same pattern as the
  // MCP-admin/instructions approvals.
  execService = initExecService({
    runtime,
    emitApprovalRequest: (request) => {
      emit('exec:approvalRequest', request);
      // The agent is blocked on this one until somebody answers it.
      pushApproval('exec', request);
    },
    emitApprovalResolved: (id) => {
      emit('exec:approvalResolved', { id });
    },
    // A card that was queued behind another one is now the visible one, and only
    // now starts its clock — no push beside it, because nothing new is being
    // asked: whoever is looking at the queue already has this card.
    emitApprovalArmed: (armed) => {
      emit('exec:approvalArmed', armed);
    }
  });
  // Answer a client's first question on connecting: what is waiting on you?
  setPendingApprovalsSource(() => execService?.pendingApprovals() ?? []);
  setPendingHarnessApprovalsSource(() => harness?.service.pendingApprovals() ?? []);

  // Computer control (the `computer` tool): one screen action at a time to the
  // Mac a persona is pinned to; no cards — the Mac's own switch and the
  // person's own input are the guards.
  initComputerControl({ runtime });
  // Browser control (the `browser` tool): the same rails, out to the Stem
  // extension in the browser of the Mac the turn is pinned to.
  initBrowserControl({ runtime });

  // Coding agents (the coding_agent tool): the HarnessService owns the host
  // resolution, session continuity and the blocking harness turn; its approval cards
  // ride the same rails as exec's.
  harness = initHarness({
    runtime,
    emitApprovalRequest: (request) => {
      emit('harness:approvalRequest', request);
      // The coding agent is blocked on this one until somebody answers it.
      pushApproval('harness', request);
    },
    emitApprovalResolved: (id) => {
      emit('harness:approvalResolved', { id });
    },
    emitApprovalArmed: (armed) => {
      emit('harness:approvalArmed', armed);
    },
    // The live row: throttled detail updates for the running coding_agent tool
    // call. Missing a frame is harmless — the final state rides the tool result.
    onProgress: (update) => {
      emit('harness:progress', update);
    },
    onActivity: (a) => recordInnerWork(a.threadId, {
      id: `harness:${a.runId}:${a.id}`, kind: a.kind === 'tool' ? 'tool' : 'progress',
      label: a.title, at: Date.parse(a.startedAt), ...(a.status !== 'running' ? { endedAt: Date.parse(a.updatedAt) } : {}),
      status: a.status === 'running' ? 'running' : a.status === 'completed' ? 'ok' : 'error',
      input: a.input, output: a.output, parentId: a.itemId
    })
  });

  // Scratch housekeeping: each chat's run_command folder is removed when the chat
  // is deleted, and idle ones age out on the TTL (Settings → Features →
  // Commands). Swept once now and then daily — the desktop app is quit most
  // nights, but a headless server can run for a quarter, and that is exactly the
  // machine where disk creeping up goes unnoticed.
  startScratchSweeper({
    listChats: () => runtime!.listThreads(),
    ttlDays: async () => (await readSettings()).exec.scratchTtlDays
  });

  // Skills (the manage_skill tool): the write, the contract validator, and the
  // Off/Ask/Auto policy all live here. The approval card rides the backend event
  // stream (unlike exec's, which is server-owned end to end), so there is nothing
  // to emit here — see the skills/approval* cases in the event router.
  setRecordingDraftPush((draft) => emit('skills:recordDraft', draft));
  setPracticeStopper((threadId, reason) => runtime!.interruptThread(threadId, reason));
  initSkills({
    runtime,
    busyWithin,
    onChanged: () => {
      void runtime?.requestSkillReload();
      emit('skills:changed', undefined);
    },
    // Late-bound: the recall tasks (which own the curator) are wired a few lines
    // below this call. A create before that assignment simply doesn't schedule,
    // which cannot happen outside boot and is covered by the startup pass anyway.
    onCreated: () => scheduleCurateAfterCreate?.()
  });

  // Background-activity feed for the toolbar indicator. Wired before the passes
  // below start reporting.
  setActivityEmitter((snapshot) => emit('activity:changed', snapshot));

  // Stem Recall relevance ranking + background workers: embed/scan utility
  // processes, retrieval clients (settings-mode routed), and the MCP embed
  // endpoint. See startup/retrieval.ts.
  const retrieval = initRetrieval({
    e2e: E2E,
    emit
  });
  embedManager = retrieval.embedManager;
  scanManager = retrieval.scanManager;

  // Skill usage tracking: anchor trackingSince and prune entries for deleted
  // skills. Unconditional — usage feeds the Manage panel regardless of the
  // recall toggle that gates the distill/curate passes below.
  ensureUsageTracking();

  // Stem Recall's background passes (distillation, summaries, consolidation,
  // skills, confirmed rebuild, dormant backfill) — see startup/recall-tasks.ts.
  // They yield to interactive work via busyWithin.
  const recallTasks = initRecallTasks({
    runtime: () => runtime!,
    busyWithin,
    emit
  });
  scheduleMemoryRebuild = recallTasks.scheduleMemoryRebuild;
  scheduleCurateAfterCreate = recallTasks.scheduleCurateAfterCreate;
  const { scheduleDistill, scheduleEpisodicEmbed } = recallTasks;

  // Indexed connected folders: startup kick + periodic incremental rescan
  // (mirror folders change from outside the app). See startup/folder-index-tasks.ts.
  const folderIndexTasks = initFolderIndexTasks({ runtime: () => runtime!, busyWithin });
  scheduleFolderIndexScan = folderIndexTasks.scheduleFolderIndexScan;
  scheduleFolderLearn = folderIndexTasks.scheduleFolderLearn;

  // Filing idle chats into the folders switched on for it. Off under
  // STEM_E2E unless a spec asks for it with STEM_AUTOFILE=1: a sweep moving
  // chats between folders behind a spec's back would make folder specs flaky.
  // See startup/autofile-tasks.ts.
  if (!E2E || process.env.STEM_AUTOFILE === '1') {
    scheduleAutoFile = initAutoFileTasks({
      runtime: () => runtime!,
      busyWithin,
      listChats: async () => (await chatListOf({ runtime: () => runtime!, scheduler: () => scheduler })).chats,
      // The same "ask for the list again" push a background rename sends.
      onFiled: () => emit('chats:changed', undefined)
    });
  }

  // A background subject write finished and renamed a thread. Its own channel
  // rather than a backend event: nothing about it belongs to a turn, and the
  // only sensible response is "ask for the list again".
  runtime.on('chats:changed', (threadId: string) => {
    // The rename went round the backend, not through chats:rename, so the search
    // index needs the same nudge that handler gives it.
    void reindexChatThread(runtime!, threadId);
    emit('chats:changed', undefined);
  });

  // The one tap on the backend's event stream. Registered once (not per client)
  // so nothing can double-subscribe. Two audiences hang off it: the client that
  // started us (through its bridge) and any connected phone; everything below
  // that is Recall and chat-search bookkeeping.
  runtime.on('event', (event) => {
    // Stem-internal MCP self-management signals: deliver on their own channels
    // (never as a backend thread event, and never captured into recall).
    if (event.method === 'mcp/admin/approvalRequest') {
      emit('mcp:adminApproval', event.params);
      pushApproval('mcp', event.params);
      return;
    }
    if (event.method === 'mcp/admin/approvalResolved') {
      emit('mcp:adminApprovalResolved', event.params);
      return;
    }
    if (event.method === 'instructions/approvalRequest') {
      emit('instructions:approvalRequest', event.params);
      pushApproval('instructions', event.params);
      return;
    }
    if (event.method === 'skills/approvalRequest') {
      emit('skills:approvalRequest', event.params);
      pushApproval('skill', event.params);
      return;
    }
    if (event.method === 'skills/approvalResolved') {
      emit('skills:approvalResolved', event.params);
      return;
    }
    if (event.method === 'instructions/approvalResolved') {
      emit('instructions:approvalResolved', event.params);
      return;
    }
    if (event.method === 'mcp/changed') {
      emit('mcp:changed', undefined);
      return;
    }
    if (event.method === 'skills/changed') {
      emit('skills:changed', undefined);
      return;
    }
    if (event.method === 'mcp/status') {
      emit('mcp:status', event.params);
      return;
    }
    // An attributed process exit whose worker sat idle (threadId null) killed no
    // turn: fold nothing — folding it thread-less would clear every live mark —
    // but still forward it, since clients scope their reaction by the same field.
    if (event.method === 'process/exit') {
      const p = event.params as { threadId?: string | null } | undefined;
      if (p && 'threadId' in p && p.threadId == null) {
        emit('backend:event', event);
        return;
      }
    }
    const threadId = (event.params as { threadId?: string } | undefined)?.threadId ?? undefined;
    // Hidden internal threads (distillation) are neither shown nor captured.
    if (threadId && runtime!.isInternalThread(threadId)) return;
    // Folding and measuring in one call: the fold is what forgets the turn, so
    // the age has to be read first — see foldTurnEvent, where that ordering lives
    // with its test.
    const { ranForMs } = foldTurnEvent(
      event.method,
      threadId,
      eventTurnId(event.params),
      (event.params as { origin?: import('../shared/types').TurnOrigin } | undefined)?.origin
    );
    // Out to every client, which filters by threadId itself exactly as the main
    // window always did — the server does not track which thread anyone has open.
    //
    // There used to be an exception here: a thread the Quick Chat overlay had
    // claimed was narrowed to the `desktop` role, so a phone would not build a
    // phantom user-less slice of a conversation being held at the desk. With the
    // phone role gone the narrowing selected every connected client anyway, and
    // the claim it read (`client:claimThread`) had no other reader — so both went.
    emit('backend:event', event);
    // The chat queue follows the same stream: a steered message the model has
    // read leaves the queue, and a chat whose turn ended sends what waited.
    if (threadId && event.method === 'turn/steered') {
      const steerId = (event.params as { steerId?: unknown } | undefined)?.steerId;
      if (typeof steerId === 'string') chatQueue.steerRead(threadId, steerId);
    } else if (threadId && isSettledMethod(event.method)) {
      chatQueue.settled(threadId, eventTurnId(event.params), event.method);
    } else if (threadId && event.method === 'process/exit') {
      // The worker died under the turn: no terminal event follows.
      chatQueue.settled(threadId, eventTurnId(event.params), 'turn/failed');
    }
    // A long turn ending is the second thing worth a phone buzzing for: whoever
    // started it has had half a minute to walk away, and the answer is now
    // sitting there. Short turns push nothing — see MIN_TURN_PUSH_MS, which is
    // where that rule lives. The title is a thunk so the lookup only happens if
    // the push is actually going out.
    //
    // A scheduled run is excluded, and not as an optimization: nobody is waiting
    // on it, it fires on a cron, and most of its runs find nothing. Whether one
    // was worth interrupting anybody is a question its own notify_user answers
    // (see startup/scheduler.ts) — treating "it finished" as news would put a
    // notification on the phone every time a watch task ticked.
    // Mail deliveries excluded for the scheduled-run reason: nobody is waiting
    // at the desk for the hidden thread's turn — the reply MAIL is the news,
    // and it announces itself on mail:changed.
    if (threadId && ranForMs !== null && !scheduler?.runningTask(threadId) && !mailRouter?.ownsThread(threadId)) {
      pushTurnFinished({
        threadId,
        failed: event.method === 'turn/failed',
        ranForMs,
        label: async () => (await runtime!.listThreads()).find((c) => c.threadId === threadId)?.title ?? null
      });
    }
    if (isRecallEnabled()) {
      // Skip capture when the turn read inside a memorize:false connected folder, so
      // its (potentially confidential) reply never enters Recall. scheduleDistill still
      // runs — it only processes already-captured messages.
      if (!(threadId && runtime!.isCaptureSuppressed(threadId))) {
        // The user message is held back until the turn's suppression verdict is
        // knowable; flushing it here keeps its row id below its reply's.
        if (threadId) runtime!.flushPendingUserCapture(threadId);
        // Assistant replies from a web-using turn are captured flagged `web`, so
        // distillation never treats restated page content as trusted provenance.
        captureFromEvent(event, { web: !!threadId && runtime!.isWebTainted(threadId) });
      }
      if (event.method === 'turn/completed') {
        scheduleDistill();
        scheduleEpisodicEmbed();
      }
    }
    // Chat search indexes the user's own chats in full — independent of the memory
    // toggle and of recall's memorize:false/taint gating (you must be able to find a
    // chat even if it was marked don't-remember). Re-index this thread once its turn
    // lands so the new messages are searchable without a relaunch.
    if (threadId && event.method === 'turn/completed') {
      void reindexChatThread(runtime!, threadId);
    }
    // A practice run of a recorded draft: each settled turn lets its card offer the update.
    if (threadId && isSettledMethod(event.method)) {
      void practiceTurnSettled(threadId).catch((error: unknown) => degrade('skills.record', 'a practice turn settled without reaching its draft card', error));
    }
  });

  // Backfill the chat-search index in the background a little after startup (never
  // blocking it). The per-thread watermark makes this a near no-op on every relaunch —
  // only chats changed since they were last indexed (or edited externally) get reread.
  setTimeout(() => void backfillChatIndex(runtime!), 8_000);

  registerIpc();
  // Last: the transport dispatches into the handlers registerIpc just installed
  // and answers GET /channels out of the same registry, so anything registered
  // after this point would be invisible to every client.
  const endpoint = await startTransport({ devUrl: opts.devUrl });

  return {
    endpoint,
    async prewarm() {
      // Skipped when not signed in (status() is cheap and never spawns). Under
      // STEM_E2E the fake backend reports authenticated (unless the onboarding
      // sub-seam), so this same path starts the scheduler for seeded tasks;
      // prewarm/restart are no-ops on the fake.
      await runtime!
        .status()
        .then(async (s) => {
          if (!s.ok) return;
          // Already authenticated (e.g. auth seeded from an existing ~/.pi): count
          // onboarding as done, so a LATER auth loss shows the compact re-sign-in
          // screen instead of the first-run welcome.
          const settings = await readSettings();
          if (!settings.onboarding.completed) await markOnboardingCompleted();
          // Start the scheduler only once signed in — runs are turns, which need a
          // working backend. This also runs any tasks missed while Stem was closed
          // (catch-up), exactly once each.
          void scheduler?.start();
          recoverDroppedMail();
          return runtime!.prewarm();
        })
        .catch((err) => {
          // The scheduler is started here and, apart from sign-in, only here — so a
          // status() or settings read that threw takes every scheduled task with it,
          // including the catch-up for the ones missed while Stem was closed, and the
          // Tasks tab goes on listing them with their next run times.
          degrade('startup', 'came up without prewarming the backend or starting the scheduler', err);
        });
    },

    shutdown() {
      interStem?.stop();
      if (webSearchRestartTimer) clearTimeout(webSearchRestartTimer);
      scheduler?.stop();
      stopScratchSweeper();
      embedManager?.dispose();
      scanManager?.dispose();
      retrieval.disposeGteMemory();
      closeFolderIndexes();
      // Before the transport goes: every held MCP call is waiting on a control
      // frame's answer coming back over a socket that is about to be destroyed,
      // and failing them with a sentence beats each one waiting out two minutes
      // for a reply that can no longer arrive.
      closeDeviceMcpRouter();
      closeLlmRelay();
      // And every held device command, for the same reason.
      closeExecDeviceRouter();
      // And every held device coding-agent turn.
      closeHarnessDeviceRouter();
      // And every held screen action.
      closeComputerDeviceRouter();
      // And every held browser action.
      closeBrowserDeviceRouter();
      // Cancel live coding-agent turns gracefully and close the acpx adapters;
      // their sessions persist on disk for the next boot.
      void harness?.close();
      // Destroys any open SSE stream before closing the listener — without that,
      // close() waits for a connection that by design never ends.
      void closeTransport();
      // The APNs connection is unref'd and would not hold the process open, but
      // a half-open HTTP/2 session outliving the server it belonged to is the
      // kind of thing that only shows up as a mystery in a long-lived host.
      closeApns();
      return runtime!.shutdown();
    }
  };
}
