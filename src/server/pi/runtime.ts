import { parseWorkHistory, type HistoricalWorkRun } from '../mail/work-history';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, open, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  watch,
  type FSWatcher
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ActivityItem,
  BackendEventEnvelope,
  ChatFormat,
  ChatMessage,
  CompactChatResult,
  ChatSummary,
  GeneratedImageRef,
  ChatAudioRef,
  InstructionsProposal,
  McpAdminProposal,
  McpLoginResult,
  McpServerInput,
  McpServerPatch,
  MessageAttachment,
  MessageMeta,
  ModelServiceTier,
  ModelSummary,
  RuntimeStatus,
  ScheduledRunReport,
  SkillProposal,
  StartTurnInput,
  StartTurnResult
} from '../../shared/types';
import { looksLikeMcpSecret } from '../../shared/types';
import {
  API_KEY_PROVIDER_IDS,
  AUTH_PROVIDER_IDS,
  LOCAL_PROVIDER_IDS,
  providerName
} from '../../shared/providers';
import { stripCiteMarkers } from '../../shared/citations';
import { TURN_INTERRUPTED_MESSAGE, turnFailureMessage } from '../../shared/chatState';
import { log } from '../log';
import { degrade } from '../degrade';
import { isContextOverflowError } from '../backend/overflow';
import {
  INBOX_MDX_NOTE,
  browserControlInstructions,
  codingDelegationInstructions,
  computerControlInstructions,
  stemAssistantInstructions
} from '../workspace/bootstrap';
import { backgroundRunOf, memoryRunOf, readSettings } from '../workspace/settings';
import { resolveBrowserGrant, resolveCodingGrant, resolveComputerGrant } from '../harness/chat-grants';
import { browserChoicesText, codingChoicesText, computerChoicesText } from '../harness/chat-hosts';
import { resolveLoginPath } from '../exec/executor';
import { resolveHostShell } from '../exec/git-bash';
import { ensureThreadScratch } from '../exec/scratch';
import { capActions, capUserWords, parseJudgeSession, savedFilesAction, type JudgeAction, type JudgeContext } from '../exec/judge-context';
import { mailedImageThread, readMail } from '../workspace/mail';
import { formatPastChat, pastChatLink } from './past-chat';
import { clampPinnedCwd } from '../harness/pin';
import { hostShellAgentHint } from '../exec/host-shell';
import { plainLine, previewText } from '../../shared/plain-text';
import { autoTitle, nameThread, nameThreadIfDue as nameIfDue, type SubjectDeps } from '../chats/subject';
import { noteRename } from '../workspace/inbox';
import { getChatFormat, isChatPrivate, markTurnTainted, setChatFormat, setChatPrivate, setNaming, taintedTurns } from '../workspace/chats';
import { captureMemoryFromUserInput, isRecallEnabled } from '../workspace/memory';
import { patchPerson } from '../workspace/people';
import { buildRecallContext, RECALL_RULES, type RecallTimings } from '../recall/inject';
import type { RerankOptions } from '../recall/rerank';
import type { SkillSelection } from '../skills/inject';
import { memoryTopicsContext } from '../recall/fact-groups';
import { newWorkerTimings, withWorkerTimings, type WorkerTimings } from '../recall/worker-timings';
import { userProfileContext } from '../recall/profile';
import { buildPinsContext } from '../pins/context';
import { getFactRerankClient } from '../recall/retrieval';
import { previousFactUserMessages } from '../recall/fact-query';
import { reconcileExplicitFact } from '../recall/reconcile';
import { buildFilesContext } from '../files/inject';
import { buildConnectedFoldersContext } from '../connected-folders/inject';
import { getPrivateFolderLabels, getPrivateRoots, listConnectedFolders } from '../workspace/connected-folders';
import { resolveAttachments, saveAttachmentsTo, type PiImageContent } from './attachments';
import { BuildStageClock, early } from './build-stages';
import { createResultMemo, memoKey } from '../recall/result-memo';
import { readPdfText } from './pdf-read';
import { captureUserImages, captureUserMessage, MAX_DESCRIBED_IMAGES } from '../recall/capture';
import type { LlmClient } from '../recall/llm';
import type {
  ApprovalId,
  BrowserBridge,
  BrowserRequest,
  ChatBackend,
  ComputerBridge,
  ComputerRequest,
  DraftPrefetch,
  ExecBridge,
  HarnessBridge,
  MailBridge,
  ParkRequest,
  TaskBridge
} from '../backend/types';
import type { SkillBridge } from '../skills/bridge';
import {
  buildMcpCatalogContext,
  ensureMcpConfig,
  mcpServerAuthIdentity,
  migrateLegacyOAuthTokens,
  piExtensionPath,
  piMcpOAuthPath,
  piMcpStatusPath,
  readMcpConfig,
  saveOAuthTokenIfServerMatches,
  writeNativeSearchGate,
  writeServiceTierGate,
  writeSystemPromptFile,
  writeToolSkillsGate,
  writeTurnContextGate
} from './mcp-config';
import { authorizeMcp } from './oauth';
import { runDeviceMcpBridgeOp } from '../mcp-device/pi-bridge';
import { execDeviceRouter } from '../exec-device/router';
import { saveFiles, type SaveItem } from '../files/save-file';
import { deleteChatAudio, shareAudio } from '../files/chat-audio';
import { resolveImageRefs } from '../files/image-refs';
import { providerIsSpawnable, syncModelsConfig } from './models-config';
import {
  buildWebSearchContext,
  piWebAccessPath,
  TESTED_WEB_ACCESS_VERSION,
  webAccessVersion,
  writeWebSearchConfig
} from './web-search';
import { mcpInstallRoot, piMcpConfigPath, skillsRoot, workspaceRoot as stemWorkspaceRoot } from '../workspace/paths';
import { readUsage, recordGrades, recordInjections, recordUses } from '../skills/usage';
import { completionSkillPicker, SKILL_PICK_DEADLINE_MS, type SkillPicker } from '../skills/pick';
import { formatSkillsBlock, selectSkills, SKILL_RULES, toolSkillsForTurn, toolSkillsHandedOver, type SkillUsageStat } from '../skills/inject';
import { listedSkillLines, loadedSkillNames } from '../skills/thread-history';
import { AmbientBlocks, liveUserTexts } from './context-dedupe';
import { formatPracticeBlock } from '../skills/record';
import { formatWindowBlock, isBrowserWindow } from './window-context';
import { mcpServersForAppName, shortLivedRoots, windowSuggestionFor } from './mcp';
import { readDevices } from '../transport/auth';
import { listSkillRecords, readSkillRecord } from '../skills/store';
import { gradeSkillUse, reportedSkillIssues } from '../skills/grade';
import { parseThreadEvidence, type LearnTurn } from '../skills/thread-evidence';
import { resolvePi, type PiInvocation } from './locate';
import { repairMissingSessionCwd } from './session-cwd';
import { PI_READY_TIMEOUT_MS, PiProcess, stderrReason, type PiEvent } from './rpc';
import {
  completeInternalCwd,
  ensureCompleteModel,
  ensureCompleteThinking,
  insertCompleteWaiter,
  promptComplete,
  resetCompleteConversation,
  spawnReadyCompleteChild
} from './complete-worker';
import {
  chatAudioRef,
  generatedImageRef,
  newTurnContext,
  normalizePiEvent,
  phaseOfEvents,
  snapshotTurnTrace,
  toolCallActivity,
  toTurnUsage,
  type NormalizedEvent,
  type PiUsage,
  type PiMessage,
  type SettledTurnTrace,
  textOf,
  type TurnContext,
  type TurnTimingBreakdown
} from './normalize';
import { trackGeneration } from './generation-speed';

import { PiWorker } from './worker';
import { findImageInEntries, newImageId, parseImagesMarker, stemImageOf } from './image-gen.mjs';
import { cameFromInput, jsonNeedle } from '../chats/remote-image';
import { lookupsLine, mailPreamble, personaNotesBlock, priorReportsBlock, type Lookups } from '../mail/preamble';
import { systemVersion } from '../sys-version';
import { secretKeyHex } from './secrets';
import {
  ADMIN_APPROVAL_TITLE,
  DEVICE_MCP_BRIDGE_TITLE,
  ENV_GATE_DIR,
  ENV_MCP_CONFIG,
  ENV_MCP_OAUTH,
  ENV_SECRET_KEY,
  ENV_SKILLS_DIR,
  ENV_MCP_INSTALL_ROOT,
  ENV_MCP_SHORT_LIVED_ROOTS,
  EXEC_BRIDGE_TITLE,
  FILE_BRIDGE_TITLE,
  SAVE_BRIDGE_TITLE,
  AUDIO_BRIDGE_TITLE,
  IMAGE_REF_BRIDGE_TITLE,
  BROWSER_BRIDGE_TITLE,
  CHAT_BRIDGE_TITLE,
  PEOPLE_BRIDGE_TITLE,
  COMPUTER_BRIDGE_TITLE,
  HARNESS_BRIDGE_TITLE,
  INSTRUCTIONS_APPROVAL_TITLE,
  MAIL_BRIDGE_TITLE,
  SKILL_BRIDGE_TITLE,
  SKILLS_REV_FILE,
  TASK_BRIDGE_TITLE,
  TOOL_SKILLS_GATE_FILE,
  toolArgsOf
} from './protocol';
import { recallStore, type Fact, type FactTier, type InjectedDocRef } from '../recall/store';
const { getTurnActivitiesByThread, getTurnTimingsByThread, getTurnSystemsByThread, upsertTurnActivity, upsertTurnTiming, upsertTurnSystem, setActiveFacts, recordTurnInjectedFacts, recordTurnInjectedDocs } = recallStore;

// Default provider/model. openai-codex is the user's working ChatGPT subscription
// (verified streaming in the Phase-0 spike); Anthropic/Claude Max is selectable
// but currently gated behind claude.ai "extra usage". gpt-6.2-sol matches pi's
// own openai-codex default (since pi 1.6.0; same price, context window and
// thinking levels as gpt-6.1-sol); gpt-5.3-codex-spark, the spike's model, is
// refused for ChatGPT sign-ins since Sep 2026.
const DEFAULT_PROVIDER = 'openai-codex';
const DEFAULT_MODEL = 'gpt-6.2-sol';
/** In pi-home: present once Stem has moved the profile's transport off its old "sse" seed. */
const STEM_PI_DEFAULTS_MARKER = 'stem-transport-auto.json';

// No provider capability set for web search any more: it is served by the vendored
// pi-web-access extension (see ./web-search), so every model has it.
// Friendly provider names for the UI live in shared/providers.ts (also used by
// the renderer's settings/onboarding surfaces).

// Sentinel titles / tee key / gate-file names shared with the bridge extension
// live in ./protocol (with a drift-guard test against the extension source).

// pi has no per-turn context channel, so recall/files/format context is prepended
// into the user's prompt message — which pi then PERSISTS in the session JSONL. To
// keep that injected scaffolding out of the replayed user bubble (it was showing up
// as "a lot of information before the first question" when reopening a Quick Chat
// thread in the main window), wrap it in HTML-comment sentinels and strip it on
// read. The markers are inert to the model and never occur in real user text.
const CONTEXT_OPEN = '<!--stem:context-->';
const CONTEXT_CLOSE = '<!--/stem:context-->';
const CONTEXT_STRIP_RE = /^<!--stem:context-->[\s\S]*?<!--\/stem:context-->\n+/;

// Scheduled-task runs prepend a fenced preamble (model-visible: it tells the agent
// it's running headless and how to surface results) that doubles as a replay marker.
// Like the context fence it's stripped from the rendered user bubble, but it also
// flags the turn as a scheduled run (with its ISO timestamp) so the UI collapses it.
const SCHED_CLOSE = '<!--/stem:scheduled-->';
const SCHED_STRIP_RE = /^<!--stem:scheduled at="([^"]*)"-->[\s\S]*?<!--\/stem:scheduled-->\n+/;

/**
 * The model-visible scheduled-run preamble, fenced for replay stripping +
 * detection. A run AS a persona that owns a memory also reads its notes index
 * here — the same block a mail delivery renders — so what the persona learned
 * on one schedule is in front of it on the next.
 */
function scheduledPreamble(
  at: string,
  notes?: { id: string; title: string }[],
  prior?: ScheduledRunReport[],
  lookups?: Lookups
): string {
  const reported = priorReportsBlock(prior ?? [], SCHED_CLOSE);
  return [
    `<!--stem:scheduled at="${at}"-->`,
    'This is an automated scheduled run — no human is reading the reply live. Carry out the task.',
    ...lookupsLine(lookups),
    reported.length
      ? 'This run has no memory of any earlier conversation: the task prompt below and the list of what earlier runs already reported are everything you know about it.'
      : 'This run has no memory of any earlier conversation: the task prompt below is everything you know about it.',
    'If, and only if, the result is something the user should be told about, call the notify_user tool with a short message; it reaches the user as mail, with your final reply attached — so put the report or drafts in that reply.',
    'Otherwise just finish quietly. Do not ask the user questions — there is no one to answer.',
    ...reported,
    ...personaNotesBlock(notes, SCHED_CLOSE),
    SCHED_CLOSE
  ].join('\n');
}

/**
 * A parked scheduled run continuing after the user answered its approval: the
 * same fence (so replay strips it and the UI collapses it), but it says what
 * happened instead of "no memory of any earlier conversation" — this thread
 * is the run so far.
 */
function resumedPreamble(at: string): string {
  return [
    `<!--stem:scheduled at="${at}"-->`,
    'This scheduled run was paused for the user\'s approval and now continues where it stopped. The message below is their answer.',
    'If, and only if, the result is something the user should be told about, call the notify_user tool with a short message; your final reply is mailed to them either way.',
    'Do not ask the user questions — there is no one to answer.',
    SCHED_CLOSE
  ].join('\n');
}

// No quotes around the attribute, deliberately: a quote inside a regex literal
// derails the quiet-scanner's string-blanking pass for the rest of this file.
const MAIL_STRIP_RE = /^<!--stem:mail from=([^>]*)-->[\s\S]*?<!--\/stem:mail-->\n+/;

// Argument keys a built-in file tool (read/grep/find/ls/edit/write) carries its
// target path under. Probed on the raw pi event for the memory-taint check.
const TOOL_PATH_KEYS = ['path', 'file_path', 'filename'] as const;

/**
 * Stamp the turn origin on normalized events, including terminal events.
 * Keep the existing mail marker for consumers of the older event shape.
 */
/** The id marker steerTurn puts ahead of a steered message (and its newline). */
const STEER_MARKER_RE = /<!--stem:steer id="[^"]*"-->\n?/g;

function tagTurnEvent(params: unknown, turn: Pick<TurnContext, 'isMail' | 'origin' | 'parked'>): unknown {
  if (typeof params !== 'object' || params === null) return params;
  return {
    ...params,
    ...(turn.isMail ? { mail: true } : {}),
    ...(turn.origin ? { origin: turn.origin } : {}),
    // An unattended run stopped for the user's Allow/Deny: the mail router and
    // the scheduler read this on the terminal event, where an abort would
    // otherwise read as a failed run.
    ...(turn.parked ? { parked: turn.parked } : {})
  };
}


// How many settled turns keep their tool trace in memory (see `recentTurns`).
const RECENT_TURNS_KEPT = 3;

/**
 * A per-turn lookup of the injected/graded counters that feed the ranking blend.
 * Read fresh each turn rather than cached: the sidecar is a few hundred bytes and
 * three different things write it (this loop, the curator, a removal), so a cache
 * would silently freeze the feedback signal. A skill never injected returns
 * undefined and ranks exactly neutral.
 */
/**
 * Read the first `maxBytes` bytes of an append-only JSONL session file.
 * Lets the exec safety judge defer disk reads until a turn actually invokes a
 * guarded tool while still seeing the exact pre-prompt conversation snapshot
 * even after `sendPrompt` has appended new entries to the file.
 */
async function readFilePrefix(path: string, maxBytes: number): Promise<string> {
  if (maxBytes <= 0) return '';
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const { bytesRead } = await fh.read(buf, offset, maxBytes - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    await fh.close();
  }
}

interface CompleteWorkerSlot {
  readonly label: string;
  worker: PiProcess | null;
  modelKey: string | null;
  thinking: string | null;
  busy: boolean;
  dirty: boolean;
  reusable: boolean;
  generation: number;
  starting: Promise<PiProcess> | null;
}

function createCompleteSlot(label: string): CompleteWorkerSlot {
  return {
    label,
    worker: null,
    modelKey: null,
    thinking: null,
    busy: false,
    dirty: false,
    reusable: true,
    generation: 0,
    starting: null
  };
}

interface EarlyNewChatPrep {
  recallTimings: RecallTimings;
  workerTimings: WorkerTimings;
  skillsStart: number;
  skillRecords: ReturnType<typeof listSkillRecords>;
  skillSelection: Promise<{ selection: SkillSelection | null; error: unknown }>;
  userSummary: string | null;
  memoryTopics: string | null;
  recallPromise: Promise<string | null> | null;
  chosen: { facts: Fact[]; tier: FactTier; gateModel?: string | null };
  flags: { privateDocsInjected?: boolean };
  injectedDocs: InjectedDocRef[];
  abort: () => void;
}

/** Largest session file prefetchTurn reads for a draft's history. */
const DRAFT_HISTORY_MAX_BYTES = 32 * 1024 * 1024;

/**
 * The query half of buildRecallContext's options. Shared with prefetchTurn, for
 * the same reason as turnSkillOptions: the draft must ask what the turn asks.
 */
function turnRecallQuery(
  factReranker: Awaited<ReturnType<typeof getFactRerankClient>>,
  previousUserMessages: string[]
): { factReranker: Awaited<ReturnType<typeof getFactRerankClient>>; previousUserMessages: string[]; earlierUserMessages: string[] } {
  return {
    factReranker,
    previousUserMessages: factReranker?.factQuery ? previousUserMessages : [],
    earlierUserMessages: previousUserMessages
  };
}

function skillUsageLookup(): (slug: string) => SkillUsageStat | undefined {
  const { skills } = readUsage();
  return (slug) => {
    const entry = skills[slug];
    if (!entry?.injected) return undefined;
    return { timesInjected: entry.injected, timesUsed: entry.used ?? 0, lastGradedAt: entry.lastGradedAt };
  };
}

// How long a skill approval card waits before it counts as a "no". Matches the
// instructions card: long enough to read a whole SKILL.md, short enough that a
// forgotten card does not pin a pi tool call open for the rest of the session.
const SKILL_APPROVAL_TIMEOUT_MS = 120_000;

// How long a prompt waits for a pi that says it is still busy, and how often it
// asks. The wait covers post-run work the turn gate cannot see the end of —
// auto-retry backoff, a threshold compaction — which is seconds, not minutes;
// past that, pi is wedged rather than working and the user is better served by
// the error (the composer keeps the message, with retry/edit on the bubble).
const PI_IDLE_WAIT_MS = 30_000;
const PI_IDLE_POLL_MS = 250;

/** Cancellation token for a start whose RPC has not returned yet (see pendingStarts). */
interface PendingStartCancel {
  canceled: boolean;
  /** Latch the cancel: flips `canceled` (the start's checkpoints abandon the
   * turn), aborts pi if the prompt is already out, and answers the start RPC. */
  cancel(): void;
}

/** Bound on preStartCancels; entries are consumed by their start or aged out. */
const PRE_START_CANCEL_CAP = 32;

/** A condense is one long summarizing call over the whole history; the default
 * request timeout would give up on a big chat that is still being summarized. */
const COMPACT_TIMEOUT_MS = 10 * 60_000;

/** Session files read at once on a cold chat-list scan; each is read whole. */
const SESSION_META_READS = 4;

/** Run the given tasks at most `limit` at a time, in the order they arrive. */
function limitConcurrency(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    // A finished task hands its slot straight to the next waiter, so a new
    // arrival can't slip in between and run a fifth.
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

/** Accept a client-minted turn id only in canonical UUID form; anything else is
 * replaced with a server-minted one (the turn still runs, it just cannot be
 * canceled before its start returns). */
const CLIENT_TURN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** pi refusing a prompt because a run is still in flight — a "not yet", not a failure. */
function isBusyRejection(error: string | undefined): boolean {
  return /already processing/i.test(error ?? '');
}

/** Pull the target file/dir path out of a raw pi tool_execution_start event, if any. */
function readToolPath(ev: PiEvent): string | null {
  const nested = toolArgsOf(ev);
  const probe = (src: Record<string, unknown> | undefined): string | null => {
    if (!src) return null;
    for (const key of TOOL_PATH_KEYS) {
      const v = src[key];
      if (typeof v === 'string' && v.trim()) return v;
    }
    return null;
  };
  return probe(ev as unknown as Record<string, unknown>) ?? probe(nested);
}

/**
 * Resolve a policy-checked path through symlinks. `realpathSync()` handles an
 * existing target directly; for a not-yet-created write target, walk upward to
 * the nearest existing ancestor, canonicalize that, then append the missing
 * suffix. This keeps aliases from bypassing connected-folder policy while still
 * allowing checks before a new file exists.
 */
function resolvePolicyInput(target: string, cwd: string): string {
  // Match pi's resolveToCwd normalization before applying Stem's policy. Without
  // this, pi would expand `~/…`, `file://…`, or a leading `@` to a protected path
  // while the guard checked an unrelated literal path below the workspace.
  let normalized = target.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
  if (normalized.startsWith('@')) normalized = normalized.slice(1);
  if (normalized === '~') normalized = homedir();
  else if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith('~\\'))) {
    normalized = join(homedir(), normalized.slice(2));
  }
  if (/^file:\/\//.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // quiet: a malformed file:// URL falls back to the ordinary path resolver; pi rejects it too.
      // Let the ordinary path resolver handle a malformed URL. pi will reject it
      // too, and the policy check remains deterministic rather than throwing.
    }
  }

  return resolve(cwd, normalized);
}

function canonicalizePolicyAbsolutePath(absolutePath: string): string {
  let candidate = absolutePath;
  // realpath is the cheap/common path for an existing target.
  try {
    return realpathSync(candidate);
  } catch {
    // quiet: a missing target is expected for a write; the lstat walk below resolves it.
    // A write target may not exist yet. Walk each existing component with lstat
    // so a *dangling* symlink is still followed (realpath alone cannot resolve a
    // leaf link whose destination has not been created). Restart after every link
    // to cover chains and relative targets; bound the walk like the OS does.
  }

  for (let symlinks = 0; symlinks < 40; symlinks++) {
    const root = parse(candidate).root;
    const parts = candidate.slice(root.length).split(sep).filter(Boolean);
    let cursor = root;
    let followed = false;
    for (let i = 0; i < parts.length; i++) {
      const next = join(cursor, parts[i]);
      let stat;
      try {
        stat = lstatSync(next);
      } catch {
        // quiet: the first missing component ends the walk; the rest is appended unresolved.
        return resolve(cursor, ...parts.slice(i));
      }
      if (stat.isSymbolicLink()) {
        const destination = readlinkSync(next);
        candidate = resolve(dirname(next), destination, ...parts.slice(i + 1));
        followed = true;
        break;
      }
      cursor = next;
    }
    if (!followed) return candidate;
  }
  // A symlink cycle cannot lead to a successful write/read. Return the last
  // resolved candidate rather than throwing from an event-policy hook.
  return candidate;
}

export function canonicalPolicyPath(target: string, cwd: string): string {
  return canonicalizePolicyAbsolutePath(resolvePolicyInput(target, cwd));
}

function policyPathExists(path: string): boolean {
  try {
    accessSync(path, fsConstants.F_OK);
    return true;
  } catch {
    // quiet: answering "does not exist" is the purpose of this check.
    return false;
  }
}

/**
 * Mirror pi's resolveReadPath fallback order after resolveToCwd. Pi tolerates
 * common macOS filename spelling variants; policy must check the same concrete
 * path or an alias spelled with a straight quote/NFC/ordinary space can resolve
 * into a private root only after Stem has authorized the wrong missing path.
 */
function canonicalPolicyReadPath(target: string, cwd: string): string {
  const resolved = resolvePolicyInput(target, cwd);
  if (policyPathExists(resolved)) return canonicalizePolicyAbsolutePath(resolved);
  const narrowSpace = '\u202F';
  const amPm = resolved.replace(/ (AM|PM)\./gi, `${narrowSpace}$1.`);
  const nfd = resolved.normalize('NFD');
  const curly = resolved.replace(/'/g, '\u2019');
  const nfdCurly = nfd.replace(/'/g, '\u2019');
  for (const candidate of [amPm, nfd, curly, nfdCurly]) {
    if (candidate !== resolved && policyPathExists(candidate)) {
      return canonicalizePolicyAbsolutePath(candidate);
    }
  }
  return canonicalizePolicyAbsolutePath(resolved);
}

/** True when `target` (resolved against cwd if relative) is at/inside any of `roots`. */
export function pathInsideAny(target: string, roots: string[], cwd: string): boolean {
  const abs = canonicalPolicyReadPath(target, cwd);
  return roots.some((root) => {
    const r = canonicalPolicyPath(root, cwd);
    return abs === r || abs.startsWith(r + sep);
  });
}

interface RuntimeOptions {
  piHome: string;
  sessionsDir: string;
  workspaceRoot: string;
  /**
   * Seed auth.json from the user's global ~/.pi/agent on first run (default true).
   * Set false for alternate profiles (--fresh / --profile) so they start genuinely
   * unauthenticated and land in the first-run onboarding wizard.
   */
  seedGlobalAuth?: boolean;
}

interface PiModel {
  id: string;
  name?: string;
  provider: string;
  reasoning?: boolean;
  /** Context window size in tokens (pi defaults to 128000 when a model omits it). */
  contextWindow?: number;
  /** What the model accepts (pi's Model.input); the persona editor's vision warning reads it. */
  input?: ('text' | 'image')[];
  /**
   * Per-model thinking-level capability/override map from pi. A key present with a
   * non-null value means that level is supported (pi maps it to the provider value
   * internally); a key mapped to null means that level is NOT available. Levels not
   * mentioned keep the reasoning-model default. Absent/null => defaults only.
   */
  thinkingLevelMap?: Record<string, string | null> | null;
}

// The effort levels the UI can display, lowest→highest. 'off' disables reasoning
// entirely; 'xhigh' is opt-in per model via thinkingLevelMap. (pi also has 'minimal',
// which Stem doesn't surface.)
const DISPLAY_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh'] as const;
// Levels every reasoning model is assumed to support unless its thinkingLevelMap opts out.
const BASE_EFFORTS = new Set(['off', 'low', 'medium', 'high']);

/** Resolve which display efforts a model supports from pi's thinkingLevelMap. */
function effortsFor(m: PiModel): string[] {
  if (!m.reasoning) return [];
  const map = m.thinkingLevelMap ?? {};
  return DISPLAY_EFFORTS.filter((lvl) => (lvl in map ? map[lvl] !== null : BASE_EFFORTS.has(lvl)));
}

// openai-codex and xAI models accept service_tier:'priority'; other providers have
// none. The description doubles as the Fast button's tooltip, so it carries each
// provider's own promise: OpenAI states 1.5× speed, xAI only "higher priority".
function serviceTiersFor(m: PiModel): ModelServiceTier[] {
  if (m.provider === 'openai-codex')
    return [{ id: 'priority', name: 'Fast', description: '1.5× speed, increased usage' }];
  if (m.provider === 'xai')
    return [{ id: 'priority', name: 'Fast', description: 'Higher scheduling priority, increased usage' }];
  return [];
}

/**
 * Attach the child's stderr to a startup failure that doesn't already carry it.
 * PiProcess quotes it on the exit path; this covers the other one — a child that
 * printed its fatal but hung instead of exiting, so all we have is a readiness
 * timeout that names nothing.
 */
function withStderrReason(e: unknown, stderr: string): Error {
  const error = e instanceof Error ? e : new Error(String(e));
  const reason = stderrReason(stderr);
  if (!reason || error.message.includes(reason)) return error;
  return new Error(`${error.message} pi said: ${reason}`);
}

interface SessionFile {
  id: string;
  path: string;
  name: string | null;
  cwd: string | null;
  createdAt: number;
  updatedAt: number;
  /** Opening of the newest message in the file — the Inbox row's preview. */
  preview: string;
}

/**
 * The pi (pi.dev) backend: a BOUNDED POOL of `pi --mode rpc` subprocesses.
 * Normalizes pi's command/event protocol into Stem's canonical backend events
 * and satisfies {@link ChatBackend}.
 *
 * Architectural note: pi RPC holds ONE active session per process, so each
 * pool worker ({@link PiWorker}) owns exactly the per-process state — its
 * active session, model/thinking mirrors, streaming turn, and the gate that
 * serializes its session mutations. This class owns everything shared (the
 * session-file registry, approvals, bridges, the crash breaker, the complete()
 * workers) plus the routing: a thread is bound to at most one worker at a
 * time, its turns serialize on that worker exactly as they always did, and
 * turns on DIFFERENT threads run genuinely in parallel on different workers —
 * up to the pool bound, past which acquisition waits for a worker to go idle.
 * `complete()` still uses its separate warm `--no-session` worker (with
 * hardened cold fallback) so recall distillation / the exec judge never
 * clobber chat.
 */
/**
 * The turn's tool time, attributed. `toolMs` alone says a turn spent two minutes
 * in tools; this says which ones, so "the search backend got slower" and "the
 * model called more tools" stop looking identical in the log.
 */
function slowestTools(turn: TurnContext): { tools: string[] } | undefined {
  const settled = turn.activity.filter((a) => typeof a.ms === 'number');
  if (!settled.length) return undefined;
  return {
    tools: settled
      .sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0))
      .slice(0, 5)
      .map((a) => `${a.name ?? a.type}=${a.ms}ms${a.status === 'error' ? '!' : ''}`)
  };
}

/** What every side-effect bridge answers in an inter-Stem external-context turn. */
const EXTERNAL_TOOL_REFUSAL =
  "This conversation is with someone outside — another Stem's owner — so only reading the user's memory and " +
  'files and drafting a reply are available here.';

export class PiRuntime extends EventEmitter implements ChatBackend {
  // ---- the pool ----
  /**
   * Every worker alive (or respawnable) right now, in creation order. Workers
   * keep their slot across a child crash — the PiWorker survives, its process
   * respawns on the next use — and leave only through retirement (idle reaping,
   * restart/shutdown). workers[0] is the "primary": the one prewarm spawns and
   * the one non-thread RPCs (listModels) prefer.
   */
  private workers: PiWorker[] = [];
  private nextWorkerId = 1;
  /**
   * Thread → the worker its pi session lives on. The load-bearing invariant of
   * the pool: at most ONE worker ever has a given thread active, so a thread's
   * turns serialize on that worker's gate exactly as they did on the single
   * foreground process, and two workers can never both append to one session
   * file. Entries are advisory beyond that — a bound worker may have moved on
   * to another thread (ensureActive switches back on the next use), and a
   * dropped binding only costs a session switch, never correctness.
   */
  private threadWorkers = new Map<string, PiWorker>();
  /** Serializes worker acquisition so two concurrent starts can't both claim one. */
  private acquireChain: Promise<unknown> = Promise.resolve();
  /** Starts waiting for pool capacity, woken whenever a worker may have gone idle. */
  private capacityWaiters: Array<() => void> = [];
  /** Retire extra workers idle this long; the primary slot is never reaped. */
  private static readonly WORKER_IDLE_REAP_MS = 5 * 60_000;
  private reapTimer: NodeJS.Timeout | null = null;

  private mcpStatusWatcher: FSWatcher | null = null;
  private mcpStatusDebounce: NodeJS.Timeout | null = null;
  /** sessionId → on-disk session file, learned from get_state / dir scans. */
  private sessionFiles = new Map<string, string>();
  /**
   * path → parsed metadata, keyed so an unchanged file (same mtime) is reused on
   * the next scan instead of being re-read and re-parsed. Reading a whole JSONL
   * file (incl. inlined base64 images) just to extract its title is the dominant
   * list/delete cost, so this keeps repeated `listThreads` refreshes cheap.
   */
  private metaCache = new Map<string, { mtimeMs: number; meta: SessionFile }>();
  /** The scan in flight: concurrent list calls share it rather than each reading every file. */
  private sessionScan: Promise<SessionFile[]> | null = null;
  /**
   * Sessions pre-created via createThread (e.g. Quick Chat) that haven't had a
   * turn yet, so their first turn still gets an auto-derived title — matching the
   * no-threadId path. Drained on first prompt.
   */
  private unnamedThreads = new Set<string>();
  /**
   * Live-turn turnId (a minted uuid) → pi's 8-hex session entry id of that turn's
   * user message. Populated after each turn so fork/rollback can target the right
   * entry. Reloaded threads already use entry ids as turnIds (identity).
   */
  private turnEntryIds = new Map<string, string>();
  /**
   * Starts whose RPC is still in flight, keyed by their (client-minted) turn id.
   * interruptTurn cancels through the token: a start queued behind its worker's
   * gate — or still building its prompt — is abandoned before it touches pi,
   * instead of Stop having to wait for the whole start to complete first.
   */
  private pendingStarts = new Map<string, PendingStartCancel>();
  /**
   * Cancellations that arrived before their start did. The two RPCs are separate
   * HTTP requests, so a Stop clicked immediately after Send can overtake the
   * start; the latched id is consumed at startTurn entry. Stale ids (e.g. the
   * scheduler's timeout cleanup for a turn that already settled) age out of the
   * cap — turn ids are never reused, so a stale latch can't cancel anything.
   */
  private preStartCancels = new Set<string>();
  /**
   * Steered messages by id: false until pi shows the model the message (its
   * user message_start), true after. Read once by steerConsumed, which drops
   * the entry; bounded like preStartCancels in case a caller never asks.
   */
  private steersRead = new Map<string, boolean>();
  /**
   * The last few settled turns, newest last, for skill authoring after the fact.
   * `/learn` and the "Save as skill" button both act on a turn the user has
   * already read, by which time its TurnContext is long gone. Three is enough to
   * survive a couple of short follow-ups ("thanks", "and the other one?") without
   * turning into a transcript we'd have to reason about privacy for.
   */
  private recentTurns: SettledTurnTrace[] = [];
  /** Wired by main: called with each settled turn's trace (see setTurnSettledHook). */
  private onTurnSettled: ((turn: SettledTurnTrace) => void | Promise<void>) | null = null;
  /**
   * Pending skill approval cards → the resolver that settles the held manage_skill
   * request. Unlike the admin/instructions approvals, the card is not the pi
   * elicitation itself: the elicitation stays parked inside an awaited promise in
   * handleSkillBridgeRequest, so the id here is minted by main.
   */
  private skillApprovals = new Map<
    string,
    {
      /** The conversation the card belongs to ('' when unknown) — also how a
       * worker exit finds the cards its dead elicitations can no longer honor. */
      threadId: string;
      settle: (outcome: { approved: boolean; skill?: { name: string; description: string; body: string } }) => void;
    }
  >();
  /** Pending stem-admin approvals, keyed by the bridge's extension_ui_request id. */
  private adminApprovals = new Set<string>();
  /** Immutable proposal snapshot paired with each pending admin approval. */
  private adminApprovalProposals = new Map<
    string,
    { proposal: McpAdminProposal; process: PiProcess | null }
  >();
  /** Pending custom-instructions approvals, keyed by the bridge's extension_ui_request id. */
  private instructionsApprovals = new Set<string>();
  /** Originating process for each held instructions request. */
  private instructionsApprovalProcesses = new Map<string, PiProcess | null>();
  /** Wired by main to route the assistant's schedule_task/notify_user tools. */
  private taskBridge: TaskBridge | null = null;
  /** Wired by main to route the assistant's send_mail/spawn_agent tools. */
  private mailBridge: MailBridge | null = null;
  /** Wired by main to route the assistant's run_command tool. */
  private execBridge: ExecBridge | null = null;
  /** Wired by main to route the assistant's coding_agent tool. */
  private harnessBridge: HarnessBridge | null = null;
  private computerBridge: ComputerBridge | null = null;
  private browserBridge: BrowserBridge | null = null;
  /** Wired by main to route the assistant's manage_skill tool through the validator + policy. */
  private skillBridge: SkillBridge | null = null;
  /** Set when an admin add/remove was approved; reloads MCP servers once every turn ends. */
  private pendingMcpReload = false;
  /** Set when a skill was written this turn (or by the curator); reloads once every turn ends. */
  private pendingSkillReload = false;

  // ---- crash-loop breaker ----
  // An exit under RAPID_EXIT_MS counts a strike; SPAWN_STRIKE_LIMIT strikes pause
  // respawns for an escalating cooldown so a broken install can't spawn-crash in a
  // tight loop on every turn attempt. A long-lived process resets the count, and a
  // user-initiated restart() clears the breaker outright.
  private static readonly RAPID_EXIT_MS = 15_000;
  private static readonly SPAWN_STRIKE_LIMIT = 3;
  private static readonly COOLDOWN_BASE_MS = 30_000;
  private static readonly COOLDOWN_MAX_MS = 300_000;
  /** Monotonic spawn counter, so one failed spawn never counts two strikes. */
  private spawnGen = 0;
  private strikedGen = 0;
  private spawnStrikes = 0;
  private cooldownUntil = 0;
  /** Why the last spawn failed, so the cooldown can say more than "keeps exiting". */
  private lastStartError: string | null = null;
  /** Memoized pi-web-access entry point: undefined = unresolved, null = absent. */
  private webAccessPath: string | null | undefined = undefined;

  /** complete() uses warm --no-session workers (+ cold fallback); cap concurrency. */
  private static readonly MAX_COMPLETE_PROCS = 2;
  private completeActive = 0;
  /** Waiters for a free complete() slot; priority entries jump ahead of normal ones. */
  private completeWaiters: Array<{ priority: boolean; resolve: () => void }> = [];
  /** Long-lived --no-session child for background completes (distill / tidy / groups). */
  private readonly completeSlot: CompleteWorkerSlot = createCompleteSlot('background');
  /** Dedicated warm child for interactive priority completes (skillPick / exec judge) so distill never forces a cold spawn. */
  private readonly priorityCompleteSlot: CompleteWorkerSlot = createCompleteSlot('priority');
  /** @internal Compatibility accessor for the background slot's live process (tests/diagnostics). */
  get completeWorker(): PiProcess | null { return this.completeSlot.worker; }
  set completeWorker(proc: PiProcess | null) { this.completeSlot.worker = proc; }

  constructor(private readonly options: RuntimeOptions) {
    super();
  }

  // ---- worker pool ----

  /**
   * The pool bound. Each worker is a whole pi child (with its own MCP bridge),
   * so this is a memory/CPU dial, not a free concurrency knob: 6 covers "a chat
   * streaming, a Quick Chat, a scheduled run, and a mail fan-out three personas
   * wide" without letting a burst of turns spawn a process apiece. Overridable
   * for constrained hosts (a small VPS wants 1–2). Personas share this bound
   * rather than getting their own (an idle persona worker is evicted before any
   * turn queues — see acquireWorkerNow), so persona traffic borrows slots
   * instead of reserving them.
   */
  private readonly maxWorkers = (() => {
    const raw = Number.parseInt(process.env.STEM_PI_MAX_WORKERS ?? '', 10);
    return Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 8) : 6;
  })();

  /** Where a worker's per-turn gate files live (STEM_GATE_DIR for its child). */
  private workerGateDir(id: number): string {
    return join(this.options.piHome, 'workers', String(id));
  }

  /**
   * The plain worker the app keeps warm, created (not yet spawned) when there
   * isn't one. Never a persona worker: their spawn args carry a role prompt, so
   * warming one would warm the wrong process for the next chat. Creating past
   * the bound is possible when the pool is momentarily all personas — accepted:
   * this is the warm-chat slot, and the reaper trims persona workers as they idle.
   */
  private primaryWorker(): PiWorker {
    const plain = this.workers.find((w) => !w.disposed && this.isKeepWarm(w));
    if (plain) return plain;
    const id = this.nextWorkerId;
    this.nextWorkerId += 1;
    const worker = new PiWorker(id, this.workerGateDir(id), null, this.warmFormat);
    this.workers.push(worker);
    return worker;
  }

  /**
   * The format of the plain worker kept warm: whichever the user's own chats
   * last ran in. A Markdown worker and an MDX one are different processes (the
   * syntax card rides in the spawn args), so only one of them is the warm slot;
   * the other is reaped once it idles like any extra worker.
   */
  private warmFormat: ChatFormat = 'mdx';

  /** The warm plain slot: not a persona's, and in the format chats last used. */
  private isKeepWarm(w: PiWorker): boolean {
    return !w.personaId && w.format === this.warmFormat;
  }

  /** Any worker with a live child — for read-only RPCs that don't care which session. */
  private anyRunningWorker(): PiWorker | null {
    return this.workers.find((w) => w.proc?.running) ?? null;
  }

  /** The worker streaming `threadId`'s turn right now, if any. */
  private turnWorker(threadId: string): PiWorker | null {
    return this.workers.find((w) => w.currentTurn?.threadId === threadId) ?? null;
  }

  /**
   * Pick (or wait for) the worker that will serve `threadId` — or any free
   * worker when the thread is new/unknown (null). `personaId` narrows the pool
   * to workers spawned for that persona (null = plain workers only): the
   * persona prompt rides in the spawn args, so a mismatched worker would run
   * the turn under the wrong system prompt. `format` narrows it the same way:
   * MDX and Markdown workers are spawned with different system prompts.
   * Serialized on a chain so two
   * concurrent acquisitions can't both claim the same idle worker or both spawn
   * past the bound. The rules, in order:
   *
   *  1. A thread keeps its bound worker, busy or not — queueing behind your own
   *     thread's turn is the per-thread serialization the app has always had.
   *  2. Otherwise take an idle worker OF THE SAME PERSONA AND FORMAT: one that has
   *     never been bound beats evicting somebody's affinity; among
   *     bound-but-idle workers the least-recently-used loses its binding.
   *  3. Otherwise grow the pool, up to the bound.
   *  4. At the bound, retire an idle worker that cannot serve this turn (idle
   *     persona workers first, then plain workers of the other format, the
   *     warm plain slot last) and grow into its
   *     place — a turn never queues behind a process that is merely parked.
   *  5. Otherwise wait for a worker to go idle and try again.
   */
  private acquireWorker(
    threadId: string | null,
    personaId: string | null = null,
    format: ChatFormat = 'mdx'
  ): Promise<PiWorker> {
    const run = this.acquireChain.then(
      () => this.acquireWorkerNow(threadId, personaId, format),
      () => this.acquireWorkerNow(threadId, personaId, format)
    );
    this.acquireChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async acquireWorkerNow(
    threadId: string | null,
    personaId: string | null,
    format: ChatFormat
  ): Promise<PiWorker> {
    // Every return path RESERVES the worker (leases += 1) before handing it out:
    // the lease is what the idle test reads, so without the reservation two
    // concurrent acquisitions could both be given the same "idle" worker in the
    // gap before their gated work begins. The reservation is consumed by
    // runLeased (which releases in its finally) or by releaseWorker directly
    // (an abandoned/canceled acquisition).
    const reserve = (worker: PiWorker): PiWorker => {
      worker.leases += 1;
      worker.lastUsedAt = Date.now();
      return worker;
    };
    for (;;) {
      if (threadId) {
        const bound = this.threadWorkers.get(threadId);
        // A binding to the wrong persona or format is dropped, not honored: it
        // can only mean the thread's role or format changed (or a stale map
        // entry), and serving it would run the turn under the wrong system
        // prompt. Switching a chat's format lands here: the next turn moves to
        // a worker of the other kind and re-activates the session there.
        if (bound && !bound.disposed && bound.personaId === personaId && bound.format === format) return reserve(bound);
        if (bound) this.threadWorkers.delete(threadId);
      }
      const idle = this.workers.filter(
        (w) => !w.disposed && w.idle && w.personaId === personaId && w.format === format
      );
      if (idle.length) {
        const unbound = idle.filter((w) => ![...this.threadWorkers.values()].includes(w));
        const chosen = unbound[0] ?? idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
        // The evicted thread really loses its binding. Left in place, rule 1
        // would queue that thread's next send behind THIS turn — another chat's,
        // possibly many minutes long — while the pool had room to spare.
        for (const [id, w] of this.threadWorkers) if (w === chosen && id !== threadId) this.threadWorkers.delete(id);
        if (threadId) this.bindThread(threadId, chosen);
        return reserve(chosen);
      }
      if (this.workers.length >= this.maxWorkers) {
        // Nothing here can serve the turn, but a parked process might be
        // holding the slot it needs. Idle persona workers go first (mail is
        // async and a respawn is invisible there); the warm plain slot goes
        // last, and only so a quiet pool can never wedge an acquisition.
        const keepWarm = this.workers.find((w) => !w.disposed && this.isKeepWarm(w));
        const victim = this.workers
          .filter((w) => !w.disposed && w.idle)
          .sort(
            (a, b) =>
              (a.personaId ? 0 : 1) - (b.personaId ? 0 : 1) ||
              (a === keepWarm ? 1 : 0) - (b === keepWarm ? 1 : 0) ||
              a.lastUsedAt - b.lastUsedAt
          )[0];
        if (victim) this.retireWorker(victim);
      }
      if (this.workers.length < this.maxWorkers) {
        const worker = new PiWorker(this.nextWorkerId, this.workerGateDir(this.nextWorkerId), personaId, format);
        this.nextWorkerId += 1;
        this.workers.push(worker);
        if (threadId) this.bindThread(threadId, worker);
        return reserve(worker);
      }
      await new Promise<void>((resolve) => this.capacityWaiters.push(resolve));
    }
  }

  /**
   * Make `worker` the home of `threadId`. Any previous binding of the thread is
   * dropped (the invariant is one worker per thread, never two), and the map is
   * kept from growing without bound — stale bindings only ever cost a session
   * switch on the thread's next use.
   */
  private bindThread(threadId: string, worker: PiWorker): void {
    this.threadWorkers.set(threadId, worker);
    if (this.threadWorkers.size > 256) {
      for (const [id, w] of this.threadWorkers) {
        if (this.threadWorkers.size <= 128) break;
        // Keep bindings that are actually in use; everything else re-acquires.
        if (w.activeThreadId !== id && w.currentTurn?.threadId !== id) this.threadWorkers.delete(id);
      }
    }
  }

  /** A worker may have gone idle: let every waiting acquisition re-check the pool. */
  private pumpCapacityWaiters(): void {
    const waiters = this.capacityWaiters;
    this.capacityWaiters = [];
    for (const wake of waiters) wake();
  }

  /** Give back an acquisition's reservation without running anything on it. */
  private releaseWorker(worker: PiWorker): void {
    worker.leases -= 1;
    worker.lastUsedAt = Date.now();
    this.pumpCapacityWaiters();
  }

  /**
   * Run one gated operation on an ACQUIRED worker, consuming (and releasing)
   * the reservation acquireWorker took. Every gated use of a worker goes
   * through here or, for an abandoned acquisition, through releaseWorker.
   */
  private async runLeased<T>(worker: PiWorker, task: (worker: PiWorker) => Promise<T>): Promise<T> {
    try {
      return await worker.gate.run(() => task(worker));
    } finally {
      this.releaseWorker(worker);
    }
  }

  /**
   * Acquire the thread's worker and run one gated operation on it. The thread's
   * own format decides the kind of worker: its live binding's when it has one
   * (a resume or rollback must not move a Markdown chat onto an MDX worker),
   * else the stored one.
   */
  private async withThreadWorker<T>(threadId: string, task: (worker: PiWorker) => Promise<T>): Promise<T> {
    const bound = this.threadWorkers.get(threadId);
    const format = bound && !bound.disposed && !bound.personaId ? bound.format : await this.storedFormat(threadId);
    const worker = await this.acquireWorker(threadId, null, format);
    return this.runLeased(worker, task);
  }

  /**
   * Retire extra workers that have sat idle: dispose the child, drop the slot
   * and its bindings. The warm plain slot survives — the app always keeps one
   * warm process for chat once it has spawned one; persona workers are always
   * reapable, wherever they sit in the list. Runs through the acquisition chain
   * so it can never retire a worker an acquisition is about to hand out.
   */
  private scheduleWorkerReaper(): void {
    if (this.reapTimer) return;
    this.reapTimer = setInterval(() => {
      void this.acquireChain.then(() => {
        const cutoff = Date.now() - PiRuntime.WORKER_IDLE_REAP_MS;
        const keepWarm = this.workers.find((w) => this.isKeepWarm(w));
        for (const worker of [...this.workers]) {
          if (worker === keepWarm || !worker.idle || worker.lastUsedAt > cutoff) continue;
          this.retireWorker(worker);
        }
        if (this.workers.length <= 1 && this.reapTimer) {
          clearInterval(this.reapTimer);
          this.reapTimer = null;
        }
      });
    }, 60_000);
    this.reapTimer.unref?.();
  }

  /** Drop one worker from the pool and kill its child (detached first, so the
   * exit handler treats it as deliberate). */
  private retireWorker(worker: PiWorker): void {
    worker.disposed = true;
    this.workers = this.workers.filter((w) => w !== worker);
    for (const [id, w] of this.threadWorkers) if (w === worker) this.threadWorkers.delete(id);
    const proc = worker.proc;
    worker.proc = null;
    worker.activeThreadId = null;
    // quiet: dispose carries its own SIGKILL backstop; there is no second lever.
    if (proc) void proc.dispose().catch(() => undefined);
  }

  /** Tear the whole pool down (shutdown/restart). Deliberate: no breaker strikes. */
  private async shutdownWorkers(): Promise<void> {
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
    const workers = this.workers;
    this.workers = [];
    this.threadWorkers.clear();
    this.settleAllApprovals();
    await Promise.all(
      workers.map(async (worker) => {
        worker.disposed = true;
        const proc = worker.proc;
        worker.proc = null;
        worker.activeThreadId = null;
        // currentTurn is left for the exit handler: it is what attributes the
        // process/exit event to the dying turn's thread, so a delivery or
        // scheduled run waiting on it fails promptly instead of timing out.
        worker.gate.reset();
        if (proc) await proc.dispose();
      })
    );
    this.pumpCapacityWaiters();
  }

  // ---- lifecycle / auth ----

  async status(): Promise<RuntimeStatus> {
    const base: RuntimeStatus = {
      ok: false,
      backendPath: null,
      backendHome: this.options.piHome,
      workspaceRoot: this.options.workspaceRoot
    };
    const pi = await resolvePi();
    if (!pi) return { ...base, error: 'The pi backend could not be located (bundled copy missing and no system pi).' };
    base.backendPath = pi.displayPath;

    await this.ensurePiHome();
    const providers = [...(await this.authProviders())];
    const authed = providers.length > 0;
    if (!authed) {
      return {
        ...base,
        authenticated: false,
        providers,
        loginCommand: this.loginCommand(pi),
        error: 'Stem is not signed in yet.'
      };
    }
    return { ...base, ok: true, authenticated: true, providers, loginCommand: this.loginCommand(pi) };
  }

  async login(): Promise<RuntimeStatus> {
    // pi has no headless `login` subcommand; auth happens in its TUI (`/login`).
    // We seed the isolated home from the user's existing ~/.pi auth when present;
    // otherwise status() surfaces the copy-pasteable command for the TUI flow.
    await this.ensurePiHome();
    return this.status();
  }

  async restart(): Promise<void> {
    // A deliberate restart is the manual breaker reset: the user (or a config
    // change) asked for a fresh spawn, so it always gets one immediately. The
    // whole pool goes — every worker reads config/auth once at spawn, so a
    // restart that left an old worker alive would leave old credentials
    // answering some threads. The complete worker reads them at spawn too.
    await this.disposeCompleteWorker();
    await this.restartPool();
  }

  /**
   * Respawn the chat pool and leave the complete worker running. Skills and MCP
   * servers reach pi only through what a chat worker loads at spawn; the complete
   * worker loads neither (--no-skills, no extensions), so disposing it on their
   * reloads only killed whatever one-shot was mid-call. On 2026-10-06 a `/learn`
   * save cut the startup curate pass 70 s in, and it retried from the start.
   */
  private async restartPool(): Promise<void> {
    this.spawnStrikes = 0;
    this.cooldownUntil = 0;
    await this.shutdownWorkers();
    await this.ensureWorkerStarted(this.primaryWorker());
  }

  async prewarm(): Promise<void> {
    await this.ensureWorkerStarted(this.primaryWorker());
    // Warm the complete worker in the background so the first exec judge / distill
    // call does not pay Electron-as-Node cold start on the critical path.
    void this.ensureCompleteWorker().catch((e) => {
      log('pi.complete', 'prewarm complete worker failed', {
        error: e instanceof Error ? e.message : String(e)
      });
    });
  }

  async newConversation(): Promise<void> {
    // no-op: the next startTurn with no threadId starts a fresh session.
  }

  async shutdown(): Promise<void> {
    await this.disposeCompleteWorker();
    await this.shutdownWorkers();
  }

  // ---- turns ----

  async createThread(model?: string, format: ChatFormat = 'mdx'): Promise<string> {
    const worker = await this.acquireWorker(null, null, format);
    return this.runLeased(worker, async (w) => {
      await this.ensureWorkerStarted(w);
      // Create the session FIRST: newSession resets the active model, so applying the
      // model before it would be undone. Apply after so the pre-created session is on it.
      const id = await this.newSession(w);
      // Bind now, before the first prompt: the pre-created session has no file
      // until pi's first append, so only this worker can serve its first turn.
      this.bindThread(id, w);
      if (model) await this.applyModel(w, model);
      this.unnamedThreads.add(id);
      return id;
    });
  }

  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    const turnId = input.turnId && CLIENT_TURN_ID.test(input.turnId) ? input.turnId : randomUUID();
    // Stop overtook this start on the wire (they are separate HTTP requests):
    // the send is abandoned before it does anything — including the remember
    // fast path below, whose fact the user just asked not to store.
    if (this.preStartCancels.delete(turnId)) return { handled: true, canceled: true };

    // The explicit-remember fast path is for text the user TYPED. A scheduled
    // run's prompt re-enters here too, and schedule_task needs no approval — so
    // without this gate a model-authored task prompt saying "Remember that …"
    // would mint an explicit, confidence-1, consolidation-protected fact with
    // supersede authority. Scheduled input never gets the user's word treatment.
    // Mail deliveries are gated the same way: the router re-sends persona-
    // authored text through here, and even the user's own compose is addressed
    // to a persona, not to memory. A private chat's "remember that …" goes to
    // the model like any other message — the prompt tells it nothing is kept.
    const isPrivate = await this.isPrivateTurn(input);
    const format = await this.resolveTurnFormat(input);
    const memory = input.scheduled || input.mail || isPrivate
      ? { captured: false, shouldAcknowledge: false, factId: undefined, path: undefined }
      : await captureMemoryFromUserInput(input.input);
    if (memory.shouldAcknowledge) {
      if (memory.factId != null) {
        // Reconciliation is deliberately off the acknowledgement path: the fact is
        // durable the moment it's written, so a slow model never delays the reply
        // and a failed one costs only the supersede/conflict links, not the memory.
        setTimeout(() => void reconcileExplicitFact(memory.factId!, { complete: (prompt) => this.complete(prompt) }), 0);
      }
      return { handled: true, assistantMessage: "I'll remember that.", rememberedPath: memory.path };
    }

    // Registered before the gate so Stop can cancel this start at any phase:
    // queued behind the gate (checkpointed at task entry), building the prompt
    // (checkpointed just before sendPrompt), or already streaming (the token
    // aborts pi directly). The race answers the RPC the moment the cancel lands
    // rather than after the abandoned start unwinds.
    const canceledResult: StartTurnResult = { handled: true, canceled: true };
    let answerCanceled!: () => void;
    const canceledAnswer = new Promise<StartTurnResult>((resolve) => {
      answerCanceled = () => resolve(canceledResult);
    });
    // Which worker this start landed on, once acquisition has decided — the
    // cancel token needs it to find (and abort) the live turn.
    const claimed: { worker: PiWorker | null } = { worker: null };
    const token: PendingStartCancel = {
      canceled: false,
      cancel: () => {
        token.canceled = true;
        // promptSentAt is stamped just before the prompt RPC is written, so a
        // live match here means pi (may) already have the turn — abort it. An
        // earlier cancel must NOT abort: pi could still be running the previous
        // turn's post-run work, and the checkpoints abandon ours anyway.
        const live = claimed.worker?.currentTurn;
        if (claimed.worker && live && live.turnId === turnId && live.promptSentAt) {
          this.abortLiveTurn(claimed.worker, live);
        }
        answerCanceled();
      }
    };
    this.pendingStarts.set(turnId, token);
    // Coordinate with any in-flight draft prefetch BEFORE worker acquisition so
    // a stale draft stops burning GTE pairs immediately (≤30 ms) instead of
    // queuing this real turn behind up to 48 stale pairs. If the sent text and
    // thread match the active prefetch verbatim, keep it alive and detach it so
    // a later draft cannot cancel our shared in-flight pairs.
    this.reconcilePrefetchForTurn(input.threadId ?? null, input.input);
    // For a brand-new interactive chat there is no prior session history and no
    // excluded thread id: recall and skill matching depend on nothing in the pi
    // worker, so start them right now in parallel with worker acquisition,
    // spawn (ensureMs ~1.25 s on cold workers), newSession and model/effort RPCs.
    const earlyPrep = !input.threadId && !input.mail && !input.scheduled
      ? this.startNewChatPrep(input, isPrivate)
      : null;
    try {
      // Acquisition can wait for pool capacity; a Stop clicked in that window
      // wins the race below the same way one clicked behind the gate does.
      // The user's own chats steer which plain worker stays warm; mail and
      // scheduled runs are always MDX and must not flip it.
      if (!input.persona && !input.mail && !input.scheduled) this.warmFormat = format;
      const acquired = this.acquireWorker(input.threadId ?? null, input.persona?.id ?? null, format);
      const worker = await Promise.race([acquired, canceledAnswer.then(() => null)]);
      if (!worker || token.canceled) {
        earlyPrep?.abort();
        // The acquisition (pending or already landed) still holds a reservation
        // the run below will never consume — give it back when it resolves, or
        // the worker counts as busy forever.
        // quiet: an acquisition that REJECTED reserved nothing, so there is
        // nothing to give back — and the start it belonged to was canceled, so
        // nobody is owed the error either.
        void acquired.then((w) => this.releaseWorker(w)).catch(() => undefined);
        return canceledResult;
      }
      claimed.worker = worker;
      const run = this.runLeased(worker, async (w) => {
      // Canceled while queued behind the worker's gate — the turn never touches pi.
      if (token.canceled) {
        earlyPrep?.abort();
        return canceledResult;
      }
      const startedAt = Date.now();
      if (input.persona) {
        // The role prompt is spawn-time state. A live child spawned with a
        // different one (the persona was edited) is stale: replace it rather
        // than serve the mail on yesterday's prompt. proc is nulled BEFORE the
        // dispose so the exit handler reads it as deliberate, not a crash.
        // A code persona's brief (which agent, where) rides the role prompt, so
        // editing the pin re-spawns the worker exactly like editing the prompt.
        // The same for a computer-control or browser pin: how to drive the
        // pinned Mac is spawn-time state too.
        w.personaPrompt = [
          input.persona.prompt,
          input.persona.harness ? codingDelegationInstructions(input.persona.harness) : '',
          input.persona.computer ? computerControlInstructions(input.persona.computer) : '',
          input.persona.browser ? browserControlInstructions(input.persona.browser, !!input.persona.computer) : ''
        ]
          .filter(Boolean)
          .join('\n\n');
        if (w.proc?.running && w.spawnedPersonaPrompt !== w.personaPrompt) {
          const stale = w.proc;
          w.proc = null;
          w.activeThreadId = null;
          w.currentModel = null;
          w.currentThinking = null;
          // quiet: dispose carries its own SIGKILL backstop; there is no second lever.
          void stale.dispose().catch(() => undefined);
        }
      }
      await this.ensureWorkerStarted(w);
      const ensureMs = Date.now() - startedAt;

      // First turn of a new chat — either a draft started here (no threadId) or a
      // session pre-created via createThread (Quick Chat) that hasn't been prompted.
      const isNewThread = !input.threadId || this.unnamedThreads.has(input.threadId);
      const threadId = input.threadId ? await this.ensureActive(w, input.threadId) : await this.newSession(w);
      // Bind whatever id the turn actually runs on: a fresh draft's new session,
      // or the adopted id ensureActive minted for a fileless pre-created thread.
      this.bindThread(threadId, w);
      // A private chat is marked on the turn that creates it, BEFORE that turn
      // runs, so every later turn on the thread reads the flag back from the
      // store. Refuse rather than proceed on a failed write: an unmarked
      // private chat would capture its second turn — and the first is gated by
      // `isPrivate` regardless. Mail turns carry the flag per delivery instead.
      if (isPrivate && !input.mail && !input.threadId) {
        await setChatPrivate(threadId).catch((e) => {
          degrade('pi.private', 'refused the turn rather than run a private chat it could not mark', e);
          throw new Error(`Could not mark this chat private: ${e instanceof Error ? e.message : String(e)}`);
        });
      }
      // The format is marked the same way, so later turns find their kind of
      // worker. Unlike privacy a failed write is survivable: the chat just
      // reads back as MDX and the user can switch it again.
      if (isNewThread && format === 'md' && !input.mail && !input.scheduled) {
        await setChatFormat(threadId, 'md').catch((e) =>
          degrade('pi.format', 'left a new Markdown chat marked as MDX', e)
        );
      }
      // A scheduled run arrives in a fresh session (no threadId), so there is no
      // thread model to restore and nothing to condense: the pin it carries (a
      // persona's or the task's own) applies like any other, and no pin means
      // the app default the worker spawned on.
      if (input.model) await this.applyModel(w, input.model);
      if (input.effort) await this.setThinking(w, input.effort);

      const turn = newTurnContext(threadId, turnId);
      turn.startedAt = startedAt;
      turn.ensureMs = ensureMs;
      turn.recall = earlyPrep?.recallTimings ?? {};
      turn.workerTimings = earlyPrep?.workerTimings ?? newWorkerTimings();
      // Autonomous scheduled run: run_command's manual-approval tier is rejected
      // (nobody is present to answer the card) — see handleExecBridgeRequest.
      // Mail deliveries inherit the same nobody-is-watching semantics, with one
      // carve-out flagged by isMail: coding_agent stays available (its cards go
      // to the assisted approval tiers, and a refusal reaches a persona that
      // can mail the user about it).
      turn.isScheduled = !!input.scheduled || !!input.mail;
      turn.isMail = !!input.mail;
      if (input.mail?.from === 'user' && !input.mail.external) turn.mailFromUser = true;
      turn.origin = input.mail ? { kind: 'mail' } : input.scheduled
        ? { kind: 'background' }
        : { kind: 'interactive', ...(input.originDeviceId ? { deviceId: input.originDeviceId } : {}) };
      // Private chat / mail conversation: the taint keeps every Recall capture
      // path shut from the first byte (the held-back user message included);
      // isPrivate is what buildMessage and the tool gate read.
      if (isPrivate) {
        turn.isPrivate = true;
        turn.memoryTainted = true;
      }
      // The mail bridge's authority: which conversation this delivery belongs
      // to, who may be mailed, and who the sender is — all read from the live
      // turn, never from the tool payload.
      if (input.mail) turn.mail = { conversationId: input.mail.conversationId, participants: input.mail.participants };
      // Inter-Stem external context: full memory to read, but nothing leaves
      // except the user-approved draft. Kept out of Recall too: content from
      // outside must not become "facts about the user" (what is learned from
      // them is extracted separately, tagged with their address:
      // interstem/contact-memory.ts).
      if (input.mail?.external) {
        turn.external = true;
        this.taintTurn(turn);
      }
      if (input.persona) turn.personaId = input.persona.id;
      if (input.persona?.harness) turn.personaHarness = input.persona.harness;
      if (input.persona?.recall === false || isPrivate) turn.noRecall = true;
      if (input.persona?.computer) turn.personaComputer = input.persona.computer;
      if (input.persona?.browser) turn.personaBrowser = input.persona.browser;
      // Run independent turn-setup reads concurrently (window app match,
      // Settings → Features, memorize:false roots, and the pre-prompt session
      // byte-offset snapshot for lazy exec-judge context).
      const [windowServersResolved, settingsForTurn, privateRoots] = await Promise.all([
        input.windowContext
          ? mcpServersForAppName(
              input.windowContext.app,
              input.windowContext.bundleId,
              input.persona?.mcpServers ?? null,
              input.windowContext.url ?? null
            )
              // quiet: without the match the model still gets the window, just no pointer to its app's server.
              .catch(() => [] as string[])
          : Promise.resolve(null),
        // quiet: readSettings answers coerced defaults rather than rejecting; a failure here leaves both tools off, with the "off for chats" refusal, which is the default anyway.
        readSettings().catch(() => null),
        // Folders connected memorize:false: if the assistant reads inside one this turn,
        // we suppress capturing its reply into Recall (see onPiEvent / isCaptureSuppressed).
        getPrivateRoots().catch((e) => {
          // readStore() answers an empty registry rather than throwing, so what
          // rejects here is canonicalizing a path. One folder that will not
          // resolve empties the whole list, and an empty list taints nothing:
          // every memorize:false folder read this turn goes into Recall.
          degrade('pi.capture', 'captured the turn with no folder marked private', e);
          return [] as string[];
        })
      ]);
      if (input.windowContext) {
        const servers = windowServersResolved ?? [];
        if (servers.length) this.windowServers.set(threadId, servers);
        else this.windowServers.delete(threadId);
        turn.windowServers = servers;
      } else {
        const kept = this.windowServers.get(threadId);
        if (kept) turn.windowServers = kept.filter((n) => !input.persona?.mcpServers || input.persona.mcpServers.includes(n));
      }
      // coding_agent / computer / browser: the persona's pins, or for a chat
      // run as no persona, Settings → Features.
      const chatFeatures = settingsForTurn?.chatFeatures ?? {
        coding: { allow: false, target: null },
        computer: { allow: false, target: null },
        browser: { allow: false, target: null }
      };
      const grantTurn = { persona: input.persona, unattended: turn.isScheduled === true };
      const coding = resolveCodingGrant(grantTurn, chatFeatures.coding);
      if (coding.ok) turn.codingGrant = coding.grant;
      else turn.codingRefusal = coding.refusal;
      const computer = resolveComputerGrant(grantTurn, chatFeatures.computer);
      if (computer.ok) turn.computerGrant = computer.grant;
      else turn.computerRefusal = computer.refusal;
      const browser = resolveBrowserGrant(grantTurn, chatFeatures.browser);
      if (browser.ok) turn.browserGrant = browser.grant;
      else turn.browserRefusal = browser.refusal;
      if (turn.external) {
        // The bridges refuse these regardless of what the persona is pinned to.
        delete turn.codingGrant;
        delete turn.computerGrant;
        delete turn.browserGrant;
        turn.codingRefusal = turn.computerRefusal = turn.browserRefusal = EXTERNAL_TOOL_REFUSAL;
      }
      // generate_image: one Settings switch for every kind of turn, on the
      // user's ChatGPT sign-in; a code persona is a relay and never gets it.
      const imageGen = await this.imageGenGrant(chatFeatures.images, !!turn.personaHarness);
      // The exec safety judge classifies commands relative to this request.
      // New interactive chats have no prior session file (and calling
      // resolveSessionFile on an unwritten session used to trigger a full
      // scanSessions() walk!). Existing interactive chats capture only the
      // pre-prompt byte offset of the append-only .jsonl file here (~0.05 ms)
      // and parse lazily if a guarded tool actually runs. Mail/scheduled turns
      // load in parallel with buildMessage so they never block pre-send.
      turn.userText = input.input;
      await this.attachJudgeContext(turn, threadId, input, isNewThread);
      turn.privateRoots = privateRoots;
      w.currentTurn = turn;
      w.skillsRevAtTurnStart = this.readSkillsRev();
      w.gate.claimTurn();

      // The prompt's resolved pictures, kept for the held-back user capture below.
      let promptImages: PiImageContent[] = [];
      try {
        // Gate native web search, service tier and turn context for THIS turn
        // in parallel (each writes its own file in this worker's gate dir).
        // All three fail the turn rather than degrading it: a stale file would
        // silently run on the previous turn's setting.
        await Promise.all([
          writeNativeSearchGate(input.webSearch ?? true, w.gateDir).catch((e) => {
            degrade('pi.gates', 'refused the turn rather than run it on the previous web-search setting', e);
            throw new Error(`Could not set this turn's web-search mode: ${e instanceof Error ? e.message : String(e)}`);
          }),
          writeServiceTierGate(input.serviceTier ?? null, w.gateDir).catch((e) => {
            degrade('pi.gates', 'refused the turn rather than run it on the previous service tier', e);
            throw new Error(`Could not set this turn's service tier: ${e instanceof Error ? e.message : String(e)}`);
          }),
          writeTurnContextGate(
            {
              mail: turn.isMail === true,
              scheduled: turn.isScheduled === true,
              coding: !!turn.codingGrant,
              codingChoose: turn.codingGrant?.kind === 'chat' && turn.codingGrant.target === null,
              codingRefusal: turn.codingRefusal ?? null,
              computer: !!turn.computerGrant,
              computerChoose: turn.computerGrant?.kind === 'chat' && turn.computerGrant.device === null,
              computerRefusal: turn.computerRefusal ?? null,
              browser: !!turn.browserGrant,
              browserChoose: turn.browserGrant?.kind === 'chat' && turn.browserGrant.device === null,
              browserRefusal: turn.browserRefusal ?? null,
              recall: input.persona?.recall !== false && !isPrivate,
              relay: !!turn.personaHarness,
              external: turn.external === true,
              contact: turn.external ? input.mail?.external?.address ?? null : null,
              imageGen: imageGen.ok && !turn.external,
              imageGenRefusal: imageGen.ok ? null : imageGen.refusal,
              mcpServers: input.persona?.mcpServers ?? null,
              directMcp: turn.external || turn.personaHarness ? [] : (turn.windowServers ?? [])
            },
            w.gateDir
          ).catch((e) => {
            degrade('pi.gates', "refused the turn rather than run it on the previous turn's context kind", e);
            throw new Error(`Could not set this turn's context: ${e instanceof Error ? e.message : String(e)}`);
          })
        ]);

        const buildStart = Date.now();
        const { message, images } = await this.buildMessage(input, threadId, turn, turnId, w, {
          isNewThread,
          earlyNewChatPrep: earlyPrep ?? undefined
        });
        promptImages = images;
        turn.buildMs = Date.now() - buildStart;
        // Canceled while the prompt was being prepared (gates, recall build) —
        // abandon before pi sees anything. finishTurn drops the claim taken above.
        if (token.canceled) {
          earlyPrep?.abort();
          this.finishTurn(w);
          return canceledResult;
        }
        // Anchor "send" at the write itself so send→firstToken is independent of how
        // pi acks the prompt command. The pre-first-event wait is attributed to no
        // phase bucket (it's TTFT, not thinking) — see advancePhase.
        turn.promptSentAt = Date.now();
        turn.lastEventAt = turn.promptSentAt;
        await this.sendPrompt(w, message, images);
      } catch (e) {
        earlyPrep?.abort();
        this.finishTurn(w);
        throw e;
      }

      // Persist a title for a brand-new chat. pi never auto-names sessions, so
      // without this the session_info `name` stays empty and the sidebar reverts
      // to "New chat" the moment the backend lists the thread (on restart, refresh,
      // or a folder move) — replacing the renderer's optimistic first-message title.
      this.unnamedThreads.delete(threadId);
      if (isNewThread) {
        const name = autoTitle(input.input);
        // quiet: the sidebar falls back to "New chat" until something writes a
        // name, and the step-0 schedule started just below is what writes one —
        // this title is the placeholder the naming pass replaces anyway.
        if (name) await w.proc!.request({ type: 'set_session_name', name }).catch(() => undefined);
        // …and start the thread at the top of the naming schedule, so the model
        // written name is due once this turn settles. Step 0 is what marks the
        // thread as never-named; without it a new thread would be taken for one
        // that predates the schedule and re-checked instead of named.
        // quiet: a thread with no record joins at PRE_EXISTING_STEP instead —
        // due for a re-check rather than an opening naming (chats/subject.ts).
        // It costs this chat its first model-written name, not its naming.
        void setNaming(threadId, { step: 0, since: 0 }).catch(() => undefined);
      }

      if (isRecallEnabled() && !input.scheduled && !input.mail?.external && (!input.mail || input.mail.from === 'user')) {
        // Deferred, not captured: at prompt time the turn's memorize:false
        // verdict is unknowable (the taint is only set once the assistant reads
        // a private folder). The message is flushed by flushPendingUserCapture
        // on the first unsuppressed capture event, or at settleTurn — so a
        // suppressed turn's prompt never touches the recall DB at all.
        //
        // A scheduled run's prompt is excluded on purpose: it would land in the
        // messages table as role 'user', and the distiller treats cited user
        // messages as the user's own words (0.9 confidence, supersede
        // authority). Task prompts can be model-authored without approval, so
        // they must never impersonate the user in recall. The run's assistant
        // reply is still captured normally.
        //
        // A mail delivery's prompt is the delivered mail body, and only the
        // user's own mail may speak as the user: a persona-authored delivery
        // (a driver's directive to a spoke, a spoke's report back) captured as
        // role 'user' gets distilled into "The user wants/did ..." facts. So
        // persona-authored deliveries skip the user capture entirely; their
        // assistant replies are still captured normally.
        //
        // Attached pictures ride along under the same gates: once the message
        // is captured they are described into recall (captureUserImages), so a
        // chat whose point was a photo can still be found by what it showed.
        turn.pendingUserCapture = {
          text: input.input,
          cwd: this.options.workspaceRoot,
          ...(promptImages.length
            ? { images: promptImages.slice(0, MAX_DESCRIBED_IMAGES).map(({ data, mimeType }) => ({ data, mimeType })) }
            : {})
        };
      }
      return { threadId, turnId };
      });
      run.catch((e) => {
        // Only reachable when the cancel already answered the RPC — otherwise
        // the race below surfaces this same rejection to the caller.
        if (token.canceled) {
          log('pi', 'canceled start failed while unwinding', {
            turnId,
            error: e instanceof Error ? e.message : String(e)
          });
        }
      });
      return await Promise.race([run, canceledAnswer]);
    } finally {
      this.pendingStarts.delete(turnId);
    }
  }

  /**
   * Hand the prompt to pi — and survive pi disagreeing about whether it is idle.
   *
   * The foreground gate (claimTurn → agent_settled) is what normally guarantees pi
   * is free by the time we get here, and it is right on every path we control. It
   * is not the whole truth, though: pi refuses a prompt while its OWN
   * `session.isStreaming` is set, which covers post-run work the gate can only
   * learn about through an event — and an event that never arrives (or arrives
   * before pi is really done) leaves the gate open over a busy pi. The result was
   * a dead-end error in the composer for a message pi had not even looked at, on
   * a thread the user could send to again seconds later.
   *
   * So the rejection is treated as what it is — a "not yet", not a failure. pi's
   * own `get_state` is polled until it reports itself idle, and the prompt goes
   * once more. Re-sending is safe precisely because this rejection happens in
   * pi's preflight: nothing was queued, appended, or sent to a provider, so there
   * is no half-delivered message to duplicate.
   *
   * It is also the only place this ever gets recorded. The stall left no trace in
   * stem.log at all — the throw went straight to the renderer — so the log line
   * below is how a recurrence gets a duration attached to it.
   */
  private async sendPrompt(worker: PiWorker, message: string, images: PiImageContent[]): Promise<void> {
    const command = { type: 'prompt', message, images: images.length ? images : undefined };
    let res = await worker.proc!.request(command);
    if (!res.success && isBusyRejection(res.error)) {
      const waitedFrom = Date.now();
      const idle = await this.waitForPiIdle(worker);
      log('pi', 'pi was still busy after the turn gate opened', {
        worker: worker.id,
        waitedMs: Date.now() - waitedFrom,
        idle
      });
      if (idle) res = await worker.proc!.request(command);
    }
    if (!res.success) throw new Error(res.error ?? 'pi rejected the prompt.');
  }

  /**
   * Poll pi until it reports no run in flight. Deliberately polled rather than
   * waiting on `agent_settled`: a missing settle event is the very thing this
   * recovers from, so waiting for one would hang on exactly the case that matters.
   * Returns false on timeout, leaving the original rejection to surface.
   */
  private async waitForPiIdle(worker: PiWorker, timeoutMs = PI_IDLE_WAIT_MS): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // quiet: null lands on the same `return false` as an unsuccessful reply,
      // which is this function's documented answer — and false leaves the
      // prompt's original rejection to surface from sendPrompt.
      const state = await worker.proc?.request({ type: 'get_state' }, 10_000).catch(() => null);
      if (!state?.success) return false;
      if (!(state.data as { isStreaming?: boolean } | undefined)?.isStreaming) return true;
      await new Promise((resolve) => setTimeout(resolve, PI_IDLE_POLL_MS));
    }
    return false;
  }

  async interruptTurn(turnId: string, reason?: string): Promise<void> {
    // A start still in flight for this id owns the cancellation: its token knows
    // whether the prompt is already out (abort pi) or not yet (abandon the start
    // before it touches pi at all). Checked before the live-turn match because
    // the turn can be live while its start RPC has not returned.
    const pending = this.pendingStarts.get(turnId);
    log('pi.interrupt', 'turn interruption requested', {
      turnId,
      reason: reason ?? 'unspecified',
      pendingStart: !!pending,
      live: this.workers.some((w) => w.proc && w.currentTurn?.turnId === turnId)
    });
    if (pending) {
      pending.cancel();
      return;
    }
    const live = this.workers.find((w) => w.proc && w.currentTurn?.turnId === turnId);
    if (live) {
      this.abortLiveTurn(live, live.currentTurn!, reason);
      return;
    }
    // Neither live nor starting. Either the start RPC hasn't arrived yet (Stop
    // and Send are separate HTTP requests, so ordering isn't guaranteed) — latch
    // the id for startTurn to consume — or this is a stale cancellation. In
    // particular, the scheduler's timeout cleanup must never abort a newer
    // interactive turn if its original turn settled unobserved; a stale latch is
    // harmless instead (turn ids are never reused) and ages out of the cap.
    this.preStartCancels.add(turnId);
    while (this.preStartCancels.size > PRE_START_CANCEL_CAP) {
      const oldest = this.preStartCancels.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.preStartCancels.delete(oldest);
    }
  }

  /**
   * Abort whatever turn this thread is streaming, without its id: a practice
   * run the user took over stops dead (startup/record-skills.ts). False when
   * nothing is streaming there.
   */
  interruptThread(threadId: string, reason?: string): boolean {
    const live = this.workers.find((w) => w.proc && w.currentTurn?.threadId === threadId);
    if (!live) return false;
    log('pi.interrupt', 'thread interruption requested', { threadId, turnId: live.currentTurn!.turnId, reason: reason ?? 'unspecified' });
    this.abortLiveTurn(live, live.currentTurn!, reason);
    return true;
  }

  /**
   * A mail that arrived for a persona mid-turn (a lead's correction to the
   * agent it briefed seconds ago): give it to the live turn instead of
   * queueing a whole new turn behind it. On 2026-10-10 a lead's matching fix,
   * sent 25 s after the brief, reached the agent six minutes later — after the
   * agent had finished the job without it.
   *
   * pi's `steer` is only handed over while a tool is executing: pi then reads
   * it after the tools and before the next model call, inside the same run.
   * Sent in the gap after the model's final answer, it would instead start a
   * continuation after agent_end, which this turn's bookkeeping never sees.
   * So a steer arriving while the model is thinking or writing waits on the
   * turn for its next tool start, and one still unsent or unread when the turn
   * ends is cleared from pi's queue at settle (settleTurn) and reported unread.
   */
  async steerTurn(turnId: string, message: string): Promise<string | null> {
    const worker = this.workers.find((w) => w.proc && w.currentTurn?.turnId === turnId);
    const turn = worker?.currentTurn;
    if (!worker || !turn || turn.aborted || turn.abortRequested) return null;
    const id = randomUUID();
    const steer = { id, message: `<!--stem:steer id="${id}"-->\n${message}`, sent: false };
    this.steersRead.set(id, false);
    while (this.steersRead.size > PRE_START_CANCEL_CAP) {
      const oldest = this.steersRead.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.steersRead.delete(oldest);
    }
    (turn.steers ??= []).push(steer);
    if ((turn.toolsRunning ?? 0) > 0) this.sendSteer(worker, turn, steer);
    return id;
  }

  steerConsumed(steerId: string): boolean {
    const read = this.steersRead.get(steerId) === true;
    this.steersRead.delete(steerId);
    return read;
  }

  /** Hand one held steer to pi, if its turn is still the live one. */
  private sendSteer(worker: PiWorker, turn: TurnContext, steer: { message: string; sent: boolean }): void {
    if (steer.sent || worker.currentTurn !== turn || !worker.proc) return;
    steer.sent = true;
    // Fire-and-forget: a refusal leaves the steer unread, and settle-time
    // reporting already turns "unread" into an ordinary delivery.
    worker.proc.request({ type: 'steer', message: steer.message }, 10_000).catch((error) => {
      degrade('pi.steer', 'queued a mid-turn mail for the next turn instead', error);
    });
  }

  /**
   * pi started a run with no Stem turn behind it — an extension continuation
   * after the last turn settled (the web-access extension's background fetch
   * landing is the one seen live). Nothing else watches it: the delivery or
   * chat turn that owned this thread is over. Announced as `thread/lateRun`
   * so an owner can decide its fate (the mail router stops it on a stopped
   * conversation); its end and final answer go out at agent_settled.
   */
  private beginLateRun(worker: PiWorker): void {
    const threadId = worker.activeThreadId;
    if (!threadId) return;
    const last = worker.lastSettledTurn?.threadId === threadId ? worker.lastSettledTurn : null;
    worker.lateRun = { threadId, turnId: last?.turnId ?? '', mail: last?.isMail === true, text: '' };
    log('pi', 'run started after its turn settled', { threadId, turnId: last?.turnId ?? null, mail: last?.isMail === true });
    this.emitEvent('thread/lateRun', { threadId, turnId: last?.turnId ?? '', mail: last?.isMail === true });
  }

  /**
   * The late run is over (agent_settled): `thread/lateRunSettled` carries its
   * final answer — empty when it wrote none or was aborted — so the mail
   * router can deliver it as a labeled late reply instead of it living only
   * in the session file.
   */
  private settleLateRun(worker: PiWorker, aborted: boolean): void {
    const late = worker.lateRun;
    if (!late) return;
    worker.lateRun = null;
    const stopped = aborted || late.aborted === true;
    log('pi', 'late run settled', { threadId: late.threadId, aborted: stopped, wrote: !!late.text });
    this.emitEvent('thread/lateRunSettled', {
      threadId: late.threadId,
      turnId: late.turnId,
      mail: late.mail,
      text: stopped ? '' : late.text,
      ...(stopped ? { aborted: true } : {})
    });
  }

  abortLateRun(threadId: string): boolean {
    const worker = this.workers.find((w) => w.proc && !w.currentTurn && w.lateRun?.threadId === threadId);
    if (!worker?.lateRun) return false;
    worker.lateRun.aborted = true;
    log('pi.interrupt', 'late run abort requested', { threadId });
    this.execBridge?.abortThread(threadId);
    this.harnessBridge?.abortThread(threadId, 'The conversation was stopped.');
    this.computerBridge?.endThread(threadId, 'The turn was stopped.');
    this.browserBridge?.endThread(threadId, 'The turn was stopped.');
    worker.proc?.send({ type: 'abort' });
    return true;
  }

  /** Abort the streaming turn: pi's abort reaches the extension tool, but the
   * actual child process of any command it is running lives in main — stop both. */
  /**
   * An unattended run reached the safety check's escalation point: mark the
   * turn parked and stop it, so the mail router or the scheduler holds it for
   * the user's Allow/Deny instead of reading the stop as a failure. The tool
   * result still goes back first — it tells the model to end its turn — and
   * the abort is what makes sure it does. True when the turn was parked.
   */
  private parkTurn(
    worker: PiWorker,
    turn: TurnContext | null | undefined,
    result: { ok: boolean; park?: ParkRequest }
  ): boolean {
    if (!turn || result.ok || !result.park || !turn.isScheduled || turn.parked) return false;
    turn.parked = result.park;
    // After the response is on its way: aborting first would race the reply.
    setImmediate(() => this.abortLiveTurn(worker, turn, 'parked for the user\'s approval'));
    return true;
  }

  private abortLiveTurn(worker: PiWorker, turn: TurnContext, reason?: string): void {
    turn.aborted = true;
    turn.abortRequested = true;
    this.execBridge?.abortThread(turn.threadId);
    this.harnessBridge?.abortThread(turn.threadId, reason);
    this.computerBridge?.endThread(turn.threadId, 'The turn was stopped.');
    this.browserBridge?.endThread(turn.threadId, 'The turn was stopped.');
    worker.proc?.send({ type: 'abort' });
  }

  async listModels(): Promise<ModelSummary[]> {
    await this.maybeRefreshLocalModels();
    // Any live worker can answer — the catalog is process-wide, not per-session,
    // and asking a busy worker is fine (get_available_models is a read).
    let worker = this.anyRunningWorker();
    if (!worker) {
      worker = this.primaryWorker();
      await this.ensureWorkerStarted(worker);
    }
    const res = await worker.proc!.request({ type: 'get_available_models' });
    const models = ((res.data as { models?: PiModel[] } | undefined)?.models ?? []).filter(Boolean);
    const providers = await this.authProviders();
    const visible = providers.size ? models.filter((m) => providers.has(m.provider)) : models;
    const def = await this.resolveDefaultModel();
    const localProviders = (await readSettings()).localProviders;
    return visible.map((m) => {
      const id = `${m.provider}/${m.id}`;
      const efforts = effortsFor(m);
      return {
        id,
        displayName: m.name ?? m.id,
        description: m.provider,
        provider: m.provider,
        providerName: localProviders[m.provider as keyof typeof localProviders]?.name ?? providerName(m.provider),
        supportedEfforts: efforts,
        defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0] ?? 'medium',
        serviceTiers: serviceTiersFor(m),
        isDefault: m.provider === def.provider && m.id === def.modelId,
        ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
        ...(Array.isArray(m.input) ? { input: m.input } : {})
      };
    });
  }

  isInternalThread(_threadId: string): boolean {
    // complete() runs in a separate ephemeral process, so the foreground stream
    // never carries internal threads — nothing to suppress.
    return false;
  }

  /**
   * Whether a turn is streaming right now. Callers that need to restart the
   * process to apply a config change (models.json, web-search.json — pi reads
   * both only at spawn) use this to avoid killing a reply in progress.
   */
  isTurnRunning(): boolean {
    return this.workers.some((w) => w.currentTurn);
  }

  /**
   * Which format a turn runs in, which picks the kind of worker it lands on.
   * Mail and scheduled runs are read in the Inbox, which renders MDX. An
   * existing chat runs in its stored format and the input's own is ignored; a
   * turn that creates a chat (including Quick Chat's pre-created, still
   * unprompted session) uses the format it asks for.
   */
  private async resolveTurnFormat(input: StartTurnInput): Promise<ChatFormat> {
    if (input.mail || input.scheduled) return 'mdx';
    if (input.threadId && !this.unnamedThreads.has(input.threadId)) return this.storedFormat(input.threadId);
    return input.format === 'md' ? 'md' : 'mdx';
  }

  /** A chat's stored format; an unreadable store reads as MDX, the default every chat had before. */
  private storedFormat(threadId: string): Promise<ChatFormat> {
    return getChatFormat(threadId).catch((e) => {
      degrade('pi.format', 'ran a chat as MDX because the chat store could not be read', e);
      return 'mdx' as const;
    });
  }

  /**
   * Whether this start is a private turn (see StartTurnInput.private). A mail
   * delivery says so itself — its hidden run thread is not in the chat store,
   * and only the router (a server-side caller) can set `mail`. A turn on an
   * existing chat is private iff the chat was marked at creation; the input's
   * own flag is ignored there, so a client cannot make a memory-bearing chat
   * suddenly private or vice versa. A turn that creates a chat is private when
   * it asks to be — startTurn then marks the new thread before running it.
   */
  private async isPrivateTurn(input: StartTurnInput): Promise<boolean> {
    if (input.mail) return input.private === true;
    if (input.threadId) {
      return isChatPrivate(input.threadId).catch((e) => {
        // readStore already answers an empty store for a missing file; what
        // rejects is a corrupt one. Treat the chat as private: capturing a
        // private chat is the failure the flag exists to prevent, while one
        // uncaptured turn of an ordinary chat costs nothing durable.
        degrade('pi.private', 'ran the turn as private because the chat store could not be read', e);
        return true;
      });
    }
    return input.private === true;
  }

  /**
   * True when the active turn read inside a memorize:false connected folder, so its
   * assistant reply must be kept out of Recall. The `item/completed` agentMessage is
   * emitted before agent_end clears currentTurn, so the flag is still live at capture.
   */
  isCaptureSuppressed(threadId: string): boolean {
    return this.turnWorker(threadId)?.currentTurn?.memoryTainted === true;
  }

  /**
   * True when the active turn called a web-access tool, so its assistant reply
   * may restate untrusted public-web content. Read at the same point as
   * isCaptureSuppressed (the `item/completed` agentMessage precedes agent_end),
   * and recorded as the `web` flag on captured messages rather than suppressing
   * them — see TurnContext.webTainted.
   */
  isWebTainted(threadId: string): boolean {
    return this.turnWorker(threadId)?.currentTurn?.webTainted === true;
  }

  /**
   * Capture the live turn's held-back user message (see pendingUserCapture) —
   * called by main just before it captures assistant material for the thread,
   * which keeps the user message's row id below its reply's. No-op when there
   * is nothing pending, the thread doesn't match, or the turn is tainted.
   */
  flushPendingUserCapture(threadId: string): void {
    const turn = this.turnWorker(threadId)?.currentTurn ?? null;
    if (!turn || turn.threadId !== threadId || turn.memoryTainted) return;
    const pending = turn.pendingUserCapture;
    if (!pending) return;
    turn.pendingUserCapture = undefined;
    try {
      captureUserMessage({ threadId: turn.threadId, turnId: turn.turnId, text: pending.text, cwd: pending.cwd });
    } catch (e) {
      // Non-fatal for the live turn, which is already streaming — but the prompt
      // never reaches Recall, and its reply is captured without it.
      degrade('pi.capture', 'dropped one user message from Recall', e);
    }
    this.describeCapturedImages(turn, pending);
  }

  /**
   * Describe the pictures of a just-captured user message into Recall, off the
   * turn's path: a memory-model call that may take seconds, and whose failure
   * only costs findability (captureUserImages never rejects). Called only where
   * the user message itself was captured, so the private/taint/recall gates
   * that kept the text out keep the pictures out too.
   */
  private describeCapturedImages(
    turn: Pick<TurnContext, 'threadId' | 'turnId' | 'isPrivate' | 'memoryTainted'>,
    pending: NonNullable<TurnContext['pendingUserCapture']>
  ): void {
    if (!pending.images?.length || turn.isPrivate || turn.memoryTainted || !isRecallEnabled()) return;
    const llm: LlmClient = {
      complete: async (prompt, images) =>
        this.complete(prompt, { ...(await memoryRunOf((s) => s.memory.model)), images })
    };
    void captureUserImages(
      {
        threadId: turn.threadId,
        turnId: turn.turnId,
        text: pending.text,
        cwd: pending.cwd,
        ts: Math.floor(Date.now() / 1000),
        images: pending.images
      },
      llm
    );
  }

  /**
   * The newest retained turn on `threadId` (or on any thread when omitted), for
   * authoring a skill after the fact. Returns null once the turn has aged out of
   * the ring — deliberately: a `/learn` aimed at a turn nobody remembers should
   * say so rather than invent a procedure from the thread text alone.
   */
  recentTurnTrace(threadId?: string): SettledTurnTrace | null {
    for (let i = this.recentTurns.length - 1; i >= 0; i -= 1) {
      const turn = this.recentTurns[i];
      if (!threadId || turn.threadId === threadId) return turn;
    }
    return null;
  }

  /**
   * Keep this turn out of memory because it touched a memorize:false folder, and
   * record that durably. The flag on the turn dies with it; `/learn` reads the
   * chat back from its session file much later, when the folder that tainted it
   * may have been renamed, switched, or disconnected, so it cannot work the
   * answer out again from the folder list. A private chat's turns need no
   * record — the thread itself is marked — and set the flag directly.
   */
  private taintTurn(turn: TurnContext): void {
    if (turn.memoryTainted) return;
    turn.memoryTainted = true;
    void markTurnTainted(turn.threadId, turn.turnId).catch((e) =>
      degrade('pi.capture', 'could not record a turn that read a folder Stem may not memorise', e)
    );
  }

  /**
   * `/learn`'s evidence: every turn of the thread's saved conversation, tool
   * arguments whole (skills/thread-evidence.ts). Null when the thread has no
   * session file yet.
   *
   * A turn is tainted when the runtime recorded it so while it ran (taintTurn,
   * plus the ring for a write still in flight). For turns from before that
   * record existed, the same signals are worked out again against today's
   * folders — a read inside a memorize:false folder, a document Recall injected
   * from one — which misses a folder disconnected or renamed since. Any read that
   * fails throws: an unreadable record never counts as "nothing private".
   */
  /**
   * Attach the turn's safety-judge context without blocking pre-send on reading
   * multi-megabyte session transcripts:
   * - Brand-new interactive chat: no prior session exists on disk yet — build
   *   synchronously in 0 ms (avoiding a resolveSessionFile → scanSessions walk!).
   * - Existing interactive chat: record only the pre-prompt byte length of the
   *   append-only `.jsonl` file (~0.05 ms) and read/parse `0..maxBytes` lazily
   *   on the first guarded tool call (`resolveTurnJudge`), preserving the exact
   *   pre-prompt snapshot even after `sendPrompt` appends new lines.
   * - Mail / scheduled turn: start `judgeContextFor` in parallel with
   *   `buildMessage` so it never adds pre-send wall time while still reading
   *   the entry-time mail store snapshot.
   */
  private async attachJudgeContext(
    turn: TurnContext,
    threadId: string,
    input: StartTurnInput,
    isNewThread: boolean
  ): Promise<void> {
    if (!input.mail && !input.scheduled) {
      if (isNewThread) {
        turn.judge = { userWords: capUserWords([input.input]), actions: [], reply: input.input };
        return;
      }
      const fallback = (): JudgeContext => ({
        userWords: capUserWords([input.input]),
        actions: [],
        reply: input.input
      });
      const cached = this.sessionFiles.get(threadId);
      const file = cached && (await this.fileExists(cached))
        ? cached
        : await this.resolveSessionFile(threadId).catch((e) => {
            degrade('exec.judge', 'judged this turn without the earlier conversation', e);
            return null;
          });
      if (!file) {
        turn.judge = fallback();
        return;
      }
      let snapBytes: number | null = null;
      try {
        snapBytes = (await stat(file)).size;
      } catch (e) {
        degrade('exec.judge', 'judged this turn without the earlier conversation', e);
        turn.judge = fallback();
        return;
      }
      let pending: Promise<JudgeContext> | null = null;
      turn.judgeLoader = () => {
        pending ??= (async () => {
          try {
            const raw = await readFilePrefix(file, snapBytes!);
            const parsed = parseJudgeSession(raw, { cleanUser: (content) => this.contentToParts(content).text });
            return {
              userWords: capUserWords([...parsed.userWords, input.input]),
              actions: capActions(parsed.actions),
              reply: input.input
            };
          } catch (e) {
            degrade('exec.judge', 'judged this turn without the earlier conversation', e);
            return fallback();
          }
        })();
        return pending;
      };
      return;
    }
    const eager = this.judgeContextFor(threadId, input).catch((e) => {
      degrade('exec.judge', 'judged this turn without the earlier conversation', e);
      return { userWords: [], actions: [] };
    });
    turn.judgeLoader = () => eager;
  }

  /** Materialize `turn.judge` on demand (and cache it on the live turn for subsequent tool calls). */
  private async resolveTurnJudge(turn: TurnContext): Promise<JudgeContext | undefined> {
    if (turn.judge) return turn.judge;
    if (!turn.judgeLoader) return undefined;
    const loaded = await turn.judgeLoader();
    turn.judge = loaded;
    turn.judgeLoader = undefined;
    return loaded;
  }

  /**
   * The user's own words and the agent's commands the safety judge reads for a
   * turn starting now (exec/judge-context.ts). A chat: its session file, plus
   * the message starting this turn (pi has not written it yet). A mail
   * delivery: the conversation's user-authored mails from the mail store —
   * never the delivery body, which is often another persona's brief — and the
   * commands of every persona thread in it. A scheduled run: the words in the
   * thread the task was scheduled from; its own prompt was written by an agent.
   */
  private async judgeContextFor(threadId: string, input: StartTurnInput): Promise<JudgeContext> {
    const words: string[] = [];
    const actions: JudgeAction[] = [];
    const readSession = async (tid: string, opts: { words: boolean; actions: boolean }): Promise<void> => {
      const file = await this.resolveSessionFile(tid);
      if (!file) return;
      const parsed = parseJudgeSession(
        await readFile(file, 'utf8'),
        opts.words ? { cleanUser: (content) => this.contentToParts(content).text } : {}
      );
      if (opts.words) words.push(...parsed.userWords);
      if (opts.actions) actions.push(...parsed.actions);
    };
    const conversationWords = async (conversationId: string, withActions: boolean): Promise<void> => {
      const mail = await readMail();
      const conversation = mail.conversations.find((c) => c.id === conversationId);
      words.push(
        ...mail.items
          .filter((i) => i.conversationId === conversationId && i.from === 'user')
          .sort((a, b) => a.at - b.at)
          .map((i) => i.body)
      );
      if (withActions && conversation) {
        for (const tid of Object.values(conversation.sessions)) await readSession(tid, { words: false, actions: true });
      }
    };
    let reply: string | undefined;
    if (input.mail) {
      await conversationWords(input.mail.conversationId, true);
      // The delivery is the user's own mail: the newest of theirs is it.
      if (input.mail.from === 'user') reply = words.at(-1);
    } else if (input.scheduled) {
      const origin = this.taskBridge?.originThread(input.scheduled.taskId) ?? null;
      if (origin) {
        const mail = await readMail();
        const conversation = mail.conversations.find((c) => Object.values(c.sessions).includes(origin));
        if (conversation) await conversationWords(conversation.id, false);
        else await readSession(origin, { words: true, actions: false });
      }
      // A run resumed after an approval continues its own thread.
      await readSession(threadId, { words: false, actions: true });
    } else {
      await readSession(threadId, { words: true, actions: true });
      words.push(input.input);
      reply = input.input;
    }
    return { userWords: capUserWords(words), actions: capActions(actions), ...(reply ? { reply } : {}) };
  }

  async learnEvidence(threadId: string): Promise<LearnTurn[] | null> {
    const file = await this.resolveSessionFile(threadId);
    if (!file) return null;
    const [text, roots, labels, recorded] = await Promise.all([
      readFile(file, 'utf8'),
      getPrivateRoots(),
      getPrivateFolderLabels(),
      taintedTurns(threadId)
    ]);
    const tainted = new Set(recorded);
    for (const t of this.recentTurns) if (t.threadId === threadId && t.memoryTainted) tainted.add(t.turnId);
    return parseThreadEvidence(text, {
      cleanUser: (content) => this.contentToParts(content).text,
      turnIdOf: (content) => this.runtimeIdentity(content),
      isPrivatePath: (path) => roots.length > 0 && pathInsideAny(path, roots, this.options.workspaceRoot),
      privateFolderLabels: labels,
      taintedTurnIds: tainted
    });
  }

  /**
   * The skill picker for a turn (skills/pick.ts): one short call on the
   * quick-tasks model, ahead of the memory passes in the complete queue. The
   * deadline counts the wait for a slot too; past it the cross-encoder cut
   * stands alone.
   */
  // The picker's answers by run and exact prompt (recall/result-memo.ts): a
  // turn whose draft already asked gets that same answer instead of a second
  // call. Only answers are kept; a timeout or error is asked again.
  private readonly pickAnswers = createResultMemo<string>({ max: 100, ttlMs: 10 * 60_000 });

  private skillPicker(signal?: AbortSignal): SkillPicker {
    return completionSkillPicker(
      async (prompt) => {
        if (signal?.aborted) throw new Error('skill picker: aborted');
        const run = await backgroundRunOf('skillPick', () => ({ model: null, effort: null }));
        if (signal?.aborted) throw new Error('skill picker: aborted');
        return this.pickAnswers.get(memoKey(run.model, run.effort, prompt), () => this.askSkillPicker(prompt, run, signal));
      },
      (error) => {
        if (signal?.aborted) return;
        degrade('skills.pick', 'chose skills with the cross-encoder alone', error);
      }
    );
  }

  private async askSkillPicker(
    prompt: string,
    run: Awaited<ReturnType<typeof backgroundRunOf>>,
    signal?: AbortSignal
  ): Promise<string> {
    if (signal?.aborted) throw new Error('skill picker: aborted');
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${SKILL_PICK_DEADLINE_MS} ms`)), SKILL_PICK_DEADLINE_MS);
      if (signal) {
        onAbort = () => reject(new Error('skill picker: aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([
        this.complete(prompt, { ...run, timeoutMs: SKILL_PICK_DEADLINE_MS, priority: true }),
        deadline
      ]);
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * One-shot prompt → completion on a warm `--no-session` pi worker (cold
   * fallback when the worker is busy). Backs the LlmClient seam (Recall) and
   * the exec safety judge; isolated from the user's active chat.
   */
  async complete(
    prompt: string,
    opts?: {
      model?: string | null;
      effort?: string | null;
      timeoutMs?: number;
      priority?: boolean;
      images?: Array<{ data: string; mimeType: string }>;
    }
  ): Promise<string> {
    // Cap concurrent completes; priority (exec judge) skips ahead of distill.
    await this.acquireCompleteSlot(opts?.priority === true);
    try {
      return await this.completeNow(prompt, opts);
    } finally {
      this.releaseCompleteSlot();
    }
  }

  private acquireCompleteSlot(priority: boolean): Promise<void> {
    if (this.completeActive < PiRuntime.MAX_COMPLETE_PROCS) {
      this.completeActive += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      insertCompleteWaiter(this.completeWaiters, { priority, resolve });
    });
  }

  private releaseCompleteSlot(): void {
    const next = this.completeWaiters.shift();
    if (next) next.resolve();
    else this.completeActive -= 1;
  }

  private async completeNow(
    prompt: string,
    opts?: {
      model?: string | null;
      effort?: string | null;
      timeoutMs?: number;
      priority?: boolean;
      images?: Array<{ data: string; mimeType: string }>;
    }
  ): Promise<string> {
    const timeoutMs = opts?.timeoutMs ?? 120_000;
    const images = opts?.images;
    const pi = await resolvePi();
    if (!pi) throw new Error('The pi backend could not be located.');
    await this.ensurePiHome();
    const { provider, modelId } = opts?.model
      ? this.parseModel(opts.model)
      : await this.resolveDefaultModel();
    const effort = opts?.effort ?? null;

    const preferredSlot = opts?.priority === true
      ? (this.priorityCompleteSlot.reusable && !this.priorityCompleteSlot.busy
          ? this.priorityCompleteSlot
          : this.completeSlot.reusable && !this.completeSlot.busy
            ? this.completeSlot
            : null)
      : (this.completeSlot.reusable && !this.completeSlot.busy ? this.completeSlot : null);

    // Prefer a warm worker when idle: background passes use `completeSlot`,
    // while interactive `priority: true` calls (skillPick, exec judge) have
    // their own `priorityCompleteSlot` so distill never forces a cold pi spawn
    // or model thrashing.
    if (preferredSlot) {
      return await this.runOnCompleteSlot(preferredSlot, pi, prompt, provider, modelId, timeoutMs, effort, images);
    }

    return await this.completeCold(pi, prompt, provider, modelId, timeoutMs, effort, images);
  }

  private async runOnCompleteSlot(
    slot: CompleteWorkerSlot,
    pi: PiInvocation,
    prompt: string,
    provider: string,
    modelId: string,
    timeoutMs: number,
    effort: string | null,
    images?: Array<{ data: string; mimeType: string }>
  ): Promise<string> {
    slot.busy = true;
      let succeeded = false;
      try {
        const worker = await this.ensureCompleteSlot(slot, provider, modelId);
        if (slot.dirty) {
          try {
            await resetCompleteConversation(worker);
          } catch (e) {
            // Correctness over warmth. A worker we cannot clear would feed the
            // last prompt into this one, so retire it and stop warm-starting —
            // that is exactly the throwaway-per-call behaviour this replaced.
            slot.reusable = false;
            await this.disposeCompleteSlot(slot);
            log('pi.complete', 'complete worker will not reset — falling back to cold spawns', {
              slot: slot.label,
              error: e instanceof Error ? e.message : String(e)
            });
            return await this.completeCold(pi, prompt, provider, modelId, timeoutMs, effort, images);
          }
          slot.dirty = false;
          // new_session drops the model selection along with the conversation,
          // and the thinking level rides on the same session.
          slot.modelKey = null;
          slot.thinking = null;
        }
        slot.modelKey = await ensureCompleteModel(worker, provider, modelId, slot.modelKey);
        slot.thinking = await ensureCompleteThinking(worker, effort, slot.thinking);
        slot.dirty = true;
        const answer = await promptComplete(worker, prompt, timeoutMs, ({ timeoutMs: ms }) => {
          log('pi.complete', 'one-shot completion timed out', { timeoutMs: ms, provider, model: modelId });
        }, images);
        succeeded = true;
        return answer;
      } catch (e) {
        // Retire the worker whatever went wrong. A timeout or a rejected prompt
        // leaves pi mid-turn on a process we cannot clear, and prompting it
        // again just collects "Agent is already processing" from then on — one
        // slow judge would otherwise put an approval card in front of every
        // command until the app restarted.
        const died = !slot.worker?.running;
        await this.disposeCompleteSlot(slot);
        log('pi.complete', 'warm worker failed — retired', {
          slot: slot.label,
          error: e instanceof Error ? e.message : String(e),
          died
        });
        // Only pay a second cold start when the worker never came up; a call
        // that already burned its whole timeout should surface now, not twice.
        if (died) return await this.completeCold(pi, prompt, provider, modelId, timeoutMs, effort, images);
        throw e;
      } finally {
        slot.busy = false;
        // Pre-reset the priority slot right after answering (off the critical
        // path) so the next skillPick/judge call starts on a clean session with
        // the same model/effort already applied and pays 0 setup RPCs.
        if (succeeded && slot === this.priorityCompleteSlot && slot.dirty && slot.worker?.running) {
          const worker = slot.worker;
          const gen = slot.generation;
          setImmediate(() => {
            if (slot.busy || slot.generation !== gen || !slot.dirty || slot.worker !== worker || !worker.running) return;
            slot.busy = true;
            void (async () => {
              try {
                await resetCompleteConversation(worker);
                slot.dirty = false;
                slot.modelKey = null;
                slot.thinking = null;
                slot.modelKey = await ensureCompleteModel(worker, provider, modelId, null);
                slot.thinking = await ensureCompleteThinking(worker, effort, null);
              } catch {
                // quiet: if pre-reset fails, the next foreground call resets or retires normally.
              } finally {
                slot.busy = false;
              }
            })();
          });
        }
      }
  }

  private async completeCold(
    pi: PiInvocation,
    prompt: string,
    provider: string,
    modelId: string,
    timeoutMs: number,
    effort: string | null,
    images?: Array<{ data: string; mimeType: string }>
  ): Promise<string> {
    const child = await spawnReadyCompleteChild({
      pi,
      cwd: completeInternalCwd(this.options.workspaceRoot),
      env: await this.sanitizedEnv(pi),
      provider,
      modelId
    });
    try {
      await ensureCompleteThinking(child, effort, null);
      return await promptComplete(child, prompt, timeoutMs, ({ timeoutMs: ms }) => {
        log('pi.complete', 'one-shot completion timed out', { timeoutMs: ms, provider, model: modelId });
      }, images);
    } finally {
      // quiet: dispose() resolves on the child's exit with a SIGKILL backstop,
      // so a rejection here is not a surviving process — and the completion's
      // own error is what the caller is waiting on.
      void child.dispose().catch(() => {});
    }
  }

  /**
   * Ensure a warm --no-session complete worker is up (get_state succeeded).
   * Spawns with the requested model on first create.
   */
  private async ensureCompleteWorker(provider?: string, modelId?: string): Promise<PiProcess> {
    return this.ensureCompleteSlot(this.completeSlot, provider, modelId);
  }

  private async ensureCompleteSlot(slot: CompleteWorkerSlot, provider?: string, modelId?: string): Promise<PiProcess> {
    if (slot.worker?.running) return slot.worker;
    if (slot.starting) return slot.starting;

    slot.starting = (async () => {
      // prewarm() starts this in the background, so a quit during startup can
      // dispose "the worker" while this spawn is still in flight. Without the
      // generation check the assignment below would resurrect it and leak a pi
      // child past shutdown.
      const generation = slot.generation;
      const pi = await resolvePi();
      if (!pi) throw new Error('The pi backend could not be located.');
      await this.ensurePiHome();
      const resolved =
        provider && modelId
          ? { provider, modelId }
          : await this.resolveDefaultModel();
      const child = await spawnReadyCompleteChild({
        pi,
        cwd: completeInternalCwd(this.options.workspaceRoot),
        env: await this.sanitizedEnv(pi),
        provider: resolved.provider,
        modelId: resolved.modelId
      });
      if (generation !== slot.generation) {
        // quiet: the SIGKILL backstop inside dispose() is what stops this child
        // outliving the shutdown; a rejection would mean the kill itself failed,
        // and there is no second lever here to pull.
        void child.dispose().catch(() => {});
        throw new Error('The complete worker was shut down while starting.');
      }
      slot.worker = child;
      slot.modelKey = `${resolved.provider}/${resolved.modelId}`;
      slot.thinking = null;
      slot.dirty = false;
      child.on('exit', () => {
        if (slot.worker === child) {
          slot.worker = null;
          slot.modelKey = null;
          slot.thinking = null;
          slot.dirty = false;
        }
      });
      log('pi.complete', 'warm complete worker ready', { slot: slot.label, model: slot.modelKey });
      return child;
    })();

    try {
      return await slot.starting;
    } finally {
      slot.starting = null;
    }
  }

  private async disposeCompleteSlot(slot: CompleteWorkerSlot): Promise<void> {
    const worker = slot.worker;
    slot.generation += 1;
    slot.worker = null;
    slot.modelKey = null;
    slot.thinking = null;
    slot.starting = null;
    slot.dirty = false;
    // quiet: the fields above are already cleared, so this worker is
    // unreachable either way, and dispose() kills rather than asks.
    if (worker) await worker.dispose().catch(() => undefined);
  }

  private async disposeCompleteWorker(): Promise<void> {
    await Promise.all([
      this.disposeCompleteSlot(this.completeSlot),
      this.disposeCompleteSlot(this.priorityCompleteSlot)
    ]);
  }

  // ---- thread CRUD ----

  async listThreads(): Promise<ChatSummary[]> {
    // The pi session dir is Stem-owned and isolated (PI_CODING_AGENT_SESSION_DIR),
    // so every session in it is ours — no cwd filtering needed (and cwd is stored
    // as a realpath, which would make an equality filter brittle anyway).
    const files = await this.scanSessions();
    return files
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((f) => ({
        threadId: f.id,
        // Names are stored as written; a title that came out of a message can
        // carry its Markdown, and every surface prints the title as text.
        title: plainLine(f.name ?? '') || 'New chat',
        ...(f.preview ? { preview: f.preview } : {}),
        folderId: null,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt
      }));
  }

  async readWorkHistory(threadId: string): Promise<HistoricalWorkRun[]> {
    const file = await this.resolveSessionFile(threadId);
    if (!file) return [];
    return parseWorkHistory(await readFile(file, 'utf8'), threadId, (content) => this.contentToParts(content).text);
  }

  /**
   * The bytes of one image a thread holds — a picture generate_image made, or a
   * user attachment with an id — straight from its session file (the only
   * place Stem keeps them). Null when the thread or the id is unknown.
   */
  async findThreadImage(threadId: string, imageId: string): Promise<{ mimeType: string; data: string } | null> {
    if (!/^img_[0-9a-f]{6,32}$/.test(imageId)) return null;
    const unsaved = this.unsavedImages.get(`${threadId}/${imageId}`);
    if (unsaved) return unsaved;
    const file = await this.resolveSessionFile(threadId);
    if (!file) {
      const live = this.workers.find((w) => w.proc?.running && w.activeThreadId === threadId);
      if (!live) return null;
      const res = await live.proc!.request({ type: 'get_messages' });
      return findImageInEntries((res.data as { messages?: unknown[] } | undefined)?.messages ?? [], imageId);
    }
    const text = await readFile(file, 'utf8');
    // Only lines naming the id are worth parsing — the others can be megabytes.
    for (const line of text.split('\n')) {
      if (!line.includes(imageId)) continue;
      try {
        const hit = findImageInEntries([JSON.parse(line)], imageId);
        if (hit) return hit;
      } catch {
        // quiet: a torn line (pi still appending) is not the image; keep looking
      }
    }
    return null;
  }

  async urlCameFromInput(threadId: string, url: string): Promise<boolean> {
    const file = await this.resolveSessionFile(threadId);
    if (!file) {
      const live = this.workers.find((w) => w.proc?.running && w.activeThreadId === threadId);
      if (!live) return false;
      const res = await live.proc!.request({ type: 'get_messages' });
      return cameFromInput((res.data as { messages?: unknown[] } | undefined)?.messages ?? [], url);
    }
    const text = await readFile(file, 'utf8');
    const needle = jsonNeedle(url);
    // Only lines naming the URL are worth parsing — the others can be megabytes.
    const entries: unknown[] = [];
    for (const line of text.split('\n')) {
      if (!line.includes(needle)) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // quiet: a torn line (pi still appending) says nothing about the URL yet
      }
    }
    return cameFromInput(entries, url);
  }

  async readThread(threadId: string): Promise<{ title: string; messages: ChatMessage[]; complete?: boolean }> {
    const file = await this.resolveSessionFile(threadId);
    if (!file) {
      // No persisted file yet (a freshly forked/created session writes lazily on
      // first append). If some worker has it as its live session, read that
      // worker's in-memory state.
      const live = this.workers.find((w) => w.proc?.running && w.activeThreadId === threadId);
      if (live) return this.readActiveMessages(live);
      return { title: 'New chat', messages: [], complete: true };
    }
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (e) {
      // An unreadable session file renders exactly like a chat nobody has said
      // anything in yet, so the user reads their missing history as an empty one.
      throw new Error('Could not read this chat. Please try again.', { cause: e });
    }
    let title = 'New chat';
    const messages: ChatMessage[] = [];
    let lastUserId = '';
    let runtimeTurnId: string | undefined;
    let committedText = '';
    let aggregateIndex = -1;
    // A turn without a runtime id rebuilds as one bubble per assistant entry:
    // the newest of them, which alone carries the turn's persisted rows.
    let turnBubbleIndex = -1;
    let pendingFailure: ChatMessage | undefined;
    // Persisted answer-time breakdowns, tool activity and system stamps, keyed
    // by the turn's USER entry id (what recordTurnEntry gets from
    // get_fork_messages), not by any assistant entry.
    const timings = getTurnTimingsByThread(threadId);
    const activities = getTurnActivitiesByThread(threadId);
    const systems = getTurnSystemsByThread(threadId);
    // Fallback for turns predating the sqlite activity rows: synthesize activity
    // items from the session's own persisted toolCall blocks + toolResult entries.
    let pendingActivity: ActivityItem[] = [];
    // Pictures generate_image made in the current turn (from the tool results'
    // details; the bytes stay in this file) and how many a bubble already has.
    let turnImages: GeneratedImageRef[] = [];
    let placedImages = 0;
    // Sounds share_audio put in the chat, the same way (bytes in the audio store).
    let turnAudio: ChatAudioRef[] = [];
    let placedAudio = 0;
    const turnMedia = () => ({
      ...(turnImages.length ? { images: [...turnImages] } : {}),
      ...(turnAudio.length ? { audio: [...turnAudio] } : {})
    });
    // A turn that ended right after an image (stopped, or no closing words)
    // still shows it: onto the turn's bubble, or a bubble of its own.
    const flushTurnImages = () => {
      if (turnImages.length <= placedImages && turnAudio.length <= placedAudio) return;
      if (aggregateIndex >= 0) {
        messages[aggregateIndex] = { ...messages[aggregateIndex], ...turnMedia() };
      } else {
        const turnId = runtimeTurnId ?? lastUserId;
        messages.push({
          id: `assistant-${turnId}`,
          role: 'assistant',
          content: '',
          turnId: lastUserId,
          ...(runtimeTurnId ? { runtimeTurnId } : {}),
          ...turnMedia()
        });
      }
      placedImages = turnImages.length;
      placedAudio = turnAudio.length;
    };
    // Which model/effort produced each reply (the hover label next to "Stem").
    // Assistant entries persist provider+model directly; effort comes from the
    // thinking_level_change entry in force when the reply was written, and
    // model_change covers assistant entries predating the per-message fields.
    // Service tier is not persisted (same as the old codex rollout format).
    let effortNow: string | undefined;
    let modelNow: string | undefined;
    // Reported once at the end rather than per line: a transcript that lost half
    // its entries should be one line in the log, not five hundred.
    let unparsed = 0;
    let unparsedError: unknown;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry: {
        type?: string;
        id?: string;
        name?: string;
        timestamp?: string;
        provider?: string;
        modelId?: string;
        thinkingLevel?: string;
        message?: {
          role?: string;
          content?: unknown;
          usage?: PiUsage;
          stopReason?: string;
          errorMessage?: string;
          toolCallId?: string;
          toolName?: string;
          details?: unknown;
          isError?: boolean;
          provider?: string;
          model?: string;
        };
      };
      try {
        entry = JSON.parse(line);
      } catch (e) {
        // quiet: counted here and reported after the loop. A torn last line is
        // ordinary in a file pi is still appending to; a line lost anywhere else
        // is a message missing from the chat with nothing to show for it.
        unparsed += 1;
        unparsedError ??= e;
        continue;
      }
      if (entry.type === 'session_info' && typeof entry.name === 'string') {
        title = plainLine(entry.name) || title;
        continue;
      }
      if (entry.type === 'model_change' && entry.provider && entry.modelId) {
        modelNow = `${entry.provider}/${entry.modelId}`;
        continue;
      }
      if (entry.type === 'thinking_level_change' && entry.thinkingLevel) {
        effortNow = entry.thinkingLevel;
        continue;
      }
      if (entry.type === 'compaction') {
        // Replay the condense as an activity row where it happened: after a settled
        // reply → stamp that bubble (post-run threshold compaction); mid-turn →
        // ride with the upcoming reply. When the turn's sqlite activity exists it
        // wins below and already carries the live-captured row, so no duplicate.
        const row: ActivityItem = {
          id: `compaction-${entry.id ?? messages.length}`,
          kind: 'tool',
          type: 'compaction',
          status: 'ok'
        };
        const last = messages[messages.length - 1];
        if (last?.role === 'assistant') last.activity = [...(last.activity ?? []), row];
        else pendingActivity.push(row);
        continue;
      }
      if (entry.type !== 'message' || !entry.message) continue;
      const role = entry.message.role;
      if (role === 'toolResult') {
        const hit = pendingActivity.find((a) => a.id === entry.message?.toolCallId);
        if (hit && entry.message.isError === true) hit.status = 'error';
        const made = stemImageOf(entry.message) ? generatedImageRef(entry.message.details, threadId) : null;
        if (made) {
          turnImages.push(made);
          if (hit) hit.image = made;
        }
        const sound = entry.message.isError === true ? null : chatAudioRef(entry.message.details, threadId);
        if (sound) {
          turnAudio.push(sound);
          if (hit) hit.audio = sound;
        }
        continue;
      }
      const { text: content, images, scheduled, steered } = this.contentToParts(entry.message.content);
      if (role === 'user') {
        flushTurnImages();
        turnImages = [];
        placedImages = 0;
        turnAudio = [];
        placedAudio = 0;
        if (pendingFailure) messages.push(pendingFailure);
        pendingFailure = undefined;
        lastUserId = entry.id ?? lastUserId;
        runtimeTurnId = this.runtimeIdentity(entry.message.content);
        committedText = '';
        aggregateIndex = -1;
        turnBubbleIndex = -1;
        pendingActivity = [];
        if (content.trim() || images.length)
          messages.push({
            id: `user-${entry.id}`,
            role: 'user',
            content,
            turnId: entry.id,
            ...(runtimeTurnId ? { runtimeTurnId } : {}),
            ...(entry.timestamp ? { createdAt: entry.timestamp } : {}),
            ...(images.length ? { attachments: images } : {}),
            ...(scheduled ? { scheduled } : {}),
            ...(steered ? { steered: true } : {})
          });
      } else if (role === 'assistant') {
        if (Array.isArray(entry.message.content)) {
          for (const block of entry.message.content as Array<Record<string, unknown>>) {
            if (block?.type !== 'toolCall' || typeof block.id !== 'string') continue;
            if (pendingActivity.some((a) => a.id === block.id)) continue;
            const item = toolCallActivity(
              block.id,
              typeof block.name === 'string' ? block.name : undefined,
              block.arguments as Record<string, unknown> | undefined
            );
            // History has no live spinner — assume ok until a toolResult says error.
            item.status = 'ok';
            pendingActivity.push(item);
          }
        }
        if (content.trim() || turnImages.length > placedImages || turnAudio.length > placedAudio) {
          const turnKey = lastUserId || entry.id;
          const timing = turnKey ? timings.get(turnKey) : undefined;
          const usage = toTurnUsage(entry.message.usage);
          const persisted = turnKey ? activities.get(turnKey) : undefined;
          const activity = persisted?.activity?.length
            ? persisted.activity
            : pendingActivity.length
              ? [...pendingActivity]
              : undefined;
          const sources = persisted?.sources?.length ? persisted.sources : undefined;
          const model =
            entry.message.provider && entry.message.model
              ? `${entry.message.provider}/${entry.message.model}`
              : modelNow;
          const sys = turnKey ? systems.get(turnKey) : undefined;
          const meta: MessageMeta | undefined =
            model || effortNow || sys
              ? {
                  ...(model ? { model } : {}),
                  ...(effortNow ? { effort: effortNow } : {}),
                  ...(sys ? { sys } : {})
                }
              : undefined;
          const answer: ChatMessage = {
            id: `assistant-${runtimeTurnId ?? entry.id}`,
            role: 'assistant',
            content,
            turnId: lastUserId || entry.id,
            ...(runtimeTurnId ? { runtimeTurnId } : {}),
            ...(meta ? { meta } : {}),
            ...(timing ? { timing } : {}),
            ...(usage ? { usage } : {}),
            ...(entry.timestamp ? { createdAt: entry.timestamp } : {}),
            ...(activity ? { activity } : {}),
            ...(sources ? { sources } : {}),
            ...turnMedia()
          };
          placedImages = turnImages.length;
          placedAudio = turnAudio.length;
          if (runtimeTurnId) {
            answer.content = committedText && content.trim() ? `${committedText}\n\n${content}` : committedText || content;
            if (entry.message.stopReason !== 'error' && entry.message.stopReason !== 'aborted') committedText = answer.content;
            if (aggregateIndex < 0) {
              aggregateIndex = messages.length;
              messages.push(answer);
            } else {
              const previous = messages[aggregateIndex];
              messages[aggregateIndex] = {
                ...previous,
                ...answer,
                activity: answer.activity ?? previous.activity,
                sources: answer.sources ?? previous.sources,
                images: answer.images ?? previous.images,
                audio: answer.audio ?? previous.audio
              };
            }
          } else {
            // The turn's rows describe the whole turn, as its single live bubble
            // showed them: move them off this turn's earlier bubble.
            const previous = turnBubbleIndex >= 0 ? messages[turnBubbleIndex] : undefined;
            if (previous) {
              const bare: ChatMessage = { ...previous, ...(previous.meta ? { meta: { ...previous.meta } } : {}) };
              delete bare.timing;
              delete bare.meta?.sys;
              if (persisted) {
                delete bare.activity;
                delete bare.sources;
              }
              messages[turnBubbleIndex] = bare;
            }
            turnBubbleIndex = messages.length;
            messages.push(answer);
          }
        }
        // A provider error can be retried within the same user turn. Only
        // expose its last outcome; a later clean assistant message recovers it.
        pendingFailure = entry.message.stopReason === 'error'
          ? {
              id: `system-${lastUserId || entry.id}`,
              role: 'system',
              content: turnFailureMessage(entry.message.errorMessage),
              ...(lastUserId ? { turnId: lastUserId } : {})
            }
          : undefined;
        if (entry.message.stopReason === 'aborted') {
          // pi persists the stopped assistant entry even before its first text
          // token. Rebuild the same notice as the live reducer on every device.
          const turnId = lastUserId || entry.id;
          const id = `system-${turnId}`;
          if (!messages.some((m) => m.id === id)) {
            messages.push({ id, role: 'system', content: TURN_INTERRUPTED_MESSAGE, ...(turnId ? { turnId } : {}) });
          }
        }
      }
    }
    flushTurnImages();
    if (pendingFailure) messages.push(pendingFailure);
    if (unparsed > 0) {
      degrade('pi.thread', `dropped ${unparsed} unreadable lines from the transcript`, unparsedError);
    }
    return { title, messages, complete: unparsed === 0 };
  }

  async resumeThread(threadId: string): Promise<void> {
    await this.withThreadWorker(threadId, async (w) => {
      await this.ensureWorkerStarted(w);
      await this.ensureActive(w, threadId);
    });
  }

  async renameThread(threadId: string, name: string): Promise<void> {
    await this.withThreadWorker(threadId, async (w) => {
      await this.ensureWorkerStarted(w);
      await this.ensureActive(w, threadId);
      const renamed = await w.proc!.request({ type: 'set_session_name', name });
      if (!renamed.success) throw new Error(renamed.error ?? `pi could not rename chat "${threadId}".`);
    });
  }

  /** What the naming pass reads and writes through (see server/chats/subject.ts). */
  private subjectDeps(): SubjectDeps {
    return {
      // Not priority: unlike the exec judge, nobody is blocked on this.
      complete: (prompt, opts) => this.complete(prompt, opts),
      currentTitle: async (id) => (await this.listThreads()).find((c) => c.threadId === id)?.title ?? null,
      // The naming pass renames a couple of seconds after the turn settled —
      // after a reader may already have stamped the answer read. Its write
      // must not paint the row bold again (see noteRename).
      rename: async (id, name) => {
        const mtime = async () => (await this.listThreads()).find((c) => c.threadId === id)?.updatedAt;
        const before = await mtime();
        await this.renameThread(id, name);
        if (before === undefined) return;
        await noteRename(id, before, (await mtime()) ?? 0).catch((err) =>
          log('chats', 'naming left a chat looking like it had a new message', { threadId: id, error: String(err) })
        );
      },
      readMessages: async (id) => (await this.readThread(id)).messages
    };
  }

  /**
   * Ask a small model for this thread's subject and apply it (see
   * server/chats/subject.ts for the policy). Always resolves — a thread that
   * gets no subject simply keeps the name it already has.
   *
   * This is the explicit "Write a subject" row action, so it runs whatever the
   * mode is, reads the whole thread, and may replace a name the user typed. The
   * automatic path is {@link nameThreadIfDue}.
   */
  async writeThreadSubject(threadId: string, force = true): Promise<string | null> {
    const subject = await nameThread(this.subjectDeps(), threadId, { force });
    // Only a write that landed is worth a refresh; the skip paths (mode off,
    // hand-renamed thread, model gave nothing usable) changed no list.
    if (subject) this.emit('chats:changed', threadId);
    return subject;
  }

  /**
   * Count a settled turn against the thread's naming schedule, and re-name the
   * thread if it has come due. Cheap on an ordinary turn — the due check is
   * arithmetic, and nothing reads the thread or calls a model until it fires.
   */
  private async nameThreadIfDue(threadId: string): Promise<void> {
    const subject = await nameIfDue(this.subjectDeps(), threadId);
    if (subject) this.emit('chats:changed', threadId);
  }

  async deleteThread(threadId: string): Promise<void> {
    // If the thread being deleted is mid-stream, abort its turn first: the gated
    // body below waits on activeTurnDone, so without this the unlink/new_session
    // would stall until the whole LLM turn finishes. pi emits `done` on abort,
    // which resolves the gate and lets the delete proceed promptly.
    const streaming = this.turnWorker(threadId);
    if (streaming) await this.interruptTurn(streaming.currentTurn!.turnId, 'the chat was deleted');
    await this.withThreadWorker(threadId, async (w) => {
      const file = await this.resolveSessionFile(threadId);
      if (w.activeThreadId === threadId) {
        if (w.proc) {
          const parked = await w.proc.request({ type: 'new_session' });
          if (!parked.success) throw new Error(parked.error ?? 'pi could not leave the chat before deleting it.');
          // A successful new_session resets all active-session mirrors.
          w.currentModel = null;
          w.currentThinking = null;
        }
        w.activeThreadId = null;
      }
      this.threadWorkers.delete(threadId);
      this.sessionFiles.delete(threadId);
      this.unnamedThreads.delete(threadId);
      if (file) await unlink(file).catch((e) =>
        // listThreads reads the sessions directory, so a file that survives is a
        // chat the user deleted reappearing at the next refresh — with its
        // messages still on disk, which is the part they meant to be rid of.
        degrade('pi.sessions', 'left a deleted chat on disk, where the next list finds it again', e)
      );
      await deleteChatAudio(threadId).catch((e) => degrade('chat-audio', 'left a deleted chat\'s sounds on disk', e));
    });
  }

  /**
   * In-place retry/edit: drop the chosen turn and everything after it, keeping the
   * SAME thread id. pi has no rollback RPC, but its sessions are append-only JSONL
   * trees — so we park the process off the file, truncate it at the turn's entry,
   * and `switch_session` back to force a reload at the trimmed leaf (verified
   * id-stable). The renderer then re-sends the prompt as a fresh turn.
   */
  async rollbackToTurn(threadId: string, turnId: string): Promise<void> {
    await this.withThreadWorker(threadId, async (w) => {
      await this.ensureWorkerStarted(w);
      const file = await this.resolveSessionFile(threadId);
      if (!file) throw new Error('This chat has no saved history to edit yet.');
      const entryId = this.resolveEntryId(turnId);
      const raw = await readFile(file, 'utf8');
      const lines = raw.split('\n').filter((l) => l.trim());
      const idx = lines.findIndex((l) => this.entryIdOf(l) === entryId);
      if (idx <= 0) throw new Error('Could not locate that message to edit. Reopen the chat and try again.');
      // Park the worker off this file so the reload reads our truncated copy.
      // (Thread→worker affinity means no OTHER worker can be on it.)
      const parked = await w.proc!.request({ type: 'new_session' });
      if (!parked.success) throw new Error(parked.error ?? 'pi could not park the active chat for editing.');
      // The worker is now on a fresh parking session. Clear mirrors immediately;
      // if truncation/reload fails, never claim that it is still on either chat.
      w.currentModel = null;
      w.currentThinking = null;
      w.activeThreadId = null;
      await writeFile(file, lines.slice(0, idx).join('\n') + '\n');
      await repairMissingSessionCwd(file, this.options.workspaceRoot);
      const switched = await w.proc!.request({ type: 'switch_session', sessionPath: file });
      if (!switched.success) throw new Error(switched.error ?? `pi could not reload chat "${threadId}" after editing.`);
      // Both RPCs above swap the active session's model/thinking out from under us.
      w.currentModel = null;
      w.currentThinking = null;
      w.activeThreadId = threadId;
    });
  }

  /**
   * Branch the conversation into a NEW chat via pi's native `fork`. Forking from
   * the next user message keeps everything up to and including the chosen turn;
   * for the last turn, fork at it (re-ask). Returns the new session id; the new
   * session is active and read live until its file is written on first append.
   */
  async forkThread(threadId: string, turnId: string): Promise<{ threadId: string }> {
    return this.withThreadWorker(threadId, async (w) => {
      await this.ensureWorkerStarted(w);
      await this.ensureActive(w, threadId);
      const entryId = this.resolveEntryId(turnId);
      const fm = await w.proc!.request({ type: 'get_fork_messages' });
      const entries = (fm.data as { messages?: { entryId: string }[] } | undefined)?.messages ?? [];
      const i = entries.findIndex((e) => e.entryId === entryId);
      if (i === -1) throw new Error('Reopen this chat to fork from an earlier message.');
      const forkEntry = entries[i + 1]?.entryId ?? entries[i].entryId;
      const res = await w.proc!.request({ type: 'fork', entryId: forkEntry });
      if (!res.success) throw new Error(res.error ?? 'pi could not fork this chat.');
      const state = await w.proc!.request({ type: 'get_state' });
      const newId = this.recordState(w, state.data);
      if (!newId) throw new Error('pi did not return a forked session id.');
      // The fork becomes this worker's active session — invalidate the mirrors
      // and bind the new thread here (its file is written lazily, so until the
      // first append only this worker can read or prompt it).
      w.currentModel = null;
      w.currentThinking = null;
      w.activeThreadId = newId;
      this.bindThread(newId, w);
      return { threadId: newId };
    });
  }

  // ---- MCP (Phase 3) ----

  /**
   * OAuth browser sign-in for a remote (http) MCP server that requires it
   * (e.g. Fastmail). Discovers the authorization server, dynamically registers a
   * public client, runs the PKCE authorization-code flow against a loopback
   * redirect, and persists the resulting token. The renderer respawns pi after
   * `ok` (reconnect → restart), so the bridge picks up the token and connects.
   */
  async mcpLogin(name: string): Promise<McpLoginResult> {
    // Defense-in-depth: names are validated on add, but this value is keyed into
    // a token file and used to look up a URL — guard here too.
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.startsWith('-')) {
      return { ok: false, error: 'Invalid MCP server name.' };
    }
    try {
      const config = await readMcpConfig();
      const server = config.servers[name];
      if (!server) return { ok: false, error: `No MCP server named "${name}".` };
      if (!server.url) return { ok: false, error: 'Only remote (http) servers use OAuth sign-in.' };
      const authIdentity = mcpServerAuthIdentity(server)!;
      const token = await authorizeMcp(server.url, {
        onAuthUrl: (url) => this.emitEvent('mcp/login/url', { name, url }),
        // Static confidential-client credentials, when the server was configured
        // with them (providers without dynamic client registration, e.g. Slack).
        clientId: server.oauthClientId,
        clientSecret: server.oauthClientSecret,
        scope: server.oauthScope
      });
      // The browser flow can take minutes. Check and persist under the same
      // cross-process state lock used by server replacement/removal, so a login
      // can neither land on a new identity nor be deleted by a stale snapshot.
      if (!(await saveOAuthTokenIfServerMatches(name, authIdentity, token))) {
        return { ok: false, error: `MCP server "${name}" changed during sign-in. Start sign-in again.` };
      }
      return { ok: true };
    } catch (e) {
      // quiet: the failure IS the result — it goes back to the renderer and is
      // shown on the sign-in card the user is looking at.
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Push live MCP connection status to the renderer (`mcp/status`). The bridge
   * connects routed servers in the BACKGROUND (pi readiness no longer waits for
   * them) and rewrites mcp-status.json as each settles, so an open Manage panel
   * must hear about starting→ready/failed transitions landing after startup.
   */
  private ensureMcpStatusWatcher(): void {
    if (this.mcpStatusWatcher) return;
    try {
      // Watch the directory, not the file: the bridge may recreate the file, and a
      // directory watch survives inode replacement.
      this.mcpStatusWatcher = watch(this.options.piHome, (_event, filename) => {
        if (filename !== 'mcp-status.json') return;
        if (this.mcpStatusDebounce) clearTimeout(this.mcpStatusDebounce);
        this.mcpStatusDebounce = setTimeout(() => {
          this.mcpStatusDebounce = null;
          this.emitEvent('mcp/status', this.getMcpStatus());
        }, 50);
      });
    } catch {
      // quiet: watching a directory is the platform-dependent part; without it the
      // Manage panel still fetches status when opened, so all that is lost is a
      // starting→ready transition landing in a panel already on screen.
    }
  }

  getMcpStatus(): Record<string, { status: string; error: string | null }> {
    // The bridge extension writes live connection status next to mcp.json.
    try {
      const parsed = JSON.parse(readFileSync(piMcpStatusPath(), 'utf8')) as Record<
        string,
        { status?: string; error?: string | null }
      >;
      const out: Record<string, { status: string; error: string | null }> = {};
      for (const [name, s] of Object.entries(parsed)) {
        out[name] = { status: s.status ?? 'unknown', error: s.error ?? null };
      }
      return out;
    } catch (e) {
      // No file until the bridge connects something, which is the state most
      // installs are in; anything else and the panel shows every routed server
      // as status-less, which is what a server that never connected looks like.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        degrade('pi.mcpStatus', 'reported no MCP connection status', e);
      }
      return {};
    }
  }

  async resolveAdminApproval(
    id: ApprovalId,
    accept: boolean,
    beforeAccept?: (proposal: McpAdminProposal) => Promise<void>
  ): Promise<boolean> {
    const key = String(id);
    const pending = this.adminApprovalProposals.get(key);
    // Claim the id before awaiting the config write. This keeps an expired or
    // double-clicked card from mutating config, and makes the timeout harmless
    // while the accepted write is in flight.
    if (!pending || !this.adminApprovals.delete(key)) return false;
    this.adminApprovalProposals.delete(key);
    try {
      if (accept && beforeAccept) await beforeAccept(pending.proposal);
      pending.process?.send({ type: 'extension_ui_response', id: key, confirmed: accept });
      if (accept) {
        this.pendingMcpReload = true;
        // A concurrent process exit/restart can settle the originating turn while
        // main writes config. If the pool is idle now, reload immediately;
        // otherwise the last live turn's finish barrier will apply it safely.
        if (!this.isTurnRunning()) {
          this.pendingMcpReload = false;
          void this.configMcpServerReload().catch((e) =>
            // The flag was cleared before this ran, so nothing retries. mcp.json
            // has the server the user just approved and the running bridge does
            // not — and the card said yes.
            degrade('pi.mcpAdmin', 'left the approved MCP change out of the running backend', e)
          );
        }
      }
      this.emitEvent('mcp/admin/approvalResolved', { id: key });
      return true;
    } catch (error) {
      pending.process?.send({ type: 'extension_ui_response', id: key, confirmed: false });
      this.emitEvent('mcp/admin/approvalResolved', { id: key });
      throw error;
    }
  }

  /**
   * Release a held custom-instructions approval. Unlike the admin path, MAIN has
   * already written settings.json (the IPC handler does it before calling this), so
   * there's nothing to reload — the next turn reads the instructions fresh.
   */
  async resolveInstructionsApproval(
    id: ApprovalId,
    accept: boolean,
    beforeAccept?: () => Promise<void>
  ): Promise<boolean> {
    const key = String(id);
    const requestProcess = this.instructionsApprovalProcesses.get(key);
    // Claim the id before awaiting the settings write. This is the final
    // authorization boundary: a proposal that already expired cannot mutate
    // settings, and its timeout cannot race the accepted write.
    if (!this.instructionsApprovals.delete(key)) return false;
    this.instructionsApprovalProcesses.delete(key);
    try {
      if (accept && beforeAccept) await beforeAccept();
      requestProcess?.send({ type: 'extension_ui_response', id: key, confirmed: accept });
      this.emitEvent('instructions/approvalResolved', { id: key });
      return true;
    } catch (error) {
      requestProcess?.send({ type: 'extension_ui_response', id: key, confirmed: false });
      this.emitEvent('instructions/approvalResolved', { id: key });
      throw error;
    }
  }

  private settleAdminApproval(id: string): boolean {
    if (!this.adminApprovals.delete(id)) return false;
    this.adminApprovalProposals.delete(id);
    this.emitEvent('mcp/admin/approvalResolved', { id });
    return true;
  }

  private settleInstructionsApproval(id: string): boolean {
    if (!this.instructionsApprovals.delete(id)) return false;
    this.instructionsApprovalProcesses.delete(id);
    this.emitEvent('instructions/approvalResolved', { id });
    return true;
  }

  /** The whole pool is going down (shutdown/restart): settle every held card. */
  private settleAllApprovals(): void {
    for (const id of [...this.adminApprovals]) this.settleAdminApproval(id);
    for (const id of [...this.instructionsApprovals]) this.settleInstructionsApproval(id);
    // Skill cards: deny. The pi children that asked are gone, so an approval
    // could never be delivered back to its tool call anyway.
    for (const { settle } of [...this.skillApprovals.values()]) settle({ approved: false });
    // Exec: deny pending approval cards and kill running commands — the pi
    // children that asked are gone, so their results could never be delivered.
    this.execBridge?.settleAll();
    // Harness: same argument — cancel live coding-agent turns and dismiss their
    // cards; the sessions themselves survive on disk for the next call.
    this.harnessBridge?.settleAll('the backend restarted');
    this.computerBridge?.settleAll('the backend restarted');
    this.browserBridge?.settleAll('the backend restarted');
  }

  /**
   * ONE worker's child died: settle only what that child was holding open, so a
   * crash on one worker never kills approvals or running commands belonging to
   * turns streaming on the others. Matched by originating process (admin /
   * instructions cards store it) and by the dead worker's thread (skill cards,
   * exec/harness work — a worker's held requests all belong to its live turn).
   */
  private onProcessExit(
    worker: PiWorker,
    proc: PiProcess,
    info: { code: number | null; signal: string | null },
    gen: number,
    spawnedAt: number
  ): void {
    // shutdown()/restart()/retire detach the process before disposing it — only
    // an exit of the worker's CURRENT process is unexpected and feeds the breaker.
    const unexpected = worker.proc === proc;
    // A child swapped out for a fresh one (stale persona prompt) can exit
    // seconds after its successor took over the worker. Everything on the
    // worker now belongs to the successor: release only what this child held.
    if (worker.proc !== null && !unexpected) {
      this.settleWorkerApprovals(proc, null);
      log('pi', 'backend stopped', { ...info, uptimeMs: Date.now() - spawnedAt, gen, worker: worker.id, superseded: true });
      return;
    }
    const deadThread = worker.currentTurn?.threadId ?? null;
    const deadTurnId = worker.currentTurn?.turnId;
    worker.proc = null;
    worker.activeThreadId = null;
    worker.currentTurn = null;
    worker.currentModel = null;
    worker.currentThinking = null;
    // Only what THIS child was holding: its cards, its turn's exec/harness
    // work. Turns streaming on other workers keep going.
    this.settleWorkerApprovals(proc, deadThread);
    worker.gate.finishTurn();
    this.pumpCapacityWaiters();
    // Attributed: `threadId` names the turn THIS child was carrying (null when
    // it sat idle — a reaped extra worker). Consumers scope their reaction to
    // it; before the pool, a bare process/exit meant "everything died", and an
    // idle worker's retirement was failing every in-flight mail delivery and
    // scheduled run on the other workers.
    this.emitEvent('process/exit', { ...info, threadId: deadThread, turnId: deadTurnId });
    const uptimeMs = Date.now() - spawnedAt;
    log('pi', unexpected ? 'backend exited unexpectedly' : 'backend stopped', {
      ...info,
      uptimeMs,
      gen,
      worker: worker.id
    });
    if (unexpected) this.noteProcessExit(gen, uptimeMs);
  }

  private settleWorkerApprovals(proc: PiProcess, threadId: string | null): void {
    for (const [id, pending] of [...this.adminApprovalProposals]) {
      if (pending.process === proc) {
        this.settleAdminApproval(id);
      }
    }
    for (const [id, requestProcess] of [...this.instructionsApprovalProcesses]) {
      if (requestProcess === proc) this.settleInstructionsApproval(id);
    }
    if (threadId) {
      for (const { threadId: cardThread, settle } of [...this.skillApprovals.values()]) {
        if (cardThread === threadId) settle({ approved: false });
      }
      this.execBridge?.abortThread(threadId);
      this.harnessBridge?.abortThread(threadId, 'the backend process died');
      this.computerBridge?.endThread(threadId, 'The backend process died.');
      this.browserBridge?.endThread(threadId, 'The backend process died.');
    }
  }

  private async configMcpServerReload(): Promise<void> {
    // A reload is a full pool restart — every worker reads mcp.json once at
    // spawn. Pay the cold-start cost HERE (spawn + MCP connect + re-activating
    // the primary worker's previous thread/model) instead of lazily on the next
    // user turn — a user turn queued behind that worker's gate then starts warm.
    const primary = this.workers[0] ?? null;
    const prevThread = primary?.activeThreadId ?? null;
    const prevModel = primary?.currentModel ?? null;
    const prevFormat = primary && !primary.personaId ? primary.format : this.warmFormat;
    // The pool only: the complete worker has no MCP to reload (restartPool).
    await this.shutdownWorkers();
    const worker = await this.acquireWorker(null, null, prevFormat);
    await this.runLeased(worker, async (w) => {
      await this.ensureWorkerStarted(w);
      try {
        if (prevThread) {
          await this.ensureActive(w, prevThread);
          this.bindThread(prevThread, w);
        }
        if (prevModel) await this.applyModel(w, prevModel);
      } catch {
        // quiet: this only pays the cold-start cost early. The mirrors are left
        // unset, so the next turn re-activates the thread and applies the model on
        // its normal path — the user waits, nothing is lost.
      }
    });
  }

  setTaskBridge(bridge: TaskBridge | null): void {
    this.taskBridge = bridge;
  }

  setMailBridge(bridge: MailBridge | null): void {
    this.mailBridge = bridge;
  }

  setExecBridge(bridge: ExecBridge | null): void {
    this.execBridge = bridge;
  }

  setHarnessBridge(bridge: HarnessBridge | null): void {
    this.harnessBridge = bridge;
  }

  setComputerBridge(bridge: ComputerBridge | null): void {
    this.computerBridge = bridge;
  }

  setBrowserBridge(bridge: BrowserBridge | null): void {
    this.browserBridge = bridge;
  }

  setSkillBridge(bridge: SkillBridge | null): void {
    this.skillBridge = bridge;
  }

  /**
   * Subscribe to settled turns, in-process. One hook, not an emitter: there is
   * exactly one consumer (the skills pass) and the payload — full tool arguments
   * and results — is not something to hand out broadly.
   */
  setTurnSettledHook(hook: ((turn: SettledTurnTrace) => void | Promise<void>) | null): void {
    this.onTurnSettled = hook;
  }

  /**
   * Handle the run_command tool's ctx.ui.input round-trip (sentinel EXEC_BRIDGE_TITLE).
   * The placeholder is a JSON { command, cwd, timeout_ms } payload; we run it through
   * the wired ExecBridge with the CURRENT turn's threadId + scheduled flag (only main
   * knows both) and answer with a JSON result string the tool returns. The response
   * can be minutes away (approval + spawn) — pi holds the elicitation open, same as
   * the admin/instructions approvals.
   */
  private handleExecBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    // Answer the process that ASKED, exactly as the skill bridge does. This used
    // to answer whatever the worker's proc had become, which was survivable only
    // while an approval card could not sit for long; now that one waits up to
    // ten minutes for the person it asks, a restart in the middle is a real
    // possibility — and the new process's elicitation table has never heard of
    // this id, so a reply aimed at it would resolve nothing and could land on an
    // unrelated request.
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const turn = worker.currentTurn;
    void (async () => {
      try {
        const bridge = this.execBridge;
        if (!bridge) return respond({ ok: false, error: 'Command execution is unavailable.' });
        if (turn?.external) return respond({ ok: false, error: EXTERNAL_TOOL_REFUSAL });
        const req = JSON.parse(payload ?? '{}') as {
          command?: string;
          cwd?: string;
          timeout_ms?: number;
          device?: string;
        };
        // Mirror can be null after a session switch if the turn did not re-apply a
        // model; fall back to pi's live state so the judge stays on a signed-in provider.
        let currentModel = worker.currentModel;
        if (!currentModel && worker.proc?.running) {
          // quiet: null leaves currentModel null, which resolveJudgeModel treats
          // as "no live chat model" and answers with the shared background model
          // or the app default. And a judge that cannot run at all escalates the
          // command to an approval card rather than letting it through.
          const state = await worker.proc.request({ type: 'get_state' }).catch(() => null);
          const data = state?.data as { model?: { provider?: string; id?: string } } | undefined;
          if (data?.model?.provider && data.model.id) {
            currentModel = `${data.model.provider}/${data.model.id}`;
            worker.currentModel = currentModel;
          }
        }
        const judgeContext = turn ? await this.resolveTurnJudge(turn) : undefined;
        const result = await bridge.handleExecRequest({
          command: req.command ?? '',
          cwd: typeof req.cwd === 'string' && req.cwd.trim() ? req.cwd : undefined,
          timeoutMs: typeof req.timeout_ms === 'number' ? req.timeout_ms : undefined,
          device: typeof req.device === 'string' && req.device.trim() ? req.device : undefined,
          personaComputerDevice:
            turn?.computerGrant?.kind === 'pin' ? turn.computerGrant.device : (turn?.computerGrant?.device ?? null),
          computerAnyDevice: turn?.computerGrant?.kind === 'chat' && turn.computerGrant.device === null,
          threadId: turn?.threadId ?? null,
          turnId: turn?.turnId,
          isScheduled: turn?.isScheduled === true,
          userText: turn?.userText,
          judgeContext,
          currentModel
        });
        // Refused ones too, marked: Stem's own record of a refusal lets the judge
        // see an agent retrying a blocked step another way.
        if (turn?.judge && req.command) {
          turn.judge = {
            ...turn.judge,
            actions: capActions([...turn.judge.actions, { command: req.command, refused: !result.ok }])
          };
        }
        if (this.parkTurn(worker, turn, result)) return respond(result);
        respond(result);
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /** An image in the thread, or one another persona made and mailed here (bytes in the sender's thread). */
  private async findThreadOrMailedImage(threadId: string, imageId: string): Promise<{ mimeType: string; data: string } | null> {
    const own = await this.findThreadImage(threadId, imageId);
    if (own) return own;
    const origin = await mailedImageThread(threadId, imageId);
    return origin ? this.findThreadImage(origin, imageId) : null;
  }

  /**
   * Handle generate_image's file-reference round-trip (sentinel
   * IMAGE_REF_BRIDGE_TITLE): read the named pictures for the live turn's
   * thread, from the same places save_file and browser uploads read.
   */
  private handleImageRefBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const turn = worker.currentTurn;
    void (async () => {
      try {
        if (turn?.external) return respond({ ok: false, error: EXTERNAL_TOOL_REFUSAL });
        if (!turn?.threadId) return respond({ ok: false, error: 'File references are unavailable outside a conversation.' });
        const req = JSON.parse(payload ?? '{}') as { refs?: unknown };
        const refs = Array.isArray(req.refs) ? req.refs.filter((r): r is string => typeof r === 'string') : [];
        const res = await resolveImageRefs(turn.threadId, refs, {
          findThreadImage: (threadId, imageId) => this.findThreadOrMailedImage(threadId, imageId)
        });
        // A picture read from a memorize:false folder taints the turn, exactly as
        // a `read` of it would: the new image is drawn from it.
        if (res.ok && !turn.memoryTainted && turn.privateRoots?.length) {
          const scratch = await ensureThreadScratch(turn.threadId);
          const roots = turn.privateRoots;
          // Relative names resolve as resolveImageRefs resolves them: Stem's
          // workspace (where `files/` is), then this chat's scratch.
          const ws = stemWorkspaceRoot();
          const hit = refs.some((r) => {
            const ref = r.trim();
            if (!ref || /^img_[0-9a-f]{6,32}$/.test(ref)) return false;
            return pathInsideAny(ref, roots, ws) || pathInsideAny(ref, roots, scratch);
          });
          if (hit) this.taintTurn(turn);
        }
        respond(res);
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle the save_file tool's ctx.ui.input round-trip (sentinel
   * SAVE_BRIDGE_TITLE). Which conversation the `img_…` ids and the scratch
   * folder belong to is the live turn's thread, never the payload's.
   */
  private handleSaveBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const turn = worker.currentTurn;
    void (async () => {
      try {
        if (turn?.external) return respond({ ok: false, error: EXTERNAL_TOOL_REFUSAL });
        if (!turn?.threadId) return respond({ ok: false, error: 'Saving files is unavailable outside a conversation.' });
        const req = JSON.parse(payload ?? '{}') as { files?: SaveItem[] };
        const result = await saveFiles(turn.threadId, Array.isArray(req.files) ? req.files : [], {
            findThreadImage: (threadId, imageId) => this.findThreadOrMailedImage(threadId, imageId),
            folders: listConnectedFolders,
            devices: {
              hostFor: (deviceId) => execDeviceRouter().hostFor(deviceId),
              isAvailable: (deviceId) => execDeviceRouter().isAvailable(deviceId),
              label: async (deviceId) =>
                // quiet: a registry that will not read leaves the generic name.
                (await readDevices().catch(() => [])).find((d) => d.id === deviceId)?.label ?? 'its computer',
              save: (deviceId, request) => execDeviceRouter().save(deviceId, request)
            }
          });
        // The judge reads what this turn wrote, so it can let the agent delete
        // its own files later in the same turn.
        const saved = result.ok ? savedFilesAction(result.written) : undefined;
        if (saved) {
          const judge = await this.resolveTurnJudge(turn);
          if (judge) turn.judge = { ...judge, actions: capActions([...judge.actions, saved]) };
        }
        respond(result);
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle the share_audio tool's ctx.ui.input round-trip (sentinel
   * AUDIO_BRIDGE_TITLE). The sound goes into the live turn's thread, never the
   * payload's. A sound from a memorize:false folder taints the turn, as a
   * `read` of it would.
   */
  private handleAudioBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const turn = worker.currentTurn;
    void (async () => {
      try {
        if (turn?.external) return respond({ ok: false, error: EXTERNAL_TOOL_REFUSAL });
        if (!turn?.threadId) return respond({ ok: false, error: 'Sharing a sound is unavailable outside a conversation.' });
        const req = JSON.parse(payload ?? '{}') as { from?: unknown; title?: unknown };
        const res = await shareAudio(turn.threadId, req, {
          findThreadImage: (threadId, imageId) => this.findThreadOrMailedImage(threadId, imageId)
        });
        if (res.ok && !turn.memoryTainted && turn.privateRoots?.length && typeof req.from === 'string') {
          const scratch = await ensureThreadScratch(turn.threadId);
          const ref = req.from.trim();
          if (pathInsideAny(ref, turn.privateRoots, stemWorkspaceRoot()) || pathInsideAny(ref, turn.privateRoots, scratch)) {
            this.taintTurn(turn);
          }
        }
        respond(res);
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle the coding_agent tool's ctx.ui.input round-trip (sentinel
   * HARNESS_BRIDGE_TITLE). The placeholder is a JSON { prompt, cwd?,
   * fresh_session?, agent?, device? } payload (agent and device come from the
   * persona pin or a chat's fixed Settings target, and count from the tool call
   * only in a model-chooses chat); we run it through the wired
   * HarnessBridge with the CURRENT turn's threadId + scheduled flag (only main
   * knows both) and answer with a JSON result string the tool returns. The
   * response can be HOURS away — one whole external coding-agent turn — so it
   * answers the process that ASKED, exactly like the exec bridge: a restart in
   * that window leaves an elicitation table that knows nothing about this id.
   */
  private handleHarnessBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const turn = worker.currentTurn;
    void (async () => {
      try {
        const bridge = this.harnessBridge;
        if (!bridge) return respond({ ok: false, error: 'Coding agents are unavailable.' });
        const req = JSON.parse(payload ?? '{}') as {
          prompt?: string;
          cwd?: string;
          fresh_session?: boolean;
          item_id?: string;
          agent?: string;
          device?: string;
        };
        const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
        // The grant resolved at turn start is the boundary in EVERY kind of
        // turn (the turn-context gate refuses the tool up front; this is the
        // enforcement behind it). A code persona's runs are clamped to its
        // pinned agent, device and folder — the caller cannot hop machines or
        // escape its repo by naming them in the tool call. A chat run as no
        // persona gets what Settings → Features allows: a fixed agent/computer,
        // or the model's pick; its folder is whatever the chat names.
        const grant = turn?.codingGrant;
        if (!grant) {
          return respond({
            ok: false,
            error:
              turn?.codingRefusal ??
              'Coding agents are not available in this conversation. Do not retry; tell the user which code ' +
                'persona should take the task, or that chats can be allowed in Settings → Features → Coding agents.'
          });
        }
        let agent: string | undefined;
        let cwd: string | undefined;
        let device: string | undefined;
        let model: string | undefined;
        let autoMode: true | undefined;
        const choosing = grant.kind === 'chat' && grant.target === null;
        if (grant.kind === 'pin') {
          const clamped = clampPinnedCwd(str(req.cwd), grant.pin);
          if (!clamped.ok) return respond({ ok: false, error: clamped.error });
          agent = grant.pin.agent.trim();
          cwd = clamped.cwd;
          device = grant.pin.device?.trim() || undefined;
          // The persona's model rides along: the pinned agent is always the
          // one running. The tool call itself has no model arg.
          model = grant.pin.model?.trim() || undefined;
          // Same for the Auto opt-in: only the persona editor sets it.
          autoMode = grant.pin.autoMode === true ? true : undefined;
        } else {
          agent = grant.target ? grant.target.agent : str(req.agent);
          device = grant.target ? grant.target.device : str(req.device);
          cwd = str(req.cwd);
          if (!agent) {
            // quiet: the refusal still says what is missing; the list only helps the model pick.
            const choices = await codingChoicesText().catch(() => '');
            return respond({ ok: false, error: `Name the coding agent in \`agent\`. ${choices}`.trim() });
          }
          // Only this server's disk has a sensible default (the chat's scratch
          // folder); a path on someone's laptop is the user's to name.
          if (device && !cwd) {
            return respond({
              ok: false,
              error:
                'A coding agent on another computer needs a folder to work in. Ask the user which folder, then ' +
                'call again with it as an absolute `cwd` the way that computer sees it — do not guess a path.'
            });
          }
        }
        const harnessJudge = turn ? await this.resolveTurnJudge(turn) : undefined;
        const result = await bridge.handleHarnessRequest({
          agent,
          prompt: req.prompt ?? '',
          cwd,
          device,
          model,
          ...(autoMode ? { autoMode } : {}),
          ...(turn?.noRecall ? { noRecall: true as const } : {}),
          freshSession: req.fresh_session === true,
          itemId: typeof req.item_id === 'string' && req.item_id ? req.item_id : undefined,
          threadId: turn?.threadId ?? '',
          isScheduled: turn?.isScheduled === true,
          isMail: turn?.isMail === true,
          ...(harnessJudge ? { judgeContext: harnessJudge } : {})
        });
        if (this.parkTurn(worker, turn, result)) return respond(result);
        // A wrong pick in a model-chooses chat comes back with the real options.
        if (!result.ok && choosing && device) {
          // quiet: the service's own error goes out either way; the options are an addendum.
          const choices = await codingChoicesText().catch(() => '');
          if (choices) return respond({ ...result, error: `${result.error} ${choices}` });
        }
        respond(result);
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle the `computer` tool's ctx.ui.input round-trip (sentinel
   * COMPUTER_BRIDGE_TITLE). The placeholder is a JSON { action, device?, shot? }
   * payload; the Mac it runs on is the turn's computer grant — the persona's
   * pin or a chat's fixed Settings target, read off the live turn — and the
   * payload's `device` counts only in a model-chooses chat. Answers the
   * process that ASKED, like the other bridges.
   */
  private handleComputerBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const turn = worker.currentTurn;
    this.handleMacToolBridge(worker, id, payload, {
      tool: 'computer',
      bridge: () => this.computerBridge,
      grant: turn?.computerGrant,
      refusal:
        turn?.computerRefusal ??
        'Computer control is not available in this conversation. Do not retry, and do not work around it ' +
          'by scripting the GUI over run_command — that is refused too. Tell the user which persona should ' +
          'take it, or that chats can be allowed in Settings → Features → Computer control.',
      unavailable: 'Computer control is unavailable.',
      choices: computerChoicesText,
      call: (bridge, device, action, req) =>
        bridge.handleComputerRequest({
          device,
          action: action as ComputerRequest['action'],
          threadId: turn?.threadId ?? '',
          // A step in the middle of a batch: no picture back (an older Mac sends one anyway).
          ...(req.shot === false ? { shot: false as const } : {})
        })
    });
  }

  /** The `browser` tool's round-trip (BROWSER_BRIDGE_TITLE): the same contract as `computer`. */
  private handleBrowserBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const turn = worker.currentTurn;
    this.handleMacToolBridge(worker, id, payload, {
      tool: 'browser',
      bridge: () => this.browserBridge,
      grant: turn?.browserGrant,
      refusal:
        turn?.browserRefusal ??
        'Browser control is not available in this conversation. Do not retry. Tell the user which persona ' +
          'should take it, or that chats can be allowed in Settings → Features → Browser control.',
      unavailable: 'Browser control is unavailable.',
      choices: browserChoicesText,
      call: (bridge, device, action, req) =>
        bridge.handleBrowserRequest({
          device,
          action: action as BrowserRequest['action'],
          ...(typeof req.profile === 'string' && req.profile.trim() ? { profile: req.profile.trim() } : {}),
          ...(turn?.browserGrant?.profiles ? { allowed: turn.browserGrant.profiles } : {}),
          threadId: turn?.threadId ?? ''
        })
    });
  }

  /**
   * The shared body of the two Mac-pinned tools: refuse without a grant (with
   * the turn's reason), resolve a model-chooses chat's named Mac, call the
   * bridge, and answer the process that asked — never a later one.
   */
  private handleMacToolBridge<B extends { resolveNamedMac: ComputerBridge['resolveNamedMac'] }>(
    worker: PiWorker,
    id: string,
    payload: string | undefined,
    spec: {
      tool: string;
      bridge: () => B | null;
      grant: { device: string | null } | undefined;
      refusal: string;
      unavailable: string;
      choices: () => Promise<string>;
      call: (bridge: B, device: string, action: object, req: { shot?: unknown; profile?: unknown }) => Promise<unknown>;
    }
  ): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    void (async () => {
      try {
        const bridge = spec.bridge();
        if (!bridge) return respond({ ok: false, error: spec.unavailable });
        const grant = spec.grant;
        if (!grant) return respond({ ok: false, error: spec.refusal });
        const req = JSON.parse(payload ?? '{}') as { action?: unknown; device?: unknown; shot?: unknown; profile?: unknown };
        const action = req.action;
        if (!action || typeof action !== 'object' || typeof (action as { kind?: unknown }).kind !== 'string') {
          return respond({ ok: false, error: `The ${spec.tool} tool sent no action.` });
        }
        let device = grant.device;
        if (device === null) {
          // Model-chooses chat: the named Mac must be paired, let Stem drive
          // it, and be connected — each refusal carries the real options.
          const named = typeof req.device === 'string' ? req.device.trim() : '';
          // quiet: every refusal below still says what went wrong; the options are an addendum.
          const choices = await spec.choices().catch(() => '');
          if (!named) return respond({ ok: false, error: `Name the Mac in \`device\`. ${choices}`.trim() });
          const target = await bridge.resolveNamedMac(named);
          if (!target.ok) return respond({ ok: false, error: `${target.error} ${choices}`.trim() });
          device = target.deviceId;
        }
        respond(await spec.call(bridge, device, action, req));
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle a device-located MCP server's ctx.ui.input round-trip (sentinel
   * DEVICE_MCP_BRIDGE_TITLE). The placeholder is a JSON { op, server, tool?,
   * args? } payload; which machine that server belongs to is looked up in
   * mcp.json rather than read from the payload, and the DeviceMcpRouter owns
   * everything after that — the frame, the correlation id, the timeout and the
   * sentence a sleeping machine is refused with.
   *
   * Like the skill bridge, the answer can be minutes away (a tool call runs a
   * real program on somebody else's computer), so it answers the process that
   * ASKED rather than whatever `this.proc` is by then: a restart in that window
   * leaves an elicitation table that knows nothing about this id.
   */
  private handleDeviceMcpBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    void (async () => {
      try {
        respond(await runDeviceMcpBridgeOp(payload));
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle a scheduled-task tool's ctx.ui.input round-trip (sentinel TASK_BRIDGE_TITLE).
   * The placeholder is a JSON op payload; we run it against the wired TaskBridge using
   * the CURRENT turn's threadId (the only authoritative source — the extension can't
   * know Stem's thread id) and answer with a JSON result string the tool returns.
   */
  /**
   * Handle the bridge's PDF-text round-trip (sentinel FILE_BRIDGE_TITLE). The
   * placeholder is `{ op: 'pdf_text', path }`; the answer is readPdfText's result.
   */
  private handleFileBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    void (async () => {
      try {
        const req = JSON.parse(payload ?? '{}') as { op?: unknown; path?: unknown };
        if (req.op !== 'pdf_text' || typeof req.path !== 'string') {
          return respond({ ok: false, error: 'Unknown file request.' });
        }
        respond(await readPdfText(req.path));
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle read_past_chat (sentinel CHAT_BRIDGE_TITLE): one page of an earlier
   * chat with its pictures. Gated like the recall searches — a turn without
   * recall (private, blind persona, recall-off persona) and Memory switched off
   * get nothing — and a private chat or private mail is never read back into
   * another conversation.
   */
  private handleChatBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const turn = worker.currentTurn;
    void (async () => {
      try {
        if (turn?.noRecall) {
          return respond({
            ok: false,
            error: "This conversation works without access to the user's earlier chats. Do not retry; ask the user for what you need."
          });
        }
        if (!isRecallEnabled()) {
          return respond({ ok: false, error: 'Memory is switched off in Settings, so earlier chats cannot be read. Ask the user instead.' });
        }
        const req = JSON.parse(payload ?? '{}') as { threadId?: unknown; offset?: unknown; images?: unknown };
        const threadId = typeof req.threadId === 'string' ? req.threadId.trim() : '';
        if (!/^[0-9a-f-]{8,64}$/i.test(threadId)) {
          return respond({ ok: false, error: 'Give the chat id exactly as a search result printed it.' });
        }
        const mail = await readMail();
        const conversation =
          mail.conversations.find((c) => Object.values(c.sessions).includes(threadId)) ??
          mail.conversations.find((c) => c.id === mail.items.find((i) => i.runThreadId === threadId)?.conversationId);
        if (conversation?.private || (await isChatPrivate(threadId))) {
          return respond({ ok: false, error: 'That chat is private: Stem does not read it into other conversations. Ask the user instead.' });
        }
        if (!(await this.resolveSessionFile(threadId)) && !this.workers.some((w) => w.activeThreadId === threadId)) {
          return respond({ ok: false, error: `No chat with id ${threadId}.` });
        }
        const [thread, recorded] = await Promise.all([this.readThread(threadId), taintedTurns(threadId)]);
        // Turns that read memorize:false content are kept out of recall, /learn
        // and everything else that carries a chat's words elsewhere; same here.
        const tainted = new Set(recorded);
        for (const t of this.recentTurns) if (t.threadId === threadId && t.memoryTainted) tainted.add(t.turnId);
        for (const w of this.workers) {
          const live = w.currentTurn;
          if (live?.threadId === threadId && live.memoryTainted) tainted.add(live.turnId);
        }
        const messages = thread.messages.filter((m) => !(m.runtimeTurnId && tainted.has(m.runtimeTurnId)));
        const title = conversation?.subject?.trim() || thread.title;
        respond({
          ok: true,
          ...formatPastChat({
            title,
            link: pastChatLink({ threadId, mailConversationId: conversation?.id ?? null }),
            messages,
            withheld: thread.messages.length - messages.length,
            offset: typeof req.offset === 'number' ? req.offset : 0,
            images: req.images !== false
          })
        });
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle save_person (sentinel PEOPLE_BRIDGE_TITLE): add to or create a card
   * in People. Only in a live chat that sees memory: a mail delivery or a
   * scheduled run has nobody asking for it, and a private chat or memory-off
   * persona keeps away from the user's memory. Never emails: an address on a
   * card makes mail from it carry the card and the person's facts, so an
   * address planted by text the model read would leak them.
   */
  private handlePeopleBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const turn = worker.currentTurn;
    void (async () => {
      try {
        if (!turn || turn.isMail || turn.isScheduled || turn.external) {
          return respond({
            ok: false,
            error: 'People can only be changed in a live chat, when the user asks. Do not retry; tell the user what to add in Personas & people → People.'
          });
        }
        if (turn.memoryTainted) {
          return respond({
            ok: false,
            error: 'This turn read content the user keeps out of memory, so People cannot be changed in it. Do not retry; tell the user what to add in Personas & people → People.'
          });
        }
        if (turn.noRecall || !isRecallEnabled()) {
          return respond({
            ok: false,
            error: "This chat works without the user's memory, so People cannot be changed from it. Do not retry; tell the user what to add in Personas & people → People."
          });
        }
        const req = JSON.parse(payload ?? '{}') as Record<string, unknown>;
        const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
        const { person, created } = await patchPerson({
          name: typeof req.name === 'string' ? req.name : '',
          relation: typeof req.relation === 'string' ? req.relation : undefined,
          aliases: list(req.aliases),
          handles: list(req.handles),
          addNote: typeof req.note === 'string' ? req.note : undefined
        });
        const card = [
          `Name: ${person.name}`,
          person.aliases.length ? `Also called: ${person.aliases.join(', ')}` : '',
          person.relation ? `Who they are to the user: ${person.relation}` : '',
          person.emails.length ? `Email: ${person.emails.join(', ')}` : '',
          person.handles.length ? `Other ways to reach them:\n${person.handles.join('\n')}` : '',
          person.notes ? `Notes:\n${person.notes}` : ''
        ].filter(Boolean).join('\n');
        respond({
          ok: true,
          text: `${created ? 'Added' : 'Updated'} ${person.name} in People (Personas & people → People). The card now reads:\n${card}`
        });
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Handle the manage_skill tool's ctx.ui.input round-trip (sentinel
   * SKILL_BRIDGE_TITLE). Everything the write needs — the validator, the mode, the
   * card — is main-process state the bridge extension cannot reach, so the whole
   * decision runs here and the held request is answered with a JSON result the
   * tool hands straight back to the model.
   */
  private handleSkillBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    // Answer the process that ASKED, not whatever the worker's proc happens to be
    // by the time we reply. This request can be parked behind an approval card for
    // two minutes — long enough for a restart to have replaced the process, whose
    // elicitation table knows nothing about this id. Matches how the instructions
    // approval, and the exec bridge above, latch `requestProcess`.
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const isScheduled = worker.currentTurn?.isScheduled === true;
    const isMail = worker.currentTurn?.isMail === true;
    const threadId = worker.currentTurn?.threadId;
    void (async () => {
      try {
        const bridge = this.skillBridge;
        if (!bridge) return respond({ ok: false, text: 'Saving skills is unavailable right now.' });
        const req = JSON.parse(payload ?? '{}') as Record<string, unknown>;
        const op = req.op === 'remove' ? 'remove' : req.op === 'view' ? 'view' : 'save';
        if (op === 'view') {
          const result = await bridge.handleRequest({ op: 'view', name: String(req.name ?? '') }, { isScheduled, isMail, threadId });
          // A skill the model loaded itself counts as injected into this turn,
          // so settle grades it, routes a patch to it, and reads a "Skill issue"
          // report about it the same as for one the ranking inlined.
          const turn = worker.currentTurn;
          if (result.loaded && turn && turn.threadId === threadId) {
            const already = turn.skillsInjected ?? [];
            if (!already.some((s) => s.slug === result.loaded!.slug)) {
              turn.skillsInjected = [...already, result.loaded];
              recordInjections([result.loaded.slug]);
            }
          }
          log('skills', 'skill loaded by the model', { threadId, skill: String(req.name ?? ''), ok: result.ok });
          return respond({ ok: result.ok, text: result.text });
        }
        const result = await bridge.handleRequest(
          op === 'remove'
            ? { op: 'remove', name: String(req.name ?? '') }
            : {
                op: 'save',
                // Anything other than an explicit 'user' is treated as the
                // assistant's own idea, so a missing or garbled flag fails toward
                // asking rather than toward writing.
                initiatedBy: req.initiated_by === 'user' || req.initiated_by === 'import' ? 'user' : 'assistant',
                // An import is the user's request too, but its text is not Stem's:
                // the curator leaves it as it is (skills/curate.ts).
                ...(req.initiated_by === 'import' ? { origin: 'imported' as const } : {}),
                name: String(req.name ?? ''),
                description: String(req.description ?? ''),
                body: String(req.content ?? req.body ?? ''),
                expectExisting: req.expect_existing === true,
                ...(Array.isArray(req.tools) ? { tools: req.tools.map((t) => String(t)) } : {}),
                ...(typeof req.recurs === 'string' ? { recurs: req.recurs } : {})
              },
          { isScheduled, isMail, threadId }
        );
        respond(result);
      } catch (e) {
        respond({ ok: false, text: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  /**
   * Raise a skill approval card and resolve when the user answers. Resolves
   * `{ approved: false }` on timeout and on a process restart — a card nobody
   * answered must never become a silent write. Public because main hands it to
   * the SkillBridge as its approval hook; only the runtime knows which turn is
   * live and can reach the renderer.
   */
  requestSkillApproval(
    proposal: {
      name: string;
      description: string;
      body: string;
      isPatch: boolean;
    },
    ctx?: { threadId?: string }
  ): Promise<{ approved: boolean; skill?: { name: string; description: string; body: string } }> {
    const id = `skill-${randomUUID()}`;
    // The originating conversation, threaded through the bridge from the worker
    // whose turn asked (with parallel turns, "the" current turn is ambiguous).
    // '' = a caller with no turn (e.g. the end-of-turn pass) — the card still shows.
    const threadId = ctx?.threadId ?? '';
    return new Promise((resolve) => {
      const settle = (outcome: { approved: boolean; skill?: { name: string; description: string; body: string } }): void => {
        if (!this.skillApprovals.delete(id)) return;
        this.emitEvent('skills/approvalResolved', { id });
        resolve(outcome);
      };
      this.skillApprovals.set(id, { threadId, settle });
      this.emitEvent('skills/approvalRequest', {
        id,
        threadId,
        name: proposal.name,
        description: proposal.description,
        body: proposal.body,
        isPatch: proposal.isPatch,
        origin: 'assistant'
      } satisfies SkillProposal);
      setTimeout(() => settle({ approved: false }), SKILL_APPROVAL_TIMEOUT_MS);
    });
  }

  /** Answer a pending skill approval from the card. False when it already expired. */
  resolveSkillApproval(id: ApprovalId, accept: boolean, skill?: { name: string; description: string; body: string }): boolean {
    const pending = this.skillApprovals.get(String(id));
    if (!pending) return false;
    pending.settle({ approved: accept, skill });
    return true;
  }

  /**
   * Handle a mail tool's ctx.ui.input round-trip (sentinel MAIL_BRIDGE_TITLE).
   * The op payload rides in `placeholder`; the conversation, participant set,
   * and sending persona all come from the worker's LIVE turn — the payload is
   * only the recipients and the body. Latched like the exec/skill bridges: the
   * op awaits store writes and delivery bookkeeping, long enough for a restart
   * to have replaced the process, whose elicitation table knows nothing about
   * this id.
   */
  private handleMailBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const requestProcess = worker.proc;
    const respond = (value: unknown): void => {
      if (worker.proc !== requestProcess) return;
      requestProcess?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    };
    const turn = worker.currentTurn;
    void (async () => {
      try {
        const bridge = this.mailBridge;
        if (!bridge) return respond({ ok: false, error: 'Mail is unavailable.' });
        const req = JSON.parse(payload ?? '{}') as {
          op?: string;
          to?: unknown;
          body?: string;
          role?: string;
          name?: string;
          brief?: string;
          blind?: unknown;
          model?: unknown;
          title?: string;
          ids?: unknown;
        };
        // The persona's own notebook (remember_note / read_notes) belongs to the
        // persona, not to mail: a scheduled run AS a persona reads and writes
        // it too, so those two ops need only a persona on the live turn. Every
        // other op acts on a conversation and stays mail-only.
        const noteOp = req.op === 'remember_note' || req.op === 'read_notes';
        if (!turn?.personaId || (!noteOp && !turn.mail)) {
          return respond({
            ok: false,
            error: noteOp
              ? 'Your notes are only available when running as a persona.'
              : 'send_mail only works inside a mail conversation. Just write your reply.'
          });
        }
        const ctx = {
          conversationId: turn.mail?.conversationId ?? '',
          participants: turn.mail?.participants ?? [],
          personaId: turn.personaId,
          turnId: turn.turnId
        };
        if (turn.external && (req.op === 'spawn_agent' || req.op === 'remember_note')) {
          return respond({ ok: false, error: EXTERNAL_TOOL_REFUSAL });
        }
        switch (req.op) {
          case 'send': {
            const to = Array.isArray(req.to) ? req.to.filter((t): t is string => typeof t === 'string') : [];
            return respond(await bridge.send({ to, body: req.body ?? '' }, ctx));
          }
          case 'spawn_agent':
            return respond(
              await bridge.spawnAgent(
                {
                  role: req.role,
                  name: req.name,
                  brief: req.brief,
                  ...(req.blind === true ? { blind: true } : {}),
                  ...(typeof req.model === 'string' && req.model.trim() ? { model: req.model } : {})
                },
                ctx
              )
            );
          case 'remember_note':
            return respond(await bridge.rememberNote({ title: req.title, body: req.body }, ctx));
          case 'read_notes': {
            const ids = Array.isArray(req.ids) ? req.ids.filter((t): t is string => typeof t === 'string') : [];
            return respond(await bridge.readNotes(ids, ctx));
          }
          default:
            return respond({ ok: false, error: `Unknown mail op "${req.op}".` });
        }
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  private handleTaskBridgeRequest(worker: PiWorker, id: string, payload: string | undefined): void {
    const respond = (value: unknown): void =>
      worker.proc?.send({ type: 'extension_ui_response', id, value: JSON.stringify(value) });
    const turn = worker.currentTurn;
    const threadId = turn?.threadId;
    // Only the user's own words reach tasks scheduled elsewhere: a chat they
    // type in, or a mail delivery their mail started ("stop that check" sent
    // in reply to a task's mail). A scheduled run, or a delivery another
    // persona's mail started, acts on content nobody vetted (web pages, other
    // personas' mail), so it keeps to the tasks of its own thread.
    const anyThread = !!turn && !turn.external && (!turn.isScheduled || turn.mailFromUser === true);
    void (async () => {
      try {
        const bridge = this.taskBridge;
        if (!bridge) return respond({ ok: false, error: 'Scheduled tasks are unavailable.' });
        if (!threadId) return respond({ ok: false, error: 'No active conversation to attach the task to.' });
        const scope = { thread: threadId, anyThread };
        const req = JSON.parse(payload ?? '{}') as {
          op?: string;
          prompt?: string;
          cron?: string;
          at?: string;
          enabled?: boolean;
          personaId?: string;
          taskId?: string;
          title?: string;
          message?: string;
        };
        switch (req.op) {
          case 'schedule': {
            const res = await bridge.schedule(
              { prompt: req.prompt ?? '', cron: req.cron, at: req.at, personaId: req.personaId },
              threadId
            );
            return respond(res);
          }
          case 'list': {
            const tasks = await bridge.listReachable(scope);
            return respond({ ok: true, tasks: tasks.map((t) => ({ ...t, here: t.threadId === threadId })) });
          }
          case 'cancel': {
            const res = await bridge.cancel(req.taskId ?? '', scope);
            return respond(res);
          }
          case 'update': {
            const patch = {
              ...(typeof req.prompt === 'string' ? { prompt: req.prompt } : {}),
              ...(typeof req.cron === 'string' ? { cron: req.cron } : {}),
              ...(typeof req.at === 'string' ? { at: req.at } : {}),
              ...(typeof req.enabled === 'boolean' ? { enabled: req.enabled } : {})
            };
            return respond(await bridge.update(req.taskId ?? '', patch, scope));
          }
          case 'notify': {
            await bridge.notify({ title: req.title, message: req.message ?? '' }, threadId);
            return respond({ ok: true });
          }
          default:
            return respond({ ok: false, error: `Unknown task op "${req.op}".` });
        }
      } catch (e) {
        respond({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  }

  // ---- internals ----

  private emitEvent(method: string, params?: unknown): void {
    const event: BackendEventEnvelope = { method, params, receivedAt: new Date().toISOString() };
    this.emit('event', event);
  }

  /**
   * Grade the skills inlined into this turn and give the followed ones their
   * activity rows. Runs once, just before turn/completed reaches the clients —
   * a row arriving after it would land on a finished turn (and iOS reopens a
   * turn on any item/started).
   */
  private settleSkills(turn: TurnContext): void {
    // Close the usage loop for the skills whose bodies went into this turn: the
    // injections were counted when the message was built, and this is where they
    // are graded. Sidecar-only — refresh an open Skills tab, but no
    // pendingSkillReload, since pi ignores non-skill files.
    if (turn.skillsSettled) return;
    turn.skillsSettled = true;
    // A skill handed over at a tool call (the bridge held the call back once with
    // its text) went into this turn as surely as an inlined one: count, grade and
    // route it the same way.
    const offered = new Set(turn.toolSkillsOffered ?? []);
    for (const slug of toolSkillsHandedOver(turn.trace).filter((s) => offered.has(s))) {
      const already = turn.skillsInjected ?? [];
      const record = already.some((s) => s.slug === slug) ? null : readSkillRecord(slug);
      if (!record) continue;
      turn.skillsInjected = [...already, { slug: record.slug, name: record.name, description: record.description, body: record.body, origin: record.origin }];
      recordInjections([slug]);
    }
    const injected = turn.skillsInjected ?? [];
    if (injected.length > 0) {
      // The model's own verdict first: a skill it reported as wrong is not one
      // it followed, whatever the tool overlap says, so it comes out of the
      // graded set before that set is recorded or routed on.
      const reported = reportedSkillIssues(turn.assistantText, injected);
      const failedSlugs = new Set(reported.map((i) => i.slug));
      const used = gradeSkillUse(injected, turn.trace, turn.assistantText).filter((slug) => !failedSlugs.has(slug));
      // The same verdicts route authoring: `snapshotTurnTrace` in settleTurn
      // reads these off the turn, so the settle pass gets the graded set
      // without a second pass over the trace. They must be assigned to `turn`
      // itself — the object handed to the snapshot — or the routing goes back to
      // being permanently empty, which is the bug this replaced.
      turn.skillsGradedUsed = used;
      turn.skillsReported = reported;
      recordGrades(
        injected.map((s) => s.slug),
        used,
        new Date(),
        reported
      );
      // `recordUses` still drives the human-facing "used N×" line in the Manage
      // panel, which predates the loop and means the same thing to a reader.
      if (used.length > 0) recordUses(used);
      this.emitEvent('skills/changed');
      // Only now does the strip get a row, and only for what the turn followed.
      // A row at load time showed every inlined skill as "used" — including the
      // ones the ranking got wrong and the model rightly ignored, which read as
      // Stem not knowing what it was doing.
      const bySlug = new Map(injected.map((s) => [s.slug, s]));
      this.announceSkills(turn, used.flatMap((slug) => bySlug.get(slug) ?? []));
    }
  }

  /**
   * Give the skills this turn followed a row each in the activity strip.
   *
   * Nothing was called — the steps went into the prompt before the model read the
   * message — but the strip is where a turn accounts for what went into it, and
   * "this answer came out of a saved procedure" was the one input it could not
   * show. Only followed skills get one (settleSkills): a loaded skill the model
   * ignored is an input that did nothing, and showing it advertised the ranking's
   * misses. A skill was invisible everywhere in the chat: no tool call, no bubble,
   * nothing but a reply that happened to follow steps written weeks ago.
   *
   * Started-then-completed, in that order and immediately, so the rows ride the
   * ordinary reducer instead of earning a special case in it. They are pushed
   * onto `turn.activity` too, which is the copy `recordTurnEntry` persists and
   * `readThread` replays — otherwise they would vanish on reopen.
   */
  private announceSkills(turn: TurnContext, skills: { slug: string; name: string }[]): void {
    for (const skill of skills) {
      const id = `skill-${turn.turnId}-${skill.slug}`;
      if (turn.activity.some((a) => a.id === id)) continue;
      turn.activity.push({ id, kind: 'skill', type: 'skill', name: skill.name, status: 'ok' });
      const params = { threadId: turn.threadId, turnId: turn.turnId, origin: turn.origin, ...(turn.isMail ? { mail: true } : {}) };
      this.emitEvent('item/started', { item: { type: 'skill', id, name: skill.name }, ...params });
      this.emitEvent('item/completed', { item: { type: 'skill', id, status: 'ok' }, ...params });
    }
  }

  private ensureWorkerStarted(worker: PiWorker): Promise<void> {
    if (worker.proc && worker.proc.running) return Promise.resolve();
    if (worker.starting) return worker.starting;
    // The breaker is POOL-wide: a broken install fails every spawn the same way,
    // and N workers each earning their own strikes would multiply the crash loop
    // by the pool size instead of stopping it.
    const cooldownLeft = this.cooldownUntil - Date.now();
    if (cooldownLeft > 0) {
      // Carry the cause forward: the spawn that opened the cooldown is the only
      // one that ever saw it, and every later call answers from here.
      return Promise.reject(new Error(
        `The pi backend keeps exiting right after startup; waiting ${Math.ceil(cooldownLeft / 1000)}s before ` +
        `trying again. Restarting the backend from Settings retries immediately.` +
        (this.lastStartError ? ` Last error: ${this.lastStartError}` : '')
      ));
    }
    worker.starting = this.startWorker(worker).finally(() => {
      worker.starting = null;
    });
    return worker.starting;
  }

  /**
   * Crash-loop accounting for one spawn generation (deduped: an exit event and a
   * failed startup probe for the same spawn count once). Rapid exits accumulate
   * strikes toward a cooldown; a process that lived a while resets them.
   */
  private noteProcessExit(gen: number, uptimeMs: number): void {
    if (this.strikedGen === gen) return;
    this.strikedGen = gen;
    if (uptimeMs >= PiRuntime.RAPID_EXIT_MS) {
      this.spawnStrikes = 0;
      return;
    }
    this.spawnStrikes += 1;
    if (this.spawnStrikes >= PiRuntime.SPAWN_STRIKE_LIMIT) {
      const backoffMs = Math.min(
        PiRuntime.COOLDOWN_MAX_MS,
        PiRuntime.COOLDOWN_BASE_MS * 2 ** (this.spawnStrikes - PiRuntime.SPAWN_STRIKE_LIMIT)
      );
      this.cooldownUntil = Date.now() + backoffMs;
      log('pi', `crash loop: ${this.spawnStrikes} rapid exits, pausing respawns`, { backoffMs });
      this.emitEvent('process/cooldown', { until: this.cooldownUntil, strikes: this.spawnStrikes });
    }
  }

  private async startWorker(worker: PiWorker): Promise<void> {
    const pi = await resolvePi();
    if (!pi) throw new Error('The pi backend could not be located.');
    await this.ensurePiHome();
    // The worker's private per-turn gate directory (STEM_GATE_DIR) must exist
    // before the child reads it; seed the search gate open so a worker that has
    // not run a turn yet matches the bridge's own default.
    await mkdir(worker.gateDir, { recursive: true });
    // Built per spawn: it names the machine the assistant is running on, and
    // carries the MDX syntax card only on an MDX worker. A
    // persona worker appends its role prompt here — spawn-time state, which
    // is why a persona owns a whole worker rather than a per-turn block.
    const systemPromptPath = await writeSystemPromptFile(
      worker.personaPrompt
        ? `${stemAssistantInstructions(worker.format)}\n\n${worker.personaPrompt}`
        : stemAssistantInstructions(worker.format),
      worker.gateDir
    );
    this.ensureMcpStatusWatcher();
    // Refresh the local-provider catalog (models.json) before the spawn: pi's RPC
    // mode reads the file once at startup and never again.
    this.lastLocalSyncAt = Date.now();
    await syncModelsConfig().catch((e) =>
      // pi reads models.json once, here, and never again for the life of the
      // process. A sync that did not land means the local server the user just
      // added is missing from the picker until the next restart — and naming it
      // with --provider is fatal at spawn, not merely unusable.
      degrade('pi.modelsConfig', 'spawned the backend against the last-synced provider catalog', e)
    );
    // Same deal for web search: pi-web-access reads its workflow setting once at
    // extension-init, so the config file has to be correct BEFORE the spawn.
    // quiet: readSettings() answers coerced defaults rather than rejecting, and
    // reports an unreadable settings.json itself under the `settings` scope.
    const settings = await readSettings().catch(() => null);
    if (settings) await writeWebSearchConfig(settings.webSearch).catch((e) =>
      // Same once-at-init read as models.json above: whatever this file says at
      // spawn is what pi-web-access does until the process is replaced, so a
      // failed write leaves web search configured the way it was two settings
      // changes ago and no later turn can correct it.
      degrade('pi.gates', 'spawned the backend on the previous web-search configuration', e)
    );
    const webAccess = await this.resolveWebAccessExtension();
    const { provider, modelId } = await this.resolveDefaultModel();

    const proc = new PiProcess({
      command: pi.command,
      prefixArgs: pi.prefixArgs,
      cwd: this.options.workspaceRoot,
      env: await this.sanitizedEnv(pi, worker.gateDir),
      args: [
        // Filesystem access: keep pi's read/edit/write built-ins (so the assistant can
        // open AND create/modify files in the Files folder). Exclude only `bash`
        // (arbitrary shell — a much larger surface, not needed for a chat assistant).
        // `--exclude-tools` (a denylist) is deliberate over a `--tools` allowlist: pi's
        // allowlist gates EXTENSION/custom tools too (verified in pi's agent-session.js
        // isAllowedTool), so `--tools` would silently drop stem-recall, the MCP router,
        // web_search, and the skills/admin tools. The browse tools grep/find/ls (which
        // pi leaves OFF by default, needed to explore connected folders) are instead
        // turned on at session_start via pi.setActiveTools in the bridge extension —
        // they stay registered under the denylist, just inactive until activated.
        '--exclude-tools',
        'bash',
        // Stem selects skills itself and inlines them into the per-turn context
        // (skills/inject.ts). pi's own discovery broadcasts every skill's
        // name+description into the SYSTEM prompt unconditionally, which is both
        // a duplicate of what we inject and the reason no precision signal could
        // exist before: an injection count identical for every skill measures
        // nothing. Turning it off is what makes the ranking loop possible.
        '--no-skills',
        '-e',
        piExtensionPath(),
        // Web search for every provider (web_search / source_check /
        // fetch_content / get_search_content), loaded as a second extension
        // alongside Stem's own bridge. Omitted entirely when
        // the vendored package can't be resolved — pi still runs, just without the
        // search tools, which beats failing the whole backend over a missing dep.
        ...(webAccess ? ['-e', webAccess] : []),
        '--provider',
        provider,
        '--model',
        modelId,
        '--append-system-prompt',
        // A file path, never the text: argv is readable by anyone on a Linux
        // host (see writeSystemPromptFile).
        systemPromptPath
      ]
    });
    worker.spawnedPersonaPrompt = worker.personaPrompt;
    worker.proc = proc;
    worker.currentModel = `${provider}/${modelId}`;
    // A fresh process starts a fresh session whose thinking level is unknown to us.
    worker.currentThinking = null;
    const gen = ++this.spawnGen;
    const spawnedAt = Date.now();
    log('pi', 'spawning backend', { provider, model: modelId, gen, worker: worker.id });

    proc.on('event', (ev: PiEvent) => this.onPiEvent(worker, ev));
    proc.on('stderr', (text: string) => {
      this.emitEvent('process/stderr', { text });
      log('pi.stderr', text.trim());
    });
    proc.on('exit', (info: { code: number | null; signal: string | null }) => this.onProcessExit(worker, proc, info, gen, spawnedAt));

    try {
      proc.start();
      // Probe readiness and capture the initial session id/file.
      const state = await proc.request({ type: 'get_state' }, PI_READY_TIMEOUT_MS);
      this.recordState(worker, state.data);
      this.lastStartError = null;
      // More than one worker alive: start retiring the extras once they idle.
      if (this.workers.length > 1) this.scheduleWorkerReaper();
    } catch (e) {
      // A spawn that never became ready must not linger half-alive: detach it so
      // ensureWorkerStarted() doesn't mistake it for a running backend, and count
      // it toward the crash-loop breaker (deduped with the exit handler above).
      if (worker.proc === proc) worker.proc = null;
      // quiet: the detach above is what stops ensureWorkerStarted() adopting this
      // child; dispose is the kill, and it carries its own SIGKILL backstop.
      void proc.dispose().catch(() => undefined);
      // A child that hung instead of exiting (readiness timeout) never went
      // through PiProcess's exit path, so its stderr hasn't been quoted yet —
      // attach it here so a startup failure always names its cause.
      const error = withStderrReason(e, proc.stderr);
      this.lastStartError = error.message;
      log('pi', 'backend failed to become ready', { error: error.message, gen, worker: worker.id });
      this.noteProcessExit(gen, Date.now() - spawnedAt);
      throw error;
    }
  }

  private onPiEvent(worker: PiWorker, ev: PiEvent): void {
    if (ev.type === 'extension_ui_request') {
      const id = ev.id as string;
      // Bridge notifications are fire-and-forget (no response needed). Nothing
      // consumes them since the web-search tee was retired — kept as an explicit
      // no-op so a notify never falls through to the approval routing below.
      if (ev.method === 'notify') return;
      // The bridge's MCP add/remove approval → route to Stem's McpApprovalCard.
      if (ev.method === 'confirm' && ev.title === ADMIN_APPROVAL_TITLE) {
        this.handleAdminApproval(worker, id, ev.message as string | undefined);
        return;
      }
      // The bridge's custom-instructions approval → route to the InstructionsApprovalCard.
      if (ev.method === 'confirm' && ev.title === INSTRUCTIONS_APPROVAL_TITLE) {
        this.handleInstructionsApproval(worker, id, ev.message as string | undefined);
        return;
      }
      // A scheduled-task tool round-trip (schedule_task / notify_user / …). The op
      // payload rides in `placeholder` (ctx.ui.input's second arg); we never show UI.
      if (ev.method === 'input' && ev.title === TASK_BRIDGE_TITLE) {
        this.handleTaskBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // A mail tool round-trip (send_mail / spawn_agent): routed to the mail
      // router with the conversation identity read from the worker's live turn.
      if (ev.method === 'input' && ev.title === MAIL_BRIDGE_TITLE) {
        this.handleMailBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // The run_command tool round-trip: policy + spawn happen in main (ExecService);
      // the held elicitation is answered when the command settles.
      if (ev.method === 'input' && ev.title === EXEC_BRIDGE_TITLE) {
        this.handleExecBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // The save_file tool round-trip: the copy happens here (files/save-file.ts).
      if (ev.method === 'input' && ev.title === SAVE_BRIDGE_TITLE) {
        this.handleSaveBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // The share_audio tool round-trip: the copy happens here (files/chat-audio.ts).
      if (ev.method === 'input' && ev.title === AUDIO_BRIDGE_TITLE) {
        this.handleAudioBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // generate_image references that are files: read here (files/image-refs.ts).
      if (ev.method === 'input' && ev.title === IMAGE_REF_BRIDGE_TITLE) {
        this.handleImageRefBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // The coding_agent tool round-trip: the whole harness turn runs in main
      // (HarnessService); the held elicitation is answered when it ends.
      if (ev.method === 'input' && ev.title === HARNESS_BRIDGE_TITLE) {
        this.handleHarnessBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // The `computer` tool round-trip: one screen action on the persona's
      // pinned Mac; the elicitation is held until the screenshot comes back.
      if (ev.method === 'input' && ev.title === COMPUTER_BRIDGE_TITLE) {
        this.handleComputerBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // The `browser` tool round-trip: one browser action on the pinned Mac.
      if (ev.method === 'input' && ev.title === BROWSER_BRIDGE_TITLE) {
        this.handleBrowserBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // An MCP server that runs on one of the user's own devices: the call
      // leaves this machine entirely (transport → that device's MCP host) and
      // the elicitation is held open until it comes back or times out.
      if (ev.method === 'input' && ev.title === DEVICE_MCP_BRIDGE_TITLE) {
        this.handleDeviceMcpBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // The manage_skill round-trip: the contract validator, the Off/Ask/Auto
      // policy, and the approval card all live in main, so the write happens
      // there and this request is held open until it settles.
      if (ev.method === 'input' && ev.title === SKILL_BRIDGE_TITLE) {
        this.handleSkillBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // `read` on a PDF: the bridge swaps pi's raw bytes for the text layer
      // extracted here, where pdf.js lives.
      if (ev.method === 'input' && ev.title === CHAT_BRIDGE_TITLE) {
        this.handleChatBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      if (ev.method === 'input' && ev.title === PEOPLE_BRIDGE_TITLE) {
        this.handlePeopleBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      if (ev.method === 'input' && ev.title === FILE_BRIDGE_TITLE) {
        this.handleFileBridgeRequest(worker, id, ev.placeholder as string | undefined);
        return;
      }
      // No UI for other dialogs yet — dismiss them safely.
      if (ev.method === 'confirm') worker.proc?.send({ type: 'extension_ui_response', id, confirmed: false });
      else if (ev.method === 'select' || ev.method === 'input' || ev.method === 'editor')
        worker.proc?.send({ type: 'extension_ui_response', id, cancelled: true });
      return;
    }
    if (ev.type === 'agent_settled') {
      this.settleLateRun(worker, ev.aborted === true);
      // THIS worker's pi is only NOW truly idle. agent_end can be followed by
      // post-run work that keeps its agent busy (auto-retry of transient provider
      // errors, context auto-compaction, extension-queued continuations) — a
      // prompt sent in that window is rejected with "Agent is already
      // processing". So the worker's send gate is released HERE, not at
      // agent_end (which stays the renderer's turn end).
      // A turn still live here announced a retry (agent_end willRetry) that never
      // materialized — settle it with its latched outcome so the renderer isn't
      // left on a forever-running turn.
      const leftover = worker.currentTurn;
      if (leftover) {
        const { events } = normalizePiEvent({ type: 'agent_end' }, leftover);
        for (const e of events) this.emitEvent(e.method, tagTurnEvent(e.params, leftover));
        this.settleTurn(worker, leftover, Date.now());
      }
      this.releaseForeground(worker);
      return;
    }
    // Post-run threshold compaction: pi checks context size AFTER agent_end (which
    // settled the turn here), so these events arrive with no live TurnContext.
    // Stamp a settled "condensed" row onto the just-finished bubble so the condense
    // is visible; compaction_start is skipped (nothing to animate on a settled turn).
    // Only while that turn's chat is still the loaded one: a `/compact` of
    // another chat on this worker must not stamp a row onto this one.
    if (
      !worker.currentTurn &&
      ev.type === 'compaction_end' &&
      worker.lastSettledTurn &&
      worker.lastSettledTurn.threadId === worker.activeThreadId
    ) {
      const { threadId, turnId } = worker.lastSettledTurn;
      const failed = ev.aborted === true || typeof ev.errorMessage === 'string';
      this.emitEvent('item/completed', {
        item: { type: 'compaction', id: `compaction-${turnId}-post`, status: failed ? 'error' : 'ok' },
        threadId,
        turnId
      });
      return;
    }
    if (!worker.currentTurn) {
      // No Stem turn is live, yet pi is running: an extension woke the agent
      // after the last turn settled (see PiWorker.lateRun).
      if (ev.type === 'agent_start') this.beginLateRun(worker);
      else if (ev.type === 'message_end' && worker.lateRun) {
        const msg = ev.message as PiMessage | undefined;
        const text = msg?.role === 'assistant' && msg.stopReason !== 'error' && msg.stopReason !== 'aborted' ? textOf(msg.content).trim() : '';
        if (text) worker.lateRun.text = text;
      }
      return;
    }
    const turn = worker.currentTurn;
    // Memory privacy, checked off the RAW event because the normalizer truncates
    // the path to a basename and loses the directory the match needs: a read
    // inside a memorize:false connected folder taints the turn so its assistant
    // reply never enters Recall.
    //
    // This used to also detect skill usage — a read/grep landing inside a skill's
    // folder. That signal is gone by construction now: bodies are inlined into the
    // turn, so nothing reads a SKILL.md any more. Usage is the injected-then-graded
    // loop instead (skills/grade.ts, flushed in settleTurn).
    if (ev.type === 'tool_execution_start') {
      const p = readToolPath(ev);
      if (p && !turn.memoryTainted && turn.privateRoots?.length && pathInsideAny(p, turn.privateRoots, this.options.workspaceRoot)) {
        this.taintTurn(turn);
      }
      // A tool is running, so pi will read a steer before its next model call:
      // hand over whatever mail waited for this moment (steerTurn).
      turn.toolsRunning = (turn.toolsRunning ?? 0) + 1;
      for (const steer of turn.steers ?? []) this.sendSteer(worker, turn, steer);
    } else if (ev.type === 'tool_execution_end') {
      turn.toolsRunning = Math.max(0, (turn.toolsRunning ?? 0) - 1);
      this.holdUnsavedImage(turn.threadId, ev);
    } else if (ev.type === 'message_start' && turn.steers?.length) {
      // The model is shown a steered mail as a user message of its own.
      const message = ev.message as { role?: string; content?: unknown } | undefined;
      if (message?.role === 'user') {
        const text =
          typeof message.content === 'string'
            ? message.content
            : Array.isArray(message.content)
              ? message.content.map((part: { text?: unknown }) => (typeof part?.text === 'string' ? part.text : '')).join('')
              : '';
        for (const steer of turn.steers) {
          if (!text.includes(`<!--stem:steer id="${steer.id}"-->`) || this.steersRead.get(steer.id) === true) continue;
          this.steersRead.set(steer.id, true);
          // The moment the model reads it: chat clients draw the steered message
          // into the running turn, and the chat queue drops its row.
          this.emitEvent('turn/steered', tagTurnEvent({
            threadId: turn.threadId,
            turnId: turn.turnId,
            steerId: steer.id,
            text: steer.message.replace(STEER_MARKER_RE, '')
          }, turn));
        }
      }
    }
    const { events, done } = normalizePiEvent(ev, turn);
    const now = Date.now();
    trackGeneration(turn.generation, ev, now);
    if (events.length) {
      if (turn.firstActivityAt === undefined) turn.firstActivityAt = now;
      if (turn.firstTokenAt === undefined && events.some((e) => e.method === 'item/agentMessage/delta')) {
        turn.firstTokenAt = now;
      }
      this.advancePhase(turn, events, now);
    }
    for (const e of events) {
      if (e.method === 'item/completed') this.bufferGeneratedImage(e.params);
      if (e.method === 'turn/completed') this.settleSkills(turn);
      this.emitEvent(e.method, tagTurnEvent(e.params, turn));
    }
    if (done) this.settleTurn(worker, turn, now);
  }

  /**
   * Pictures generate_image made per thread since the last take — what a mail
   * reply or a scheduled run's result carries (takeGeneratedImages). Refs
   * only; the bytes stay in the thread's session file.
   */
  private readonly generatedImages = new Map<string, GeneratedImageRef[]>();

  /**
   * "Ask about this window" chats → the MCP servers matched to the window's
   * app, set by the chat's first turn. In memory: after a restart a follow-up
   * turn falls back to find_tools, which still reaches the same tools.
   */
  private readonly windowServers = new Map<string, string[]>();

  private bufferGeneratedImage(params: unknown): void {
    const image = (params as { item?: { image?: GeneratedImageRef } } | undefined)?.item?.image;
    if (!image?.threadId) return;
    const list = this.generatedImages.get(image.threadId) ?? [];
    if (!list.some((i) => i.id === image.id)) list.push(image);
    this.generatedImages.set(image.threadId, list);
  }

  /**
   * Picture bytes from tool_execution_end, kept until the turn settles. pi
   * writes a tool result to the session only after EVERY call of a parallel
   * batch has finished, but the renderer fetches each picture the moment its
   * own call ends — without this, all but the last of three pictures made at
   * once read as gone until the chat was reopened.
   */
  private readonly unsavedImages = new Map<string, { mimeType: string; data: string }>();

  private holdUnsavedImage(threadId: string, ev: PiEvent): void {
    if (ev.isError === true) return;
    const result = ev.result as { content?: unknown; details?: unknown } | undefined;
    const message = { role: 'toolResult', toolName: ev.toolName, content: result?.content, details: result?.details };
    const made = stemImageOf(message);
    const bytes = made ? findImageInEntries([message], made.id) : null;
    if (made && bytes) this.unsavedImages.set(`${threadId}/${made.id}`, bytes);
  }

  /** The thread's generated images since the last take, then forgotten. */
  takeGeneratedImages(threadId: string): GeneratedImageRef[] {
    const list = this.generatedImages.get(threadId) ?? [];
    this.generatedImages.delete(threadId);
    return list;
  }

  /** The turn's stream is over (its terminal event just went out): flush timing,
   * ride out tee-recovered sources, and drop per-turn state. The worker's gate
   * is deliberately NOT released here — its pi may still be busy with post-run
   * work until agent_settled (see onPiEvent). */
  private settleTurn(worker: PiWorker, turn: TurnContext, now: number): void {
    turn.endedAt = now;
    // Every tool result is in the session file by agent_end.
    for (const key of this.unsavedImages.keys()) {
      if (key.startsWith(`${turn.threadId}/`)) this.unsavedImages.delete(key);
    }
    // Steered mail the model never read (the run ended first, or failed) must
    // not ride into this thread's NEXT prompt as a stale queued message: the
    // mail router redelivers it the ordinary way (steerConsumed says unread).
    if (turn.steers?.some((s) => s.sent && this.steersRead.get(s.id) !== true)) {
      worker.proc?.send({ type: 'clear_queue' });
    }
    // A computer-control run lives exactly as long as its turn: the Mac drops
    // its banner and helper now, whatever the turn's outcome was.
    if (turn.computerGrant) this.computerBridge?.endThread(turn.threadId);
    // The same for a browser run: the extension detaches and drops its markers.
    if (turn.browserGrant) this.browserBridge?.endThread(turn.threadId);
    if (turn.aborted) {
      log('pi.interrupt', 'turn ended aborted', {
        threadId: turn.threadId,
        turnId: turn.turnId,
        workerId: worker.id,
        cause: turn.abortRequested ? 'stem-interrupt-request' : 'unknown',
        hadAssistantText: !!turn.assistantText.trim(),
        elapsedMs: turn.startedAt === undefined ? undefined : now - turn.startedAt
      });
    }
    // A turn that produced no capturable assistant event still records its user
    // message — unless it ended tainted, in which case the held-back prompt is
    // simply dropped (memorize:false must keep the whole turn out of Recall).
    if (!turn.memoryTainted && turn.pendingUserCapture) {
      const pending = turn.pendingUserCapture;
      turn.pendingUserCapture = undefined;
      try {
        captureUserMessage({ threadId: turn.threadId, turnId: turn.turnId, text: pending.text, cwd: pending.cwd });
      } catch (e) {
        // The turn is over and nothing else will retry this: the prompt is simply
        // not in Recall, indistinguishable from a turn that was never asked.
        degrade('pi.capture', 'dropped one user message from Recall', e);
      }
      this.describeCapturedImages(turn, pending);
    }
    this.advancePhase(turn, [], now); // flush the trailing segment
    // Usually already done as turn/completed went out; this covers the turns
    // that end without one (aborts, leftovers). Before the timing write below,
    // which persists turn.activity, so the skill rows survive reopen.
    this.settleSkills(turn);
    this.reportTurnTiming(turn);
    // Web sources recovered by the tee ride out at turn end (the assistant
    // bubble exists by now, so the renderer can attach them).
    if (turn.sources.length) {
      this.emitEvent('turn/sources', { threadId: turn.threadId, turnId: turn.turnId, sources: turn.sources });
    }
    // The assistant may have created/patched a skill via manage_skill this turn;
    // detect it (the bridge bumps the rev marker) and reload after agent_settled.
    if (this.readSkillsRev() !== worker.skillsRevAtTurnStart) {
      this.pendingSkillReload = true;
      this.emitEvent('skills/changed');
    }
    worker.currentTurn = null;
    worker.lastSettledTurn = { threadId: turn.threadId, turnId: turn.turnId, ...(turn.isMail ? { isMail: true } : {}) };
    const snapshot = snapshotTurnTrace(turn, now);
    this.recentTurns.push(snapshot);
    if (this.recentTurns.length > RECENT_TURNS_KEPT) this.recentTurns.shift();
    // Hand the settled turn to main so the skills pass can look at it. In-process
    // and deliberately not on the event stream: the snapshot carries raw tool
    // arguments and results, which have no business crossing to the renderer.
    // Fire-and-forget — the pass makes a model call, and a turn must never wait
    // on it or fail because of it.
    if (this.onTurnSettled) {
      try {
        void this.onTurnSettled(snapshot);
      } catch (e) {
        // A throwing subscriber is its own problem, not this turn's — but the
        // skills pass then never sees this turn, so nothing grades or authors
        // from it and the turn is gone from the ring before anyone notices.
        degrade('pi.turnSettled', 'skipped the skills pass for one turn', e);
      }
    }
    // Count the turn against the thread's naming schedule, and let it re-name
    // itself if it has come due (server/chats/subject.ts owns the policy). Same
    // fire-and-forget contract as the skills pass above: an ordinary turn costs
    // nothing here, and the rare turn that does spend a model call must not hold
    // the settle up or break it. A scheduled run's thread is skipped outright:
    // it is hidden from every list and mostly deleted the moment it settles, so
    // a subject for it is a model call spent on a name nobody reads.
    if (turn.origin?.kind !== 'background') void this.nameThreadIfDue(turn.threadId);
    // Map this live turn's minted id to its persisted entry id so a later
    // fork/edit targets the right pi entry — and persist the turn's timing.
    void this.recordTurnEntry(worker, turn);
    // Interactive overflow self-heal: a turn that died because the context
    // outgrew the model's window leaves a thread where EVERY next send would
    // overflow again (pi's own compact-and-retry has been seen to fail
    // silently, and nobody should have to know to type `/compact`). Condense in
    // the background so the user's next message starts from a shrunken thread.
    // Queued behind the foreground gate, so a send the user fires first still
    // serializes correctly; the condense surfaces via the settled-turn
    // compaction activity row. Scheduled runs are excluded: each runs in a
    // thread of its own that nothing sends to again (and a silent run's thread
    // is deleted the moment it settles), so there is nothing to shrink for.
    if (turn.errored && !turn.isScheduled && isContextOverflowError(turn.errorMessage)) {
      log('pi', 'turn died on context overflow; condensing thread', { threadId: turn.threadId });
      void this.compactThread(turn.threadId).catch((error) =>
        log('pi', 'post-overflow condense failed', {
          threadId: turn.threadId,
          error: error instanceof Error ? error.message : String(error)
        })
      );
    }
  }

  /**
   * Attribute the interval since the last event to the phase that was active, then
   * switch to the phase the new events represent. The first interval (promptSent →
   * first event) is skipped because phase starts 'pending' — that wait is TTFT, not
   * thinking. Approximate: a tool's idle gap until the next event counts as tool time.
   */
  private advancePhase(turn: TurnContext, events: NormalizedEvent[], now: number): void {
    if (turn.phase !== 'pending' && turn.lastEventAt !== undefined) {
      const dt = now - turn.lastEventAt;
      if (turn.phase === 'thinking') turn.thinkingMs += dt;
      else if (turn.phase === 'tool') turn.toolMs += dt;
      else if (turn.phase === 'answer') turn.answerMs += dt;
    }
    const next = phaseOfEvents(events);
    if (next) turn.phase = next;
    turn.lastEventAt = now;
  }

  /**
   * Log a one-line latency breakdown for a finished turn and emit it as a
   * `turn/timing` event. Splits the wall time into pre-send work (build/recall,
   * which is dead time the user waits through before any response) vs. the model's
   * own time-to-first-token and generation, so a slow turn can be attributed.
   */
  private reportTurnTiming(turn: TurnContext): void {
    const { startedAt, promptSentAt, firstActivityAt, firstTokenAt, endedAt } = turn;
    if (startedAt === undefined || endedAt === undefined) return;
    const ms = (a?: number, b?: number): number | null =>
      a === undefined || b === undefined ? null : Math.round(b - a);
    const r = turn.recall ?? {};
    const breakdown: TurnTimingBreakdown = {
      threadId: turn.threadId,
      turnId: turn.turnId,
      ensureMs: turn.ensureMs ?? 0,
      buildMs: turn.buildMs ?? null,
      recall: {
        total: r.total ?? null,
        facts: r.facts ?? null,
        embed: r.embed ?? null,
        rerank: r.rerank ?? null,
        search: r.search ?? null
      },
      skillsMs: turn.skillsMs ?? null,
      worker: turn.workerTimings?.requests
        ? { waitMs: turn.workerTimings.waitMs, runMs: turn.workerTimings.runMs, sharedMs: turn.workerTimings.sharedMs }
        : null,
      thinkingMs: turn.thinkingMs,
      toolMs: turn.toolMs,
      answerMs: turn.answerMs,
      sendToFirstActivityMs: ms(promptSentAt, firstActivityAt),
      sendToFirstTokenMs: ms(promptSentAt, firstTokenAt),
      firstTokenToEndMs: ms(firstTokenAt, endedAt),
      totalMs: ms(startedAt, endedAt),
      outputTokens: turn.generation.ms > 0 ? turn.generation.tokens : null,
      generationMs: turn.generation.ms > 0 ? turn.generation.ms : null
    };
    const fmt = (n: number | null): string => (n === null ? '—' : `${n}ms`);
    const recallStr =
      r.total === undefined
        ? ''
        : ` recall=${fmt(r.total ?? null)}[facts=${fmt(r.facts ?? null)} embed=${fmt(r.embed ?? null)}` +
          ` rerank=${fmt(r.rerank ?? null)} search=${fmt(r.search ?? null)}]`;
    const w = breakdown.worker;
    // The local worker's side of recall and skills: time its runs took (summed),
    // how much of that ran beside another run in its process, and the wall time
    // the turn had a request out with none of its own runs going (worker-timings.ts).
    const workerStr = w ? ` worker[run=${w.runMs}ms shared=${w.sharedMs}ms wait=${w.waitMs}ms]` : '';
    // Where the build's own wall time went (buildMessage's stage marks).
    const stagesStr = turn.buildStages
      ? ` stages[${Object.entries(turn.buildStages).map(([k, v]) => `${k}=${v}ms`).join(' ')}]`
      : '';
    const line =
      `build=${fmt(breakdown.buildMs)}${recallStr} skills=${fmt(breakdown.skillsMs)}${workerStr}${stagesStr} ` +
      `think=${fmt(breakdown.thinkingMs)} tools=${fmt(breakdown.toolMs)} answer=${fmt(breakdown.answerMs)} ` +
      `send→first=${fmt(breakdown.sendToFirstTokenMs)} ` +
      `first→end=${fmt(breakdown.firstTokenToEndMs)} total=${fmt(breakdown.totalMs)}` +
      (breakdown.outputTokens !== null && breakdown.generationMs !== null
        ? ` gen=${breakdown.outputTokens}tok/${breakdown.generationMs}ms` +
          `(${Math.round(breakdown.outputTokens / (breakdown.generationMs / 1000))}tok/s)`
        : '') +
      (breakdown.ensureMs ? ` (ensure=${breakdown.ensureMs}ms)` : '');
    console.log(`[turn timing] ${line}`);
    // Also to stem.log, with the per-tool split. console.log only reaches a dev
    // terminal, so a shipped build left no trace of where a slow turn went — a
    // two-minute web-search turn logged nothing at all.
    log('perf', `turn ${line}`, slowestTools(turn));
    // Stash for recordTurnEntry to persist once the turn's entry id resolves.
    turn.timing = breakdown;
    this.emitEvent('turn/timing', breakdown);
  }

  private async recordTurnEntry(worker: PiWorker, turn: TurnContext): Promise<void> {
    try {
      if (!worker.proc || worker.activeThreadId !== turn.threadId) return;
      const fm = await worker.proc.request({ type: 'get_fork_messages' });
      const entries = (fm.data as { messages?: { entryId: string }[] } | undefined)?.messages ?? [];
      const last = entries[entries.length - 1];
      if (!last) return;
      this.turnEntryIds.set(turn.turnId, last.entryId);
      // Which version of the persona / skills / memory code ran this turn — the
      // stamp a debugging pass filters on. Written before timing so a turn that
      // never produced a breakdown still says what produced it.
      upsertTurnSystem({ turnEntryId: last.entryId, threadId: turn.threadId, sys: systemVersion() });
      // Persist timing keyed by the turn's USER entry id (get_fork_messages lists
      // user messages only) — readThread looks the turn's bubble up by it on reopen.
      const b = turn.timing;
      if (b) {
        upsertTurnTiming({
          turnEntryId: last.entryId,
          threadId: turn.threadId,
          totalMs: b.totalMs,
          thinkingMs: b.thinkingMs,
          toolMs: b.toolMs,
          answerMs: b.answerMs,
          ttftMs: b.sendToFirstTokenMs,
          buildMs: b.buildMs,
          recallMs: b.recall.total,
          outputTokens: b.outputTokens,
          generationMs: b.generationMs,
          stages: {
            recallFactsMs: b.recall.facts,
            recallEmbedMs: b.recall.embed,
            recallRerankMs: b.recall.rerank,
            recallSearchMs: b.recall.search,
            skillsMs: b.skillsMs,
            workerWaitMs: b.worker?.waitMs ?? null,
            workerRunMs: b.worker?.runMs ?? null,
            workerSharedMs: b.worker?.sharedMs ?? null
          }
        });
      }
      // Persist the turn's tool activity + web sources next to the timing (same
      // entry-id keying) so activity rows survive reopen.
      if (turn.activity.length || turn.sources.length) {
        upsertTurnActivity({
          turnEntryId: last.entryId,
          threadId: turn.threadId,
          payload: { activity: turn.activity, sources: turn.sources }
        });
      }
    } catch (e) {
      // Rollback/fork surfaces a clear error when the entry id is unresolved, but
      // the timing and activity rows are a different loss: they are simply never
      // written, and the turn reopens looking like it ran no tools and took no time.
      degrade('pi.turnEntry', 'left the turn without its persisted timing and activity', e);
    }
  }

  /** Resolve a renderer turnId to a pi session entry id (identity for reloaded threads). */
  private resolveEntryId(turnId: string): string {
    return this.turnEntryIds.get(turnId) ?? turnId;
  }

  /** This worker's pi is idle again (agent_settled, or a prompt that never
   * started): release its send gate and apply any deferred bridge reload.
   * Reloading here — after pi's post-run continuations, and only once NO worker
   * is streaming — means the restart can kill neither an in-flight auto-retry
   * nor another worker's live turn. */
  private releaseForeground(worker: PiWorker): void {
    worker.gate.finishTurn();
    worker.lastUsedAt = Date.now();
    this.pumpCapacityWaiters();
    // An approved MCP add/remove, or a skill written this turn, takes effect by
    // reloading the bridge after the turn (restarting mid-turn would kill the
    // in-flight conversation, and deferring keeps the prompt cache valid). With
    // a pool the barrier is "every turn", not just this one: the flags stay set
    // until the last streaming worker settles, whose release applies them.
    if ((this.pendingMcpReload || this.pendingSkillReload) && !this.isTurnRunning()) {
      this.pendingMcpReload = false;
      this.pendingSkillReload = false;
      void this.configMcpServerReload().catch((e) =>
        // Both flags are cleared above, so this is the only attempt: an approved
        // MCP change or a skill written this turn stays out of the bridge until
        // something else restarts it, and the turn that authored it reported
        // success.
        degrade('pi.mcpAdmin', 'left the deferred MCP and skill reload unapplied', e)
      );
    }
  }

  /** A turn that failed before pi accepted the prompt: no agent run started, so no
   * agent_settled will come — drop the turn AND release the gate right away. */
  private finishTurn(worker: PiWorker): void {
    worker.currentTurn = null;
    this.releaseForeground(worker);
  }

  /** Read the skills revision marker the bridge bumps on every skill write. */
  private readSkillsRev(): string {
    try {
      return readFileSync(join(skillsRoot(), SKILLS_REV_FILE), 'utf8');
    } catch {
      // quiet: there is no marker until the bridge writes one, and both reads of
      // it in a turn come through here — an unreadable marker compares equal to
      // itself, which is the same answer as "no skill was written".
      return '';
    }
  }

  /**
   * Apply skill changes made out-of-band (the background curator writes SKILL.md
   * files directly). Reloads now when idle, or defers to turn end if a turn is
   * mid-flight. Also notifies the UI so the skills list refreshes.
   */
  async requestSkillReload(): Promise<void> {
    this.emitEvent('skills/changed');
    if (this.isTurnRunning()) {
      this.pendingSkillReload = true;
      return;
    }
    await this.restartPool();
  }

  /**
   * The bridge asked (via a sentinel confirm) to apply an assistant-proposed MCP
   * add/remove. Hold the request open and surface it as Stem's McpApprovalCard;
   * resolveAdminApproval answers it once the user decides (or a timeout declines).
   */
  private handleAdminApproval(worker: PiWorker, id: string, message: string | undefined): void {
    let proposal: {
      action?: string;
      name?: string;
      input?: McpServerInput;
      patch?: McpServerPatch;
      before?: McpAdminProposal['before'];
    } | null = null;
    try {
      proposal = JSON.parse(message ?? '{}');
    } catch (e) {
      // Falls through to the decline below, and a decline is all the assistant is
      // told — indistinguishable from the user having refused the change.
      degrade('pi.mcpAdmin', 'declined an MCP change whose proposal did not parse', e);
    }
    if (!proposal || (proposal.action !== 'add' && proposal.action !== 'remove' && proposal.action !== 'edit')) {
      worker.proc?.send({ type: 'extension_ui_response', id, confirmed: false });
      return;
    }
    this.adminApprovals.add(id);
    const card: McpAdminProposal = {
      id,
      threadId: worker.currentTurn?.threadId ?? '',
      action: proposal.action,
      input: proposal.input,
      name: proposal.name,
      ...(proposal.action === 'edit' ? { patch: proposal.patch, before: proposal.before } : {})
    };
    // Keep the full mutation (including credentials) only in main-memory for the
    // accepted writer. Renderer approval cards need presence/keys, never values.
    const requestProcess = worker.proc;
    this.adminApprovalProposals.set(id, { proposal: card, process: requestProcess });
    // Mask only what is named like a credential. Anything else is shown, because
    // NODE_OPTIONS or PATH change what the approved command actually runs.
    const masked = (values: Record<string, string> | undefined) =>
      values
        ? Object.fromEntries(Object.entries(values).map(([key, v]) => [key, looksLikeMcpSecret(key) ? '********' : v]))
        : undefined;
    const displayInput = card.input
      ? {
          ...card.input,
          ...(card.input.oauthClientSecret ? { oauthClientSecret: '********' } : {}),
          ...(card.input.headers
            ? { headers: Object.fromEntries(Object.keys(card.input.headers).map((key) => [key, '********'])) }
            : {}),
          ...(card.input.env ? { env: masked(card.input.env) } : {})
        }
      : undefined;
    const displayPatch = card.patch
      ? {
          ...card.patch,
          ...(card.patch.env ? { env: masked(card.patch.env) } : {}),
          ...(card.patch.headers ? { headers: masked(card.patch.headers) } : {})
        }
      : undefined;
    this.emitEvent('mcp/admin/approvalRequest', {
      ...card,
      input: displayInput,
      ...(displayPatch ? { patch: displayPatch } : {})
    });
    setTimeout(() => {
      if (this.settleAdminApproval(id)) {
        requestProcess?.send({ type: 'extension_ui_response', id, confirmed: false });
      }
    }, 120_000);
  }

  /**
   * The bridge asked (via a sentinel confirm) to apply an assistant-proposed
   * custom-instructions change. Hold the request open and surface it as the
   * InstructionsApprovalCard; resolveInstructionsApproval answers once the user
   * decides (or a timeout declines). Main writes settings.json on accept.
   */
  private handleInstructionsApproval(worker: PiWorker, id: string, message: string | undefined): void {
    let proposal: { action?: string; incomingText?: string; surface?: string } | null = null;
    try {
      proposal = JSON.parse(message ?? '{}');
    } catch (e) {
      // Same shape as handleAdminApproval: the assistant sees a refusal it will
      // report to the user as theirs, when nobody was ever shown a card.
      degrade('pi.instructions', 'declined a custom-instructions change whose proposal did not parse', e);
    }
    const action = proposal?.action;
    if (action !== 'append' && action !== 'replace' && action !== 'clear') {
      worker.proc?.send({ type: 'extension_ui_response', id, confirmed: false });
      return;
    }
    this.instructionsApprovals.add(id);
    const requestProcess = worker.proc;
    this.instructionsApprovalProcesses.set(id, requestProcess);
    const card: InstructionsProposal = {
      id,
      threadId: worker.currentTurn?.threadId ?? '',
      action,
      incomingText: typeof proposal?.incomingText === 'string' ? proposal.incomingText : '',
      suggestedSurface: proposal?.surface === 'quickChat' ? 'quickChat' : proposal?.surface === 'main' ? 'main' : undefined
    };
    this.emitEvent('instructions/approvalRequest', card);
    setTimeout(() => {
      if (this.settleInstructionsApproval(id)) {
        requestProcess?.send({ type: 'extension_ui_response', id, confirmed: false });
      }
    }, 120_000);
  }

  /** Start a fresh session on `worker`; returns its sessionId. */
  private async newSession(worker: PiWorker): Promise<string> {
    const created = await worker.proc!.request({ type: 'new_session' });
    if (!created.success) throw new Error(created.error ?? 'pi could not start a new chat.');
    // A fresh pi session resets the active model to the spawn default — invalidate the
    // mirrors so the next applyModel/setThinking re-issue their RPCs.
    worker.currentModel = null;
    worker.currentThinking = null;
    worker.activeThreadId = null;
    const state = await worker.proc!.request({ type: 'get_state' });
    if (!state.success) throw new Error(state.error ?? 'pi could not read the new chat state.');
    const id = this.recordState(worker, state.data);
    if (!id) throw new Error('pi did not return a session id.');
    worker.activeThreadId = id;
    return id;
  }

  /**
   * A thread pre-created by createThread (Quick Chat) whose worker moved to
   * another session before its first prompt. pi writes nothing until the first
   * message, so the session is gone from pi — and minting a new one ran the
   * turn under an id the client had never seen: its events went nowhere, the
   * window assistant's chat said Working… forever, and the sidebar showed the
   * question twice. Write the header pi would have written at the path it
   * reported, so switch_session brings back the very id the client holds.
   */
  private async restorePreCreatedSession(threadId: string): Promise<string | null> {
    const planned = this.unnamedThreads.has(threadId) ? this.sessionFiles.get(threadId) : undefined;
    if (!planned) return null;
    // A worker still showing the unwritten session would later try to create
    // the same file and fail; make it load the restored one instead.
    for (const w of this.workers) if (w.activeThreadId === threadId) w.activeThreadId = null;
    const header = {
      type: 'session',
      version: 3,
      id: threadId,
      timestamp: new Date().toISOString(),
      cwd: this.options.workspaceRoot
    };
    try {
      await mkdir(dirname(planned), { recursive: true });
      await writeFile(planned, `${JSON.stringify(header)}\n`, { flag: 'wx' });
    } catch (e) {
      // Already there: pi (or an earlier start) wrote it — switching to it is right.
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
        degrade('pi.session', 'could not restore a pre-created chat; its first turn runs under a new id', e);
        return null;
      }
    }
    return planned;
  }

  /** Make `threadId` the worker's active session, switching to its file if needed. */
  private async ensureActive(worker: PiWorker, threadId: string): Promise<string> {
    if (worker.activeThreadId === threadId) return threadId;
    const file = (await this.resolveSessionFile(threadId)) ?? (await this.restorePreCreatedSession(threadId));
    if (!file) {
      // Unknown thread: start fresh. The caller gets a different id back.
      const id = await this.newSession(worker);
      return id;
    }
    await repairMissingSessionCwd(file, this.options.workspaceRoot);
    const switched = await worker.proc!.request({ type: 'switch_session', sessionPath: file });
    if (!switched.success) throw new Error(switched.error ?? `pi could not switch to chat "${threadId}".`);
    // The switch does NOT restore the session's persisted model/thinking: pi only
    // restores them when no CLI --model was given, and we always spawn with one, so
    // every rebuild resets to the spawn default. Invalidate the mirrors; callers
    // needing the thread's model must re-apply it (interactive turns pass
    // input.model).
    worker.currentModel = null;
    worker.currentThinking = null;
    worker.activeThreadId = threadId;
    return threadId;
  }

  /**
   * `/compact [instructions]`: condense the chat's history now instead of waiting
   * for pi to hit its threshold. Refused while the chat has a reply streaming —
   * pi's compact aborts whatever its session is running, so going ahead would
   * silently kill that reply. A send fired while the condense runs queues behind
   * it on the worker gate and starts from the shorter history.
   */
  async compactChat(threadId: string, instructions?: string): Promise<CompactChatResult> {
    if (this.turnWorker(threadId)) throw new Error('Wait for the reply to finish, then compact.');
    return this.compactThread(threadId, instructions?.trim() || undefined);
  }

  /**
   * Condense a thread's context via pi's manual compact — `/compact`, and the
   * interactive overflow self-heal (see settleTurn). Serialized behind the
   * foreground gate like a turn.
   */
  private async compactThread(threadId: string, instructions?: string): Promise<CompactChatResult> {
    return this.withThreadWorker(threadId, async (w) => {
      await this.ensureWorkerStarted(w);
      await this.ensureActive(w, threadId);
      // withThreadWorker always lands on a plain worker, so a persona chat can
      // still be loaded on its persona worker. That copy never sees the entry
      // appended here, and its next turn would carry on from the uncondensed
      // leaf — make it reload the file instead.
      for (const other of this.workers) if (other !== w && other.activeThreadId === threadId) other.activeThreadId = null;
      const res = await w.proc!.request(
        { type: 'compact', ...(instructions ? { customInstructions: instructions } : {}) },
        COMPACT_TIMEOUT_MS
      );
      if (!res.success) throw new Error(res.error ?? 'pi could not condense the chat.');
      const data = res.data as { tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
      return {
        tokensBefore: typeof data?.tokensBefore === 'number' ? data.tokensBefore : null,
        tokensAfter: typeof data?.estimatedTokensAfter === 'number' ? data.estimatedTokensAfter : null
      };
    });
  }

  private async applyModel(worker: PiWorker, model: string): Promise<void> {
    if (model === worker.currentModel) return;
    const { provider, modelId } = this.parseModel(model);
    const res = await worker.proc!.request({ type: 'set_model', provider, modelId });
    if (!res.success) throw new Error(res.error ?? `pi could not select model "${model}".`);
    worker.currentModel = model;
  }

  private async setThinking(worker: PiWorker, effort: string): Promise<void> {
    const level = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort) ? effort : 'medium';
    if (level === worker.currentThinking) return;
    // quiet: the mirror is left untouched, so the next turn re-issues this
    // rather than believing the level took. A request that rejects rather than
    // answering unsuccessfully means the process is gone or wedged, and the
    // prompt immediately after fails out loud on the same process.
    const res = await worker.proc!.request({ type: 'set_thinking_level', level }).catch(() => null);
    if (res?.success) worker.currentThinking = level;
  }

  private parseModel(model: string): { provider: string; modelId: string } {
    const i = model.indexOf('/');
    if (i === -1) return { provider: DEFAULT_PROVIDER, modelId: model };
    return { provider: model.slice(0, i), modelId: model.slice(i + 1) };
  }

  /**
   * The app-level default model: the persisted post-onboarding choice (matched to
   * the provider the user signed in with), else the built-in codex constant.
   */
  private async resolveDefaultModel(): Promise<{ provider: string; modelId: string }> {
    try {
      const { defaults } = await readSettings();
      if (defaults.model) {
        const parsed = this.parseModel(defaults.model);
        // A default naming a local provider that is no longer registered (the
        // user disconnected it, or its server was down when models.json was last
        // synced) is not just unusable — pi exits 1 when a spawn names a provider
        // it doesn't know, so honouring it here would take every OTHER provider
        // down with it, listModels included. Since onAuthenticated() re-picks the
        // default from a live model list, and that list needs a running backend,
        // a stale default would otherwise be unrecoverable from inside the app.
        if (await providerIsSpawnable(parsed.provider)) return parsed;
        log('pi', 'default model names an unregistered provider; using the built-in default', {
          model: defaults.model
        });
      }
    } catch (e) {
      // Settings unreadable → constant. The model the user picked at onboarding
      // is quietly not the one answering, on every chat they start from here.
      degrade('pi.defaultModel', 'used the built-in default model', e);
    }
    return { provider: DEFAULT_PROVIDER, modelId: DEFAULT_MODEL };
  }

  /** Assemble the prompt: prepend recall/files/format context (pi has no per-turn
   * context field). `turn` is the live TurnContext this prompt is for — passed
   * explicitly because, with parallel turns, "the current turn" is per worker. */
  /**
   * selectSkills options for a turn. Shared with prefetchTurn: a draft asks the
   * cross-encoder and the picker exactly what its turn will, or its answers
   * would never be the ones the turn looks up.
   */
  private turnSkillOptions(
    previousUserMessages: string[],
    alreadyLoaded: ReturnType<typeof loadedSkillNames>,
    liveTexts: string[],
    opts?: { rerankOpts?: RerankOptions; signal?: AbortSignal }
  ): Parameters<typeof selectSkills>[2] {
    return {
      usage: skillUsageLookup(),
      previousUserMessages,
      alreadyLoaded,
      // A skill the chat lists already is not listed again.
      alreadyListed: listedSkillLines(liveTexts),
      pick: this.skillPicker(opts?.signal),
      ...(opts?.rerankOpts ? { rerankOpts: opts.rerankOpts } : {})
    };
  }

  /**
   * Run the retrieval a turn with this text would run (query embedding, fact
   * and skill scoring, the skill picker) while the user is still typing, so
   * the turn finds the answers remembered (recall/result-memo.ts) when the
   * text is sent as it was. Nothing is recorded, injected or returned. One
   * draft at a time; a newer draft (or a real turn with different text)
   * aborts the in-flight draft immediately so stale GTE pairs never block Send.
   */
  prefetchTurn(input: DraftPrefetch): void {
    const threadId = input.threadId ?? null;
    if (
      this.activePrefetch &&
      (this.activePrefetch.text !== input.text || this.activePrefetch.threadId !== threadId)
    ) {
      this.activePrefetch.controller.abort();
      this.activePrefetch = null;
    }
    this.prefetchNext = input;
    if (this.prefetchBusy) return;
    this.prefetchBusy = true;
    void (async () => {
      try {
        while (this.prefetchNext) {
          const next = this.prefetchNext;
          this.prefetchNext = null;
          await this.prefetchOnce(next).catch((error: unknown) => {
            // quiet: the turn itself computes whatever the draft did not; it only waits longer.
            log('pi', 'draft prefetch failed', { error: error instanceof Error ? error.message : String(error) });
          });
        }
      } finally {
        this.prefetchBusy = false;
      }
    })();
  }

  private prefetchBusy = false;
  private prefetchNext: DraftPrefetch | null = null;
  private activePrefetch: { text: string; threadId: string | null; controller: AbortController } | null = null;

  /**
   * Align any in-flight draft prefetch with a real turn starting now:
   * - Different text/thread → abort the draft so its remaining GTE pairs and
   *   skill picker stop immediately instead of blocking this turn.
   * - Exact match → detach it so a later keystroke cannot abort the shared
   *   in-flight pairs that this turn is about to reuse (gte-memory.ts promotes
   *   the shared rerank to turn priority on hit).
   */
  private reconcilePrefetchForTurn(threadId: string | null, text: string): void {
    // Drop any queued draft waiting behind the current one; a real turn takes precedence.
    this.prefetchNext = null;
    const active = this.activePrefetch;
    if (!active) return;
    if (active.text === text && active.threadId === threadId) {
      this.activePrefetch = null;
      return;
    }
    active.controller.abort();
    this.activePrefetch = null;
  }

  private async prefetchOnce(input: DraftPrefetch): Promise<void> {
    const text = input.text;
    if (!text.trim() || text.trim().startsWith('/')) return;
    const threadId = input.threadId ?? null;
    // A reply is running: the history the turn will read is not written yet.
    if (threadId && this.turnWorker(threadId)) return;
    // quiet: an unreadable chat store counts as private, as isPrivateTurn does.
    const isPrivate = threadId ? await isChatPrivate(threadId).catch(() => true) : input.private === true;
    if (isPrivate) return;
    const controller = new AbortController();
    const entry = { text, threadId, controller };
    this.activePrefetch = entry;
    const { signal } = controller;
    const rerankOpts: RerankOptions = { priority: 'prefetch', signal };
    try {
      const history = threadId ? await this.draftHistory(threadId) : undefined;
      if (signal.aborted) return;
      const previousUserMessages = history !== undefined ? previousFactUserMessages(history) : [];
      const liveTexts = history === undefined ? [] : liveUserTexts(history);
      const skills = selectSkills(
        text,
        listSkillRecords(),
        this.turnSkillOptions(previousUserMessages, loadedSkillNames(history), liveTexts, { rerankOpts, signal })
      );
      const recall = isRecallEnabled() && input.recall !== false
        ? getFactRerankClient().then((factReranker) =>
            signal.aborted
              ? null
              : buildRecallContext(text, {
                  currentThreadId: threadId ?? undefined,
                  rerankOpts,
                  ...turnRecallQuery(factReranker, previousUserMessages)
                })
          )
        : null;
      await Promise.all([skills, recall]);
    } finally {
      if (this.activePrefetch === entry) this.activePrefetch = null;
    }
  }

  /**
   * Kick off skill selection and recall for a brand-new interactive chat before
   * the pi worker has started or created a session. Inputs are identical to
   * buildMessage on a new chat (empty history, no excluded thread), so the
   * resulting prompt is byte-identical while worker spawn / newSession /
   * applyModel overlap with embedding and reranking.
   */
  private startNewChatPrep(input: StartTurnInput, isPrivate: boolean): EarlyNewChatPrep {
    const controller = new AbortController();
    const { signal } = controller;
    const rerankOpts: RerankOptions = { priority: 'turn', signal };
    const recallTimings: RecallTimings = {};
    const workerTimings = newWorkerTimings();
    const skillsStart = Date.now();
    const skillRecords = listSkillRecords();
    const skillSelection = withWorkerTimings(workerTimings, () =>
      selectSkills(
        input.input,
        skillRecords,
        this.turnSkillOptions([], new Set<string>(), [], { rerankOpts, signal })
      )
    ).then(
      (selection) => ({ selection, error: null as unknown }),
      (error: unknown) => ({ selection: null, error })
    );
    let userSummary: string | null = null;
    let memoryTopics: string | null = null;
    const chosen: { facts: Fact[]; tier: FactTier; gateModel?: string | null } = { facts: [], tier: 'all' };
    const flags: { privateDocsInjected?: boolean } = {};
    const injectedDocs: InjectedDocRef[] = [];
    let recallPromise: Promise<string | null> | null = null;
    if (isRecallEnabled() && input.persona?.recall !== false && !isPrivate) {
      try {
        userSummary = userProfileContext({ situation: true });
      } catch (error) {
        degrade('pi.profile', "sent the turn without the user's summary", error);
      }
      try {
        memoryTopics = memoryTopicsContext();
      } catch (error) {
        degrade('pi.recall', 'sent the turn without the list of memory topics', error);
      }
      recallPromise = withWorkerTimings(workerTimings, async () => {
        const factReranker = await getFactRerankClient();
        if (signal.aborted) return null;
        return buildRecallContext(input.input, {
          currentThreadId: undefined,
          contact: null,
          timings: recallTimings,
          chosen,
          flags,
          injectedDocs,
          rerankOpts,
          ...turnRecallQuery(factReranker, [])
        });
      });
      // quiet: hold rejection until buildMessage awaits recallPromise so an early cancel does not raise an unhandled rejection.
      recallPromise.catch(() => undefined);
    }
    return {
      recallTimings,
      workerTimings,
      skillsStart,
      skillRecords,
      skillSelection,
      userSummary,
      memoryTopics,
      recallPromise,
      chosen,
      flags,
      injectedDocs,
      abort: () => controller.abort()
    };
  }

  /**
   * The chat's history as buildMessage will read it: from the pi worker that
   * holds the session when one is idle on it, else from the session file
   * (following its last entry, which is the active leaf for a chat nobody
   * branched). A guess that differs from what the turn reads costs only the
   * reuse: its queries are different keys.
   */
  private async draftHistory(threadId: string): Promise<unknown> {
    const live = this.workers.find((w) => w.proc?.running && w.activeThreadId === threadId && !w.currentTurn);
    if (live?.proc) {
      try {
        const snapshot = await live.proc.request({ type: 'get_entries' }, 2_000);
        if (live.activeThreadId === threadId) return snapshot.data;
      } catch {
        // quiet: the session file below answers the same question.
      }
    }
    const file = await this.resolveSessionFile(threadId);
    if (!file) return undefined;
    // A chat full of pictures can be hundreds of megabytes; not worth reading for a draft.
    if ((await stat(file)).size > DRAFT_HISTORY_MAX_BYTES) return undefined;
    const entries: unknown[] = [];
    let leafId: string | null = null;
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as { id?: unknown; parentId?: unknown };
        if (typeof entry.id !== 'string' || !('parentId' in entry)) continue;
        entries.push(entry);
        leafId = entry.id;
      } catch {
        // quiet: a torn last line (pi still appending) is not an entry yet.
      }
    }
    return { entries, leafId };
  }

  private async buildMessage(
    input: StartTurnInput,
    threadId: string,
    turn: TurnContext | null,
    turnId?: string,
    worker?: PiWorker,
    opts?: { isNewThread?: boolean; earlyNewChatPrep?: EarlyNewChatPrep }
  ): Promise<{ message: string; images: PiImageContent[] }> {
    const recallTimings: RecallTimings | undefined = turn?.recall;
    const stages = new BuildStageClock();
    // Context that depends on neither recall nor skills starts now and is
    // awaited where its block goes, so it is read while the retrieval models
    // work instead of after them. Same inputs, same order in the message: only
    // when the reads happen changes. A read that fails still fails the turn at
    // its own place (early() holds the rejection until then).
    const earlyFiles = early(buildFilesContext());
    const earlyConnected = early(buildConnectedFoldersContext());
    const earlyCatalog = early(buildMcpCatalogContext(input.persona?.mcpServers ?? null));
    const earlyCodingChoices = turn?.codingGrant?.kind === 'chat' && turn.codingGrant.target === null
      // quiet: without the list the model can still ask the user, and a wrong pick is refused with the options attached.
      ? codingChoicesText(input.originDeviceId).catch(() => '') : null;
    const earlyComputerChoices = turn?.computerGrant?.kind === 'chat' && turn.computerGrant.device === null
      // quiet: same as the coding list above.
      ? computerChoicesText(input.originDeviceId).catch(() => '') : null;
    const earlyBrowserChoices = turn?.browserGrant?.kind === 'chat' && turn.browserGrant.device === null
      // quiet: same as the coding list above.
      ? browserChoicesText(input.originDeviceId).catch(() => '') : null;
    const earlySettings = early(readSettings());
    const earlyAttachments = early(resolveAttachments(input.attachments ?? []));
    const blocks: string[] = [];
    // The user's standing custom instructions — an AUTHORITATIVE block, first and
    // distinct from recall (which is explicitly "not instructions"). Already resolved
    // per surface by the caller (main vs Quick Chat). Empty → no block.
    const standing = input.instructions?.trim();
    if (standing) {
      blocks.push(
        `Standing instructions from the user (high-priority directives — follow them in every reply; ` +
          `they override your default behavior for verbosity, output format, and component usage; only the ` +
          `user's current message and safety take precedence):\n${standing}`
      );
    }
    // Private chat: say so, once per turn, so the model neither promises to
    // remember (the explicit-remember fast path is off here) nor wonders why
    // it recalls nothing. Kept to one line — it is a fact about the session,
    // not an instruction about the task.
    if (turn?.isPrivate) {
      blocks.push(
        'This is a private chat: nothing said here is saved to memory, and no memory of the user is available ' +
          'to you in it. If asked to remember something, say that this chat is private and it will not be kept.'
      );
    }
    // The chat's pinboard: what the user chose to keep in view. Every turn, so
    // it outlives pi compacting a long thread. Private chats included — the
    // pins are the user's explicit content, and nothing here reaches Recall.
    try {
      const pinned = buildPinsContext(threadId);
      if (pinned) blocks.push(pinned);
    } catch (error) {
      degrade('pi.pins', 'sent the turn without the chat\'s pinboard', error);
    }
    // The chat's history as the model will see it, read once for both fact and
    // skill selection. The leased worker has already activated this session and
    // has not received the current prompt yet, so this follows its actual
    // branch, not the flat disk transcript (which can include abandoned sibling
    // turns).
    let historySnapshot: unknown;
    // A brand-new session has no entries yet; skip the get_entries round-trip.
    if (!opts?.isNewThread && worker?.proc && worker.activeThreadId === threadId) {
      try {
        const snapshot = await worker.proc.request({ type: 'get_entries' }, 2_000);
        if (worker.activeThreadId === threadId) historySnapshot = snapshot.data;
      } catch (error) {
        degrade('pi.history', 'chose facts and skills from the current message alone', error);
      }
    }
    stages.mark('history');
    const previousUserMessages =
      historySnapshot !== undefined && !input.scheduled && !input.mail ? previousFactUserMessages(historySnapshot) : [];
    // What the model already has in front of it. Text that is there verbatim is
    // not sent a second time (context-dedupe.ts): a long thread, and above all a
    // mail thread where every delivery is a turn, used to carry one full copy
    // per message. That holds for the ambient blocks at the end of this
    // function, and for the rules of the memory and skills blocks, which are
    // constant text and used to follow their block on every turn.
    const liveTexts = historySnapshot === undefined ? [] : liveUserTexts(historySnapshot);
    const ambient = new AmbientBlocks(liveTexts);
    // Skill selection starts now (or reuses the one already started in parallel
    // with worker/session setup on a new chat) and runs beside recall.
    const earlyPrep = opts?.earlyNewChatPrep;
    const skillsStart = earlyPrep ? earlyPrep.skillsStart : Date.now();
    const skillRecords = earlyPrep ? earlyPrep.skillRecords : listSkillRecords();
    const skillsAlreadyLoaded = loadedSkillNames(historySnapshot);
    const skillSelection = earlyPrep
      ? earlyPrep.skillSelection
      : withWorkerTimings(turn?.workerTimings, () => selectSkills(
          input.input,
          skillRecords,
          this.turnSkillOptions(previousUserMessages, skillsAlreadyLoaded, liveTexts, {
            rerankOpts: { priority: 'turn' }
          })
        )).then(
          (selection) => ({ selection, error: null as unknown }),
          (error: unknown) => ({ selection: null, error })
        );
    // A persona with recall off sees none of the user's memory: no facts, no
    // episodic history, no indexed folder excerpts. The block is skipped
    // outright rather than emptied, so nothing about the user rides along
    // with the material (Persona.recall explains why Critic needs this).
    let userSummary: string | null = null;
    let memoryTopics: string | null = null;
    if (isRecallEnabled() && input.persona?.recall !== false && !turn?.isPrivate) {
      let chosen: { facts: Fact[]; tier: FactTier; gateModel?: string | null };
      let flags: { privateDocsInjected?: boolean };
      let injectedDocs: InjectedDocRef[];
      let recall: string | null;
      if (earlyPrep) {
        userSummary = earlyPrep.userSummary;
        memoryTopics = earlyPrep.memoryTopics;
        chosen = earlyPrep.chosen;
        flags = earlyPrep.flags;
        injectedDocs = earlyPrep.injectedDocs;
        recall = earlyPrep.recallPromise ? await earlyPrep.recallPromise : null;
      } else {
        try {
          // Its "Current situation" may hold health and whereabouts: not for mail with another person.
          userSummary = userProfileContext({ situation: !input.mail?.external });
        } catch (error) {
          degrade('pi.profile', "sent the turn without the user's summary", error);
        }
        try {
          // Not in mail with another person: what the user's memory covers is
          // not that conversation's business, even as labels.
          memoryTopics = input.mail?.external ? null : memoryTopicsContext();
        } catch (error) {
          degrade('pi.recall', 'sent the turn without the list of memory topics', error);
        }
        const factReranker = await getFactRerankClient();
        chosen = { facts: [], tier: 'all' };
        flags = {};
        injectedDocs = [];
        recall = await withWorkerTimings(turn?.workerTimings, () => buildRecallContext(input.input, {
          currentThreadId: threadId,
          // Mail with another person: what Stem learned from them joins the user's memory here, and only here.
          contact: input.mail?.external?.address ?? null,
          timings: recallTimings,
          chosen,
          flags,
          injectedDocs,
          rerankOpts: { priority: 'turn' },
          ...turnRecallQuery(factReranker, previousUserMessages)
        }));
      }
      if (recall) {
        blocks.push(recall);
        ambient.add(RECALL_RULES, 'the rules for the memory block');
      }
      // Documents from a memorize:false folder were injected: taint the turn the
      // same way reading such a folder does, so the reply stays out of Recall.
      if (flags.privateDocsInjected && turn?.threadId === threadId) {
        this.taintTurn(turn);
      }
      // Record what was injected so the Memory UI can show this chat's active facts.
      try {
        setActiveFacts(
          threadId,
          chosen.facts.map((f) => ({ id: f.id, reason: f.selectionReason, disputed: !!f.disputed })),
          chosen.tier
        );
        // Also log this turn's injected set for the distill pass to grade
        // ("which of these facts did the reply actually use?") — the feedback
        // signal behind usage-aware fact ranking. The captured user/assistant
        // messages carry the same turnId, which is the join key.
        if (turnId && chosen.facts.length > 0) {
          recordTurnInjectedFacts(threadId, turnId, chosen.facts.map((f) => f.id), {
            tier: chosen.tier,
            gateModel: chosen.gateModel ?? null,
            facts: chosen.facts.map((f) => ({ id: f.id, reason: f.selectionReason, margin: f.gateMargin }))
          });
        }
        // Same log for learn-eligible folder-doc excerpts (learn-on-use): the
        // distill pass folds them into its transcript as citable evidence.
        if (turnId && injectedDocs.length > 0) {
          recordTurnInjectedDocs(threadId, turnId, injectedDocs);
        }
      } catch (e) {
        // Never let it break a turn — but the Memory panel then shows a stale set
        // of active facts, and the distill pass gets nothing to grade this turn
        // against, which is the feedback signal usage-aware fact ranking runs on.
        degrade('pi.recall', 'sent the turn without recording its injected facts', e);
      }
    }
    // Stem's own skill selection, in place of the backend's (spawned --no-skills).
    // Ranked against this message, top bodies inlined, the rest listed by name.
    // Sits after recall and before files so the model reads "what I remember" and
    // "how I do this" together, ahead of the ambient context blocks.
    stages.mark('recall');
    let toolSkills: ReturnType<typeof toolSkillsForTurn> = [];
    try {
      const { selection, error } = await skillSelection;
      stages.mark('skills');
      if (!selection) throw error;
      if (turn?.threadId === threadId) turn.skillsMs = Date.now() - skillsStart;
      toolSkills = toolSkillsForTurn(skillRecords, selection.inlined.map((s) => s.slug), skillsAlreadyLoaded);
      if (turn?.threadId === threadId) turn.toolSkillsOffered = toolSkills.map((s) => s.slug);
      // Log the cut on EVERY turn, including — especially — the turns that
      // inline nothing. The regression this replaced was invisible precisely
      // because a stage returning nothing and a stage with nothing to say
      // produced identical output, and the only skills logging in the app was
      // on the authoring side.
      if (selection.decision) {
        log('pi', 'skill cut', {
          threadId,
          ...selection.decision,
          topCosine: selection.decision.topCosine?.toFixed(4)
        });
      }
      const skillsBlock = formatSkillsBlock(selection);
      if (skillsBlock) {
        blocks.push(skillsBlock);
        ambient.add(SKILL_RULES, 'the rules for saved skills');
        // The denominator of the usage loop. Only inlined skills count: a skill
        // listed by name was never given its steps, so it had no chance to be
        // followed and grading it either way would be noise.
        const inlined = selection.inlined.map((s) => s.slug);
        if (inlined.length > 0) {
          recordInjections(inlined);
          // Announced at settle, and only if followed (see settleTurn).
          if (turn?.threadId === threadId) turn.skillsInjected = selection.inlined;
        }
      }
    } catch (error) {
      // Skills are an enhancement; a turn must never fail because one could not
      // be ranked.
      log('pi', 'skill selection failed; sending the turn without skills', {
        error: error instanceof Error ? error.message : String(error)
      });
    }
    // Every turn, empty included: the file is this worker's, and a stale one
    // would hold a call back for the previous turn's skill.
    if (worker) {
      const gateDir = worker.gateDir;
      await writeToolSkillsGate({ turnId: turnId ?? '', skills: toolSkills }, gateDir).catch((error) => {
        degrade('pi.gates', 'sent the turn without handing skills over at tool calls', error);
        // quiet: the degrade above is the signal; a missing file holds nothing back.
        return unlink(join(gateDir, TOOL_SKILLS_GATE_FILE)).catch(() => undefined);
      });
    }
    // A practice run of a recorded draft (the draft card's "Practice run"):
    // the draft is not in the library yet, so it is handed over here.
    if (input.practiceSkill) blocks.push(formatPracticeBlock(input.practiceSkill));
    // "Ask about this window": which window the question came from, and its text.
    if (input.windowContext) {
      const w = input.windowContext;
      // quiet: without the match the model still gets the window, just no pointer to its app's server.
      const servers = turn?.windowServers ?? [];
      // Computer control reaches this window only when it drives the Mac the user asked from.
      const grant = turn?.computerGrant;
      const origin = input.originDeviceId;
      let computer: { device: string | null } | undefined;
      if (grant && origin && grant.device === origin) computer = { device: null };
      else if (grant?.kind === 'chat' && grant.device === null && origin) {
        const label = await readDevices()
          .then((list) => list.find((d) => d.id === origin)?.label)
          // quiet: without the name the model is told nothing about acting in the window.
          .catch(() => undefined);
        if (label) computer = { device: label };
      }
      // Browser control likewise, for a window of the user's browser.
      const browserGrant = turn?.browserGrant;
      let browser: { device: string | null } | undefined;
      if (browserGrant && origin && browserGrant.device === origin) browser = { device: null };
      else if (browserGrant?.kind === 'chat' && browserGrant.device === null && origin) {
        const label = await readDevices()
          .then((list) => list.find((d) => d.id === origin)?.label)
          // quiet: without the name the model falls back to the computer pointer, or none.
          .catch(() => undefined);
        if (label) browser = { device: label };
      }
      // What would open the page or the app's data up, for the model to tell
      // the user when it would have helped: browser control that cannot reach
      // this browser window, and the app's official MCP server not connected.
      const browserOff = isBrowserWindow(w) && !browser ? ('off' as const) : undefined;
      const allow = input.persona?.mcpServers ?? null;
      // quiet: without it the model is just not told about the app's official server.
      const suggestion = servers.length ? null : await windowSuggestionFor(w.app, w.bundleId, w.url ?? null, allow).catch(() => null);
      const offer = suggestion ? { name: suggestion.entry.name, kind: suggestion.kind } : undefined;
      blocks.push(formatWindowBlock(w, servers, computer, browser, { browserOff, offer }));
    }

    // The ambient blocks: each goes out only when the live context does not
    // already hold it verbatim (`ambient` is made above, next to the snapshot).
    // The user summary: the whole picture once per chat context, where recall
    // above carries only the facts this message calls for.
    if (userSummary) ambient.add(userSummary, 'the summary of what you know about the user');
    // What memory holds, so the model knows when search_facts would find something.
    if (memoryTopics) ambient.add(memoryTopics, 'the topics in memory');
    stages.mark('tail');
    const files = await earlyFiles();
    if (files) ambient.add(files, 'the workspace files list');
    const connected = await earlyConnected();
    if (connected) ambient.add(connected, 'the connected folders');
    // Cheap names+signatures catalog of routed MCP tools (schemas fetched on demand
    // via describe_tool). Keeps the prompt floor flat as more servers are added.
    const catalog = await earlyCatalog();
    if (catalog) ambient.add(catalog, 'the integrations (MCP tool) catalogue');
    // Right after the catalog, and gated the same way as the tools themselves: the
    // MCP list can run to hundreds of entries (browser automation among them), and
    // without this the search tools are the only capability the model can't see
    // from here. Mirrors the gate written above for this turn.
    const web = buildWebSearchContext(input.webSearch ?? true);
    if (web) ambient.add(web, 'the web access tools');
    // A chat whose coding agent / Mac the model names (Settings → Features →
    // "Let the model choose") is told what it can pick from, fresh each turn.
    // Started at the top (earlyCodingChoices…), under the same grant checks.
    const codingChoices = earlyCodingChoices ? await earlyCodingChoices : '';
    if (codingChoices) ambient.add(codingChoices, 'the coding agents you can choose');
    const computerChoices = earlyComputerChoices ? await earlyComputerChoices : '';
    if (computerChoices) ambient.add(computerChoices, 'the computers you can control');
    const browserChoices = earlyBrowserChoices ? await earlyBrowserChoices : '';
    if (browserChoices) ambient.add(browserChoices, 'the browsers you can drive');
    try {
      const exec = (await earlySettings()).exec;
      if (exec.enabled) {
        const hint = hostShellAgentHint(resolveHostShell(exec));
        if (hint) ambient.add(hint, 'the shell hint');
      }
    } catch {
      // quiet: the hint only tells the model which shell it is writing commands
      // for; a turn must still go out without it, and exec reads the same
      // settings itself when a command actually runs.
    }
    // The Inbox note only where the reply can reach the Inbox: a persona that
    // does not drive the conversation answers another model (mail/preamble.ts
    // tells it how to write for one), and component advice would only invite
    // charts nobody sees.
    const drivesMail = !input.mail?.participants?.length || input.mail.participants[0] === input.persona?.id;
    if (input.scheduled || (input.mail && drivesMail)) ambient.add(INBOX_MDX_NOTE, 'the Inbox formatting note');
    blocks.push(...ambient.blocks());

    // Images go to pi natively; text-like files and PDF text layers are inlined,
    // other binaries noted and dropped.
    stages.mark('context');
    const { images, textBlocks, rejected } = await earlyAttachments();
    stages.mark('attachments');
    // Each attached image gets an id the model can pass to generate_image as a
    // reference ("make this photo a watercolor"). The marker rides in the
    // context fence, so replay strips it and reads the ids back (stripMarkers).
    if (images.length) {
      const ids = images.map(() => newImageId());
      blocks.push(
        `<!--stem:images ids="${ids.join(',')}"-->\nImages attached to this message, in order (ids for generate_image \`references\`): ${ids.join(', ')}`
      );
    }
    // A turn that may drive a browser keeps the attachments as files too, so
    // "upload the PDF I attached" has bytes to upload (pi keeps only images, as
    // base64, and a PDF's text). The paths ride the context fence like the ids.
    if (turn?.browserGrant && input.attachments?.length) {
      try {
        const dir = join(await ensureThreadScratch(threadId), 'attachments');
        const saved = await saveAttachmentsTo(input.attachments, dir);
        if (saved.length) blocks.push(`Attached files, saved for browser uploads: ${saved.join(', ')}`);
      } catch (e) {
        degrade('pi.attachments', 'could not keep attachments as files for browser uploads', e);
      }
    }

    // The user's text comes last; context blocks precede it across a `---` rule, while
    // inlined files and skip notes attach to the user turn just after their message.
    const tail: string[] = [];
    if (textBlocks.length) tail.push(textBlocks.join('\n\n'));
    if (rejected.length) tail.push(`(Skipped unsupported attachment: ${rejected.join(', ')})`);
    const userText = tail.length ? `${input.input}\n\n${tail.join('\n\n')}` : input.input;

    // Fence the injected context so replay can strip it (see CONTEXT_* above): the
    // model still sees it inline, but the stored user bubble renders only userText.
    if (turnId) blocks.unshift(`<!--stem:turn id="${turnId}"-->`);
    const body = blocks.length
      ? `${CONTEXT_OPEN}\n${blocks.join('\n\n')}\n\n---\n${CONTEXT_CLOSE}\n\n${userText}`
      : userText;
    // A scheduled run prepends its fenced preamble (before the context fence) so the
    // model knows it's running headless and the persisted message carries the marker.
    // A mail delivery does the same with its own fence — who the mail is from, and
    // that the final message becomes the reply.
    // Headless turns are told to look things up rather than answer fast — only
    // with the lookups this turn actually has (mirrors the turn-context gate).
    const lookups: Lookups | undefined = input.persona?.harness
      ? undefined
      : {
          memory: isRecallEnabled() && input.persona?.recall !== false && !turn?.isPrivate,
          web: !input.mail?.external
        };
    const message = input.scheduled
      ? `${input.scheduled.resumed ? resumedPreamble(input.scheduled.at) : scheduledPreamble(input.scheduled.at, input.persona?.notes, input.scheduled.prior, lookups)}\n\n${body}`
      : input.mail
        ? `${mailPreamble(
            input.mail,
            input.persona?.id,
            input.persona?.notes,
            input.persona?.recall === false,
            input.persona?.answers,
            lookups
          )}\n\n${body}`
        : body;
    stages.mark('rest');
    if (turn?.threadId === threadId) turn.buildStages = stages.result();
    return { message, images };
  }

  private recordState(worker: PiWorker, data: unknown): string | null {
    const s = data as { sessionId?: string; sessionFile?: string } | undefined;
    const id = s?.sessionId ?? null;
    if (id && s?.sessionFile) this.sessionFiles.set(id, s.sessionFile);
    if (id) worker.activeThreadId = worker.activeThreadId ?? id;
    return id;
  }

  private async resolveSessionFile(threadId: string): Promise<string | null> {
    const cached = this.sessionFiles.get(threadId);
    if (cached && (await this.fileExists(cached))) return cached;
    const files = await this.scanSessions();
    for (const f of files) this.sessionFiles.set(f.id, f.path);
    // Only a file the scan found. The cache also holds paths pi REPORTED
    // (recordState), and pi reports a new chat's path before it writes the file
    // (nothing lands on disk until the first reply) — returning that one made
    // every just-started chat fail its read with ENOENT instead of falling back
    // to the live worker.
    return files.find((f) => f.id === threadId)?.path ?? null;
  }

  /**
   * Walk the session dir and read each JSONL header + name for the chat list.
   * Callers that arrive while a scan runs get that scan. After a restart the
   * cache is empty and every session is read in full; a reconnecting client
   * asks for the chat list and the mail list together, and with ~1 GB of
   * sessions three parallel cold scans ran the server out of heap at boot.
   */
  private scanSessions(): Promise<SessionFile[]> {
    this.sessionScan ??= this.scanSessionsOnce().finally(() => {
      this.sessionScan = null;
    });
    return this.sessionScan;
  }

  private async scanSessionsOnce(): Promise<SessionFile[]> {
    const seen = new Set<string>();
    // Uncached files are read whole, so only a few at a time: all of them at
    // once held every session in memory together.
    const readMeta = limitConcurrency(SESSION_META_READS);
    const walk = async (dir: string): Promise<SessionFile[]> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        // No sessions dir before the first chat is the fresh-install state; any
        // other failure drops every chat under it, and an empty chat list is
        // exactly what a new install looks like.
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          degrade('pi.sessions', 'left a session directory out of the chat list', e);
        }
        return [];
      }
      const results = await Promise.all(
        entries.map(async (entry): Promise<SessionFile[]> => {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) return walk(full);
          if (!entry.name.endsWith('.jsonl')) return [];
          seen.add(full);
          // stat first (cheap); reuse cached metadata when the file is unchanged.
          let mtimeMs: number | null = null;
          try {
            mtimeMs = Math.floor((await stat(full)).mtimeMs);
          } catch (e) {
            // A chat deleted between the readdir and this stat is gone on purpose;
            // anything else and a chat that still exists is missing from the list,
            // which the user reads as it having been deleted.
            if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              degrade('pi.sessions', 'left one chat out of the list', e);
            }
            return [];
          }
          const cached = this.metaCache.get(full);
          if (cached && cached.mtimeMs === mtimeMs) return [cached.meta];
          const meta = await readMeta(() => this.readSessionMeta(full, mtimeMs!));
          if (!meta) return [];
          this.metaCache.set(full, { mtimeMs, meta });
          return [meta];
        })
      );
      return results.flat();
    };
    const out = await walk(this.options.sessionsDir);
    // Drop cache entries for files that disappeared (deleted/moved threads).
    for (const path of this.metaCache.keys()) if (!seen.has(path)) this.metaCache.delete(path);
    return out;
  }

  private async readSessionMeta(path: string, mtimeMs: number): Promise<SessionFile | null> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (e) {
      // Same as the stat above: deleted mid-scan is intentional, unreadable is a
      // chat the user can no longer reach, since the list is the only way in.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        degrade('pi.sessions', 'left one chat out of the list', e);
      }
      return null;
    }
    const lines = text.split('\n').filter((l) => l.trim());
    if (!lines.length) return null;
    let id = '';
    let cwd: string | null = null;
    let createdAt = 0;
    let name: string | null = null;
    try {
      const header = JSON.parse(lines[0]) as { id?: string; cwd?: string; timestamp?: string };
      id = header.id ?? '';
      cwd = header.cwd ?? null;
      createdAt = header.timestamp ? Date.parse(header.timestamp) || 0 : 0;
    } catch (e) {
      // The whole chat drops out of the list on one bad line, and the list is the
      // only way to reach it — a corrupt header reads as a deleted chat.
      degrade('pi.sessions', 'left one chat out of the list', e);
      return null;
    }
    if (!id) return null;
    // Latest session_info name wins (mirrors pi's getSessionName).
    for (const line of lines) {
      if (!line.includes('"session_info"')) continue;
      try {
        const e = JSON.parse(line) as { type?: string; name?: string };
        if (e.type === 'session_info' && typeof e.name === 'string') name = e.name;
      } catch {
        // quiet: the header parsed, so this is a torn line in a file pi is still
        // appending to; the chat keeps the last name that did parse.
      }
    }
    return { id, path, name, cwd, createdAt: Math.floor(createdAt), updatedAt: mtimeMs, preview: this.previewOf(lines) };
  }

  /**
   * The opening of the newest thing said in a session — what an Inbox row shows
   * under the subject. Walks from the end so a long thread costs a few parses,
   * and the whole result is cached by mtime with the rest of the metadata, so a
   * list refresh over an unchanged file re-reads nothing.
   *
   * Tool calls and tool results are skipped: they're how the answer was reached,
   * not the answer. Injected context and citation markers go through the same
   * stripper the transcript uses, so a preview never leaks a recall block, and
   * the Markdown comes off on the way out — the row is a plain-text span.
   */
  private previewOf(lines: string[]): string {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].includes('"message"')) continue;
      let entry: { type?: string; message?: { role?: string; content?: unknown } };
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        // quiet: this walks backwards over candidates, so a line that will not
        // parse just means the preview comes from the message before it.
        continue;
      }
      if (entry.type !== 'message') continue;
      const role = entry.message?.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const text = previewText(this.contentToParts(entry.message?.content).text);
      if (!text) continue;
      return text;
    }
    return '';
  }

  /** Read a worker's live session messages (for active sessions without a file yet). */
  private async readActiveMessages(worker: PiWorker): Promise<{ title: string; messages: ChatMessage[]; complete?: boolean }> {
    const res = await worker.proc!.request({ type: 'get_messages' });
    const raw =
      (res.data as { messages?: { role?: string; content?: unknown; provider?: string; model?: string; stopReason?: string; errorMessage?: string }[] } | undefined)
        ?.messages ?? [];
    const messages: ChatMessage[] = [];
    let pendingFailure: ChatMessage | undefined;
    let runtimeTurnId: string | undefined;
    let committedText = '';
    let aggregateIndex = -1;
    let turnImages: GeneratedImageRef[] = [];
    let turnAudio: ChatAudioRef[] = [];
    const threadId = worker.activeThreadId ?? '';
    for (const m of raw) {
      if (m.role === 'toolResult') {
        const made = stemImageOf(m) ? generatedImageRef((m as { details?: unknown }).details, threadId) : null;
        if (made) turnImages.push(made);
        const sound = (m as { isError?: boolean }).isError === true ? null : chatAudioRef((m as { details?: unknown }).details, threadId);
        if (sound) turnAudio.push(sound);
        continue;
      }
      const { text: content, images, scheduled } = this.contentToParts(m.content);
      if (m.role === 'user' && !content.trim() && !images.length) continue;
      if (m.role === 'user') {
        if (pendingFailure) messages.push(pendingFailure);
        pendingFailure = undefined;
        runtimeTurnId = this.runtimeIdentity(m.content);
        committedText = '';
        aggregateIndex = -1;
        turnImages = [];
        turnAudio = [];
        messages.push({
          id: `user-${messages.length}`,
          role: 'user',
          content,
          ...(runtimeTurnId ? { runtimeTurnId } : {}),
          ...(images.length ? { attachments: images } : {}),
          ...(scheduled ? { scheduled } : {})
        });
      } else if (m.role === 'assistant') {
        // Same hover label as readThread: pi's message objects carry provider+model;
        // effort mirrors the live session's current thinking level (no per-message
        // record here, but this path only serves the just-created active session).
        const model = m.provider && m.model ? `${m.provider}/${m.model}` : undefined;
        const meta: MessageMeta | undefined =
          model || worker.currentThinking
            ? { ...(model ? { model } : {}), ...(worker.currentThinking ? { effort: worker.currentThinking } : {}) }
            : undefined;
        if (content.trim() || turnImages.length || turnAudio.length) {
          const answer: ChatMessage = {
            id: `assistant-${runtimeTurnId ?? messages.length}`,
            role: 'assistant',
            content,
            ...(meta ? { meta } : {}),
            ...(runtimeTurnId ? { runtimeTurnId } : {}),
            ...(turnImages.length ? { images: [...turnImages] } : {}),
            ...(turnAudio.length ? { audio: [...turnAudio] } : {})
          };
          if (runtimeTurnId) {
            answer.content = committedText && content.trim() ? `${committedText}\n\n${content}` : committedText || content;
            if (m.stopReason !== 'error' && m.stopReason !== 'aborted') committedText = answer.content;
            if (aggregateIndex < 0) { aggregateIndex = messages.length; messages.push(answer); }
            else messages[aggregateIndex] = answer;
          } else messages.push(answer);
        }
        pendingFailure = m.stopReason === 'error'
          ? { id: `system-${messages.length}`, role: 'system', content: turnFailureMessage(m.errorMessage) }
          : undefined;
        if (m.stopReason === 'aborted') {
          messages.push({ id: `system-${messages.length}`, role: 'system', content: TURN_INTERRUPTED_MESSAGE });
        }
      }
    }
    if (pendingFailure) messages.push(pendingFailure);
    const state = await worker.proc!.request({ type: 'get_state' });
    const title = plainLine((state.data as { sessionName?: string } | undefined)?.sessionName ?? '') || 'New chat';
    return { title, messages, complete: false };
  }

  /** Parse a JSONL session line's entry id (null if not a tree entry). */
  private entryIdOf(line: string): string | null {
    try {
      return (JSON.parse(line) as { id?: string }).id ?? null;
    } catch {
      // quiet: a line with no readable id is not the entry being looked for. If
      // the target itself is the unreadable one, rollbackToTurn finds no index
      // and tells the user it could not locate that message.
      return null;
    }
  }

  /**
   * Split a persisted message `content` into rendered text and image attachments. pi
   * stores images as `{type:'image', data, mimeType}` blocks alongside text blocks, so
   * replay rebuilds thumbnails straight from the session JSONL.
   */
  private runtimeIdentity(content: unknown): string | undefined {
    const raw = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter((part) => part?.type === 'text').map((part) => part.text ?? '').join('') : '';
    const body = raw.replace(SCHED_STRIP_RE, '').replace(MAIL_STRIP_RE, '');
    const match = body.match(/^<!--stem:context-->\n<!--stem:turn id="([0-9a-f-]+)"-->/i);
    return match && CLIENT_TURN_ID.test(match[1]) ? match[1] : undefined;
  }

  private contentToParts(content: unknown): {
    text: string;
    images: MessageAttachment[];
    scheduled?: { at: string };
    steered?: boolean;
  } {
    if (typeof content === 'string') return this.stripMarkers(content, []);
    if (!Array.isArray(content)) return { text: '', images: [] };
    const texts: string[] = [];
    const images: MessageAttachment[] = [];
    for (const c of content) {
      if (!c || typeof c !== 'object') continue;
      const part = c as { type?: string; text?: string; data?: string; mimeType?: string };
      if (part.type === 'text' && typeof part.text === 'string') {
        texts.push(part.text);
      } else if (part.type === 'image' && typeof part.data === 'string') {
        const mime = part.mimeType || 'image/png';
        images.push({ kind: 'image', mime, dataUrl: `data:${mime};base64,${part.data}` });
      }
    }
    return this.stripMarkers(texts.join(''), images);
  }

  /**
   * Strip the fenced scheduled-run preamble and recall/files/format context we
   * prepended at send time so the replayed user bubble shows only what was actually
   * asked. The scheduled fence also flags the turn (with its timestamp) so the UI
   * renders it collapsed. No-op on turns with no injection and on assistant messages.
   * Also drops leaked web-search citation markers (see shared/citations.ts) — the
   * session JSONL stores them verbatim, so history reads clean them retroactively.
   */
  private stripMarkers(raw: string, images: MessageAttachment[]): {
    text: string;
    images: MessageAttachment[];
    scheduled?: { at: string };
    steered?: boolean;
  } {
    // A message steered into a running turn (steerTurn) carries its id marker.
    const steered = raw.includes('<!--stem:steer id="');
    if (steered) raw = raw.replace(STEER_MARKER_RE, '');
    const sched = raw.match(SCHED_STRIP_RE);
    // Ids buildMessage gave the attached images, in attachment order.
    const ids = parseImagesMarker(raw);
    if (ids.length) images = images.map((img, i) => (ids[i] ? { ...img, imageId: ids[i] } : img));
    const text = stripCiteMarkers(
      raw.replace(SCHED_STRIP_RE, '').replace(MAIL_STRIP_RE, '').replace(CONTEXT_STRIP_RE, '')
    );
    return { text, images, ...(sched ? { scheduled: { at: sched[1] } } : {}), ...(steered ? { steered: true } : {}) };
  }

  // Last local-provider catalog sync (models.json); throttles listModels re-probes.
  private lastLocalSyncAt = 0;

  // A model-catalog change (models.json) that arrived while a turn streamed;
  // the restart that shows it waits for the next model listing.
  private catalogRestartPending = false;

  /**
   * Write a changed built-in catalog (models ChatGPT launched after this pi
   * release, see codex-discovery.ts) to models.json and restart pi so the
   * picker lists them. A streaming turn is not cut: the restart then waits
   * for the next time the model list is asked for.
   */
  async refreshModelCatalog(): Promise<void> {
    const changed = await syncModelsConfig();
    if (!changed || !this.anyRunningWorker()) return;
    if (this.isTurnRunning()) this.catalogRestartPending = true;
    else await this.restart();
  }

  /**
   * Keep the local-provider catalog fresh: re-probe enabled Ollama/LM Studio
   * servers at most every 30s so newly pulled models appear without an app
   * restart. (A provider whose model ids were typed by hand isn't probed — see
   * syncModelsConfig.) pi's RPC mode loads models.json once at spawn, so a change
   * needs a process restart — done only when no turn is streaming; otherwise the
   * next sync (or any restart) catches up.
   */
  async refreshLocalModels(): Promise<void> {
    this.lastLocalSyncAt = 0;
    await this.maybeRefreshLocalModels();
  }

  private async maybeRefreshLocalModels(): Promise<void> {
    if (this.catalogRestartPending && !this.isTurnRunning()) {
      this.catalogRestartPending = false;
      await this.restart().catch((e) => degrade('pi.modelCatalog', 'kept the old model list until the next restart', e));
    }
    if (Date.now() - this.lastLocalSyncAt < 30_000) return;
    this.lastLocalSyncAt = Date.now();
    try {
      const { localProviders } = await readSettings();
      if (!Object.values(localProviders).some((p) => p.enabled)) return;
      const changed = await syncModelsConfig();
      if (changed && this.anyRunningWorker() && !this.isTurnRunning()) await this.restart();
    } catch (e) {
      // Non-fatal for the turn, but a probe that keeps failing means models the
      // user pulled into Ollama or LM Studio never show up and nothing says why.
      degrade('pi.localModels', 'kept the previous model catalog', e);
    }
  }

  /** Providers Stem has credentials for (from the isolated auth.json). */
  /** Whether generate_image may run this turn, else the reason the model passes on. */
  private async imageGenGrant(
    setting: { allow: boolean } | undefined,
    codePersona: boolean
  ): Promise<{ ok: true } | { ok: false; refusal: string }> {
    if (codePersona) return { ok: false, refusal: 'Code personas relay to their coding agent and do not create images.' };
    if (setting?.allow === false) {
      return { ok: false, refusal: 'Image generation is switched off in Settings → Features. Tell the user; they can turn it on there.' };
    }
    // quiet: an unreadable auth.json reads as signed out, and the refusal says so
    const providers = await this.authProviders().catch(() => new Set<string>());
    if (!providers.has('openai-codex')) {
      return { ok: false, refusal: 'Image generation needs a ChatGPT sign-in (Settings → Models). Tell the user.' };
    }
    return { ok: true };
  }

  private async authProviders(): Promise<Set<string>> {
    try {
      const raw = await readFile(join(this.options.piHome, 'auth.json'), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Set();
      const providers = new Set<string>();
      const { localProviders } = await readSettings();
      const apiKeyProviders = new Set<string>([...API_KEY_PROVIDER_IDS, ...LOCAL_PROVIDER_IDS, ...Object.keys(localProviders)]);
      const oauthProviders = new Set<string>(AUTH_PROVIDER_IDS);
      for (const [provider, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const credential = value as {
          type?: unknown;
          key?: unknown;
          access?: unknown;
          refresh?: unknown;
          expires?: unknown;
        };
        const hasApiKey =
          apiKeyProviders.has(provider) &&
          credential.type === 'api_key' &&
          typeof credential.key === 'string' &&
          credential.key.trim().length > 0;
        const accessUsable = typeof credential.access === 'string' && credential.access.trim().length > 0;
        const refreshUsable = typeof credential.refresh === 'string' && credential.refresh.trim().length > 0;
        const expiry = typeof credential.expires === 'number' && Number.isFinite(credential.expires)
          ? credential.expires
          : null;
        const hasOAuth =
          oauthProviders.has(provider) &&
          credential.type === 'oauth' &&
          accessUsable &&
          typeof credential.refresh === 'string' &&
          expiry !== null &&
          (expiry > Date.now() || refreshUsable);
        if (hasApiKey || hasOAuth) providers.add(provider);
      }
      return providers;
    } catch (e) {
      // No auth.json yet is the state before ensurePiHome seeds it; an unreadable
      // one makes Stem believe nothing is connected and send a signed-in user
      // back through onboarding.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        degrade('pi.auth', 'reported no authenticated providers', e);
      }
      return new Set();
    }
  }

  /**
   * Ensure the isolated pi home exists and is authenticated. Seeds auth.json from
   * the user's global ~/.pi/agent the first time so the backend works without a
   * separate login, while keeping skills/config/sessions sandboxed under piHome.
   */
  private async ensurePiHome(): Promise<void> {
    await mkdir(this.options.piHome, { recursive: true });
    await mkdir(this.options.sessionsDir, { recursive: true });
    await mkdir(join(this.options.workspaceRoot, '.stem-internal'), { recursive: true });
    const dest = join(this.options.piHome, 'auth.json');
    if (this.options.seedGlobalAuth !== false && !(await this.fileExists(dest))) {
      const src = join(homedir(), '.pi', 'agent', 'auth.json');
      // quiet: the seed is a convenience. Without it auth.json is simply absent,
      // which is the state a machine with no global pi is in — the app opens
      // onboarding and the user signs in there.
      if (await this.fileExists(src)) await copyFile(src, dest).catch(() => undefined);
    }
    // Ensure mcp.json (with the reserved stem-recall entry) for the bridge extension.
    await ensureMcpConfig().catch((e) =>
      // The reserved stem-recall entry is written here or not at all this run.
      // Without it the bridge starts with no memory server, so the assistant
      // quietly has no recall tools for the life of the process.
      degrade('pi.mcpConfig', 'started the backend with no recall entry in mcp.json', e)
    );
    // Stamp pre-identity-migration OAuth tokens before the bridge reads them, or
    // every previously-signed-in remote server connects unauthenticated (401).
    await migrateLegacyOAuthTokens().catch((e) =>
      // Unstamped tokens are the 401 the comment above describes, and the user
      // reads it as a remote server that has stopped working rather than as a
      // migration that did not run.
      degrade('pi.mcpConfig', 'left pre-identity OAuth tokens unstamped', e)
    );
    // Pin pi's WebSocket-first "auto" transport (and move profiles off the "sse"
    // Stem used to seed), and give auto-compaction enough headroom for Stem's
    // heavy turns.
    await this.ensurePiSettingsDefaults().catch((e) =>
      // Same loss the parse failure inside reports, by the other route — the
      // write. The compaction reserve is then pi's rather than the one the
      // scheduled-run guard is sized against, and a profile still on "sse"
      // stays there.
      degrade('pi.settings', 'spawned the backend without the transport and compaction defaults', e)
    );
  }

  /**
   * Seed defaults into pi's settings.json (read once at spawn — see the pi RPC
   * no-hot-reload note). Each key is only seeded when unset — an explicit value in
   * the file wins — and hand-authored settings are never clobbered.
   *
   * `transport: "auto"` (WebSocket first, SSE fallback). Measured on pi 1.4.0
   * with gpt-5.6-sol against a ~40-turn history (2026-11-19): on a live socket pi
   * sends only the new items with `previous_response_id` instead of the whole
   * history, so the reply after a tool result starts ~1.5 s sooner (median) and
   * the next prompt in an active chat ~0.5 s sooner. Changing the active tools
   * between turns does not break that (pi appends tool changes to the
   * transcript). The cost is the first request on a new socket (new chat, or
   * after 5 min idle): ~1.4 s slower than SSE.
   * Stem seeded "sse" from July 2026 because pi then hard-failed a turn on a
   * mid-stream drop. pi 1.4.0 no longer does: a drop before the stream starts
   * falls back to SSE, and a drop mid-stream is a retryable error, so pi's
   * session auto-retry re-sends the request (over SSE) without re-running tools
   * already executed — verified with a deliberately dropped socket.
   * Profiles that still carry the old seeded "sse" are moved to "auto" once;
   * the marker file then records that, so a later hand-set "sse" is kept.
   *
   * `compaction.reserveTokens`: pi's default reserve (16384) only leaves that much
   * room between the compaction threshold and the model's context window, and the
   * threshold is only checked between prompts/runs — a single agent run's tool
   * results land unchecked. Stem's turns routinely add far more than 16k tokens in
   * one run (each prompt carries ~38k chars of recall/instructions injection, and
   * one MCP result can be 100k+ chars), which is how a gpt-5.6-sol session went
   * from 327k straight past its 372k window and got a provider overflow error.
   * 64k of reserve makes compaction fire a turn earlier instead. This reserve is
   * GLOBAL (pi cannot scale it per model). Scheduled runs need no guard of
   * their own: each starts in an empty thread, so only a single run's own
   * growth can overflow it.
   *
   * `cacheWarming: "streaming"`: pi 1.5.0 changed the default to "idle", which
   * keeps sending refresh requests for up to 30 minutes after a run ends when
   * pi guesses a refresh pays for itself. Stem keeps workers alive in a pool and
   * runs on subscriptions whose quota is the scarce thing, so background
   * refreshes nobody asked for would spend it. "streaming" is pi 1.4's behaviour.
   */
  /**
   * Locate the vendored pi-web-access entry point once per process, warning if the
   * installed version drifted from the one this integration was written against
   * (mirroring locate.ts's pi version tripwire — Stem depends on the shape of the
   * package's tool names and result text, neither of which is a stable API).
   * Returns null when the dependency is absent, which downgrades to "no search"
   * rather than "no backend".
   */
  private async resolveWebAccessExtension(): Promise<string | null> {
    if (this.webAccessPath !== undefined) return this.webAccessPath;
    const path = await piWebAccessPath();
    if (!path) {
      log('pi', 'pi-web-access not found — web search tools will be unavailable');
    } else {
      const version = await webAccessVersion();
      if (version && version !== TESTED_WEB_ACCESS_VERSION) {
        log('pi', `pi-web-access ${version} differs from the tested ${TESTED_WEB_ACCESS_VERSION}`);
      }
    }
    return (this.webAccessPath = path);
  }

  private async ensurePiSettingsDefaults(): Promise<void> {
    const file = join(this.options.piHome, 'settings.json');
    let raw: string | null = null;
    try {
      raw = await readFile(file, 'utf8');
    } catch (e) {
      // Absent on first run is the expected case — the file is written with the
      // defaults below. A settings.json that IS there and would not open must not
      // take that branch: `raw = null` starts from `{}` and writes a fresh file,
      // destroying exactly the hand-authored content the malformed-JSON branch
      // below exists to protect.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        degrade('pi.settings', 'left pi settings.json untouched', e);
        return;
      }
      raw = null;
    }
    let settings: Record<string, unknown>;
    if (raw === null) {
      settings = {};
    } else {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return; // unexpected shape — leave it
        settings = parsed as Record<string, unknown>;
      } catch (e) {
        // Never destroy hand-authored content — but the defaults then never land,
        // so pi runs on its own transport and compaction reserve, and the guard
        // that condenses before a scheduled run is sized against a number Stem
        // believes it set.
        degrade('pi.settings', 'left pi settings.json untouched', e);
        return;
      }
    }
    let changed = false;
    const marker = join(this.options.piHome, STEM_PI_DEFAULTS_MARKER);
    const transportMigrated = await this.fileExists(marker);
    if (!('transport' in settings) || (!transportMigrated && settings.transport === 'sse')) {
      settings.transport = 'auto';
      changed = true;
    }
    if (!('compaction' in settings)) {
      settings.compaction = { reserveTokens: 65536 };
      changed = true;
    }
    if (!('cacheWarming' in settings)) {
      settings.cacheWarming = 'streaming';
      changed = true;
    }
    if (changed) await writeFile(file, JSON.stringify(settings, null, 2) + '\n');
    // Written after settings.json, so a failed write retries the move next spawn.
    if (!transportMigrated) await writeFile(marker, JSON.stringify({ transport: 'auto' }) + '\n');
  }

  private async fileExists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch {
      // quiet: access failing is the answer this returns.
      return false;
    }
  }

  /** Diagnostics-only: how to reach this exact pi + home from a terminal. */
  private loginCommand(pi: PiInvocation): string {
    const extra = pi.env.ELECTRON_RUN_AS_NODE ? 'ELECTRON_RUN_AS_NODE=1 ' : '';
    const argv = [pi.command, ...pi.prefixArgs].map((a) => `"${a}"`).join(' ');
    return `env PI_CODING_AGENT_DIR="${this.options.piHome}" ${extra}${argv}`;
  }

  private async sanitizedEnv(pi?: PiInvocation, gateDir?: string): Promise<NodeJS.ProcessEnv> {
    const env = { ...process.env, ...(pi?.env ?? {}) };
    // A Finder/Dock-launched Stem.app gets /usr/bin:/bin:/usr/sbin:/sbin and
    // nothing else, and everything pi spawns inherits it — above all the stdio
    // MCP servers in mcp.json, nearly all of which are `npx …` and died ENOENT
    // (Playwright MCP, reported 2026-10-13). The login shell's PATH goes first;
    // the process's own stays after it so the headless server, whose PATH is
    // already right, loses nothing. Windows already inherits the user's Path.
    if (process.platform !== 'win32') {
      // quiet: resolveLoginPath answers with the process PATH on every failure of
      // its own and degrades there (exec.loginPath); it has no rejection to report.
      const loginPath = await resolveLoginPath().catch(() => '');
      const dirs = [loginPath, env.PATH ?? ''].flatMap((p) => p.split(delimiter)).filter(Boolean);
      env.PATH = [...new Set(dirs)].join(delimiter);
    }
    env.PI_CODING_AGENT_DIR = this.options.piHome;
    env.PI_CODING_AGENT_SESSION_DIR = this.options.sessionsDir;
    env.PI_SKIP_VERSION_CHECK = '1';
    // Tell the bridge extension where Stem's MCP config lives.
    env[ENV_MCP_CONFIG] = piMcpConfigPath();
    env[ENV_MCP_OAUTH] = piMcpOAuthPath();
    // The worker's private per-turn gate directory; complete()/judge children
    // run no turns and take the bridge's default (next to mcp.json).
    if (gateDir) env[ENV_GATE_DIR] = gateDir;
    // The bridge decrypts/re-encrypts MCP secrets with the same key main uses
    // (safeStorage is main-process-only). Unset in plaintext mode.
    const secretKey = secretKeyHex();
    if (secretKey) env[ENV_SECRET_KEY] = secretKey;
    // Tell the bridge extension where the assistant's self-authored skills live.
    env[ENV_SKILLS_DIR] = skillsRoot();
    // Where add_mcp_server sends a server the assistant built, and the folders it
    // refuses (chat scratch, Files): both go away while a server must not.
    env[ENV_MCP_INSTALL_ROOT] = mcpInstallRoot();
    env[ENV_MCP_SHORT_LIVED_ROOTS] = JSON.stringify(shortLivedRoots());
    return env;
  }
}
