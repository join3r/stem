// Shared contracts between main, preload, and renderer. Single source of truth.

import type { InboxState } from './inbox';
import type { McpCatalogEntry } from './mcp-app-catalog';
import type { TimeLocale } from './time-locale';
import type { ShortcutId } from './shortcut-defs';
import type { SharedLink, ShareOptions, SharePreview, ShareSource, ShareStatus } from './share';

export type { InboxEntry, InboxState } from './inbox';

export type Role = 'user' | 'assistant' | 'system';

/**
 * Which version of the persona / skills / memory PROGRAMMING produced a turn or
 * a mail — the code, not the user's data. Each field is a 12-hex hash of that
 * subsystem's source files, computed at build time (scripts/sys-version.mjs);
 * `build` is the git commit when the build had one. Stamped on every MailItem
 * and every assistant message's meta so a debugging pass can keep to the
 * turns made by the system as it is NOW. Two turns with equal `persona` ran the
 * same fan-out, preamble and reflection code, whatever their `build`.
 */
export interface SystemVersion {
  persona: string;
  skills: string;
  memory: string;
  build?: string;
}

/** How an assistant reply was generated, for the avatar tooltip. */
export interface MessageMeta {
  /** Model id (resolved to a display name by the renderer via the catalog). */
  model?: string;
  /** Reasoning effort (low/medium/high/xhigh); absent when the model has none. */
  effort?: string;
  /** 'priority' = Fast; null = Standard; undefined = unknown (e.g. history). */
  serviceTier?: string | null;
  /** The system version that produced the reply; absent for turns predating the stamp. */
  sys?: SystemVersion;
}

/**
 * Per-turn answer-time breakdown shown on an assistant message. `totalMs` is the
 * headline (send→end). `thinkingMs`/`toolMs`/`answerMs` are measured wall-time
 * sub-segments and intentionally do NOT sum to the total — pre-first-token wait
 * and recall/build time sit in no segment. Persisted in recall.sqlite keyed by
 * the turn's user entry id so it survives reopen.
 */
export interface TurnTiming {
  totalMs: number | null;
  thinkingMs: number;
  toolMs: number;
  answerMs: number;
  /** Send → first answer token (time-to-first-token). */
  ttftMs?: number | null;
  /** Pre-send context build (recall + files + attachments). */
  buildMs?: number | null;
  /** Recall context assembly portion of buildMs. */
  recallMs?: number | null;
  /**
   * Output tokens and stream time summed over the turn's model calls, each timed
   * from its own stream (server/pi/generation-speed.ts): the real tok/s. Absent on
   * turns from before it was measured.
   */
  outputTokens?: number;
  generationMs?: number;
}

/**
 * Per-turn token usage for an assistant reply, as reported by the backend. `totalTokens`
 * is the headline "context fill" — what the next turn's prompt will roughly carry — and is
 * what the context meter divides by the model's window. `input`/`output`/`cacheRead`/
 * `cacheWrite` are the components; `cost` is the turn's dollar cost (null when unknown).
 * Persisted directly on the session message, so it survives reopen without a separate store.
 */
export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number | null;
}

/**
 * One tool call (web search included) that ran during a turn, shown as an
 * activity row in the assistant bubble — live while running, collapsed into a
 * "Used N tools" summary once the turn settles. Persisted per turn so rows
 * survive reopen.
 */
export interface ActivityItem {
  /** toolCallId (or the provider's web_search item id). */
  id: string;
  /**
   * `skill` is not a call — nothing was invoked. It is a saved procedure whose
   * steps were placed in the prompt before the model read the message, and it
   * earns a row because the strip is where a turn says what went into it.
   */
  kind: 'tool' | 'webSearch' | 'skill';
  /** Normalized item type (commandExecution/fileChange/mcpToolCall/webSearch). */
  type: string;
  /** Real tool name ('read', 'grep', an MCP tool) when known. */
  name?: string;
  /** Short human target: file basename, command, search query. */
  detail?: string;
  status: 'running' | 'ok' | 'error';
  /**
   * Wall-clock time the tool took, filled in when it settles.
   *
   * Without it `TurnTiming.toolMs` is one opaque number for the whole turn: a
   * two-minute turn could be one slow web search or forty fast file reads, and
   * nothing could tell you which. That is how a ~10x web-search latency
   * regression shipped unnoticed — see tests/unit/web-search-latency.test.ts.
   */
  ms?: number;
  /** When the call started (epoch ms) — the "Creating image…" card's timer. */
  startedAt?: number;
  /** A generate_image row that finished: the picture it made (no bytes). */
  image?: GeneratedImageRef;
  /** A share_audio row that finished: the sound it put in the chat (no bytes). */
  audio?: ChatAudioRef;
  /**
   * A coding_agent call that asked for a brand-new agent conversation
   * (`fresh_session`) — shown on the row so a wrong new-vs-continue call is
   * visible and the user can say so.
   */
  freshSession?: true;
}

/**
 * An image the chat can show without carrying its bytes: one `generate_image`
 * made, or a user attachment that got an id. The bytes live in the session
 * file of `threadId` (for a mail item, the persona or run thread that made it)
 * and are fetched on demand with `chats:image`.
 */
export interface GeneratedImageRef {
  /** `img_` + 10 hex; unique within its thread. */
  id: string;
  threadId: string;
  mime: string;
  width?: number;
  height?: number;
  /** The prompt the assistant wrote, and the one OpenAI actually used. */
  prompt?: string;
  revisedPrompt?: string;
}

/**
 * A sound the assistant put in a chat with `share_audio` (a clip it cut, a
 * recording it made). The bytes live in Stem's private audio store under
 * `threadId` (files/chat-audio.ts), never in the session file or the event
 * stream; clients fetch them on demand with `chats:audio`.
 */
export interface ChatAudioRef {
  /** `aud_` + 10 hex; unique within its thread. */
  id: string;
  threadId: string;
  mime: string;
  /** What the card shows as its name ("Datacentrá · 03:50–07:30"). */
  title?: string;
  /** The file's size in bytes. */
  bytes?: number;
}

/** A web source the model consulted, parsed out of a web_search result. */
export interface SourceRef {
  url: string;
  title?: string;
}

/**
 * A user attachment as shown in the chat bubble. Images carry a `dataUrl` for an inline
 * `<img>` thumbnail; non-image files render as a chip with just a `name`. Distinct from
 * the send-time {@link TurnAttachment} — this is the display/replay shape.
 */
export interface MessageAttachment {
  kind: 'image' | 'file';
  name?: string;
  mime?: string;
  /** `data:<mime>;base64,…` for images (live send + rebuilt from session history). */
  dataUrl?: string;
  /** Replayed images only: the id generate_image `references` can name. */
  imageId?: string;
  /** Mail with another person: the file's bytes, fetched as GET /files/stem-mailfile:<id>. */
  fileId?: string;
  size?: number;
}

export interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  /** User messages only: attachments shown as thumbnails/chips in the bubble. */
  attachments?: MessageAttachment[];
  /**
   * User messages only: the original sendable attachment inputs. Kept separately
   * from the display-only `attachments` shape so Retry/Edit can faithfully rerun
   * a live turn (paths for picked files, base64 for pasted images).
   */
  turnAttachments?: TurnAttachment[];
  /**
   * User messages only: sent while the previous reply was still running and
   * handed to that turn (chats:queueSteer), so the model read it mid-run. The
   * assistant bubble after it is the rest of that same run.
   */
  steered?: boolean;
  /** Assistant messages only: which model/effort/speed produced the reply. */
  meta?: MessageMeta;
  /**
   * The backend turn this message belongs to (user message + its reply share one
   * turn id). Lets retry/edit/fork map a rendered message back to an authoritative
   * turn for rollback/fork. Absent on optimistic bubbles until their turn resolves.
   */
  turnId?: string;
  /** Stable runtime identity for reconciling streams with persisted history. */
  runtimeTurnId?: string;
  /** Locally submitted user text not yet acknowledged by history. */
  pendingHistory?: boolean;
  /** Offset of a partial stream observed before history supplied its prefix. */
  streamOffset?: number;
  /** A saved reply is ahead of the stream; await its authoritative completion. */
  hydratedContent?: boolean;
  /**
   * Live only, on the part of a running reply written before a steered message
   * (turn/steered): where in the turn's whole text that part ends. The reply's
   * stream carries the turn's text as one piece; the bubble after the steered
   * message shows only what comes after this offset, as history does.
   */
  steerCut?: number;
  /** Assistant messages only: how long the answer took (total + thinking/tools). */
  timing?: TurnTiming;
  /** Assistant messages only: token usage (context fill + cost) for this turn. */
  usage?: TurnUsage;
  /** Assistant messages only: the tool calls/web searches that ran this turn. */
  activity?: ActivityItem[];
  /** Assistant messages only: web sources consulted by the search tools. */
  sources?: SourceRef[];
  /** Assistant messages only: pictures generate_image made this turn (refs; bytes via `chats:image`). */
  images?: GeneratedImageRef[];
  /** Assistant messages only: sounds share_audio put in the chat this turn (refs; bytes via `chats:audio`). */
  audio?: ChatAudioRef[];
  /**
   * ISO timestamp the message was authored. Surfaced as a hover-revealed label on
   * user bubbles (mirroring the assistant model/timing reveal). Read from the pi
   * session entry on replay; stamped optimistically when the user sends.
   */
  createdAt?: string;
  /**
   * User messages only: the send was rejected before a turn existed (startTurn
   * threw — e.g. "agent is already processing"), so this message never reached
   * the backend. Retry/edit/delete on it are local splices + re-send, not the
   * turn-id rollback path (there is no turn to roll back).
   */
  sendFailed?: boolean;
  /**
   * Set on the user message of a scheduled-task run (and propagated to its reply so
   * the pair renders as one collapsed "Scheduled run — HH:MM" block). `at` is the
   * run's ISO timestamp, read on replay from a persisted marker in the message.
   * Runs now execute in threads of their own (hidden from the Chats list), so
   * this only appears in chats that hosted runs before that change.
   */
  scheduled?: { at: string };
}

// ---- Runtime status (staged: binary -> health -> auth -> ready) ----

export interface RuntimeStatus {
  ok: boolean;
  backendPath: string | null;
  backendHome: string;
  workspaceRoot: string;
  authenticated?: boolean;
  /** Provider ids Stem holds credentials for (keys of the isolated auth.json). */
  providers?: string[];
  /** Copy-pasteable login command, surfaced when not authenticated (diagnostics). */
  loginCommand?: string;
  error?: string;
}

// ---- Provider sign-in (onboarding wizard) ----

/** Providers the wizard can OAuth into (pi's registered OAuth flows, minus Copilot). */
export type AuthProviderId = 'anthropic' | 'openai-codex' | 'xai';

/** Providers accepting a plain API key (written to auth.json as type:'api_key'). */
export type ApiKeyProviderId = 'anthropic' | 'openai' | 'openrouter' | 'xai';

/**
 * OpenAI-compatible model servers Stem can register with the backend (via the
 * isolated pi-home's models.json), as opposed to the providers pi knows about
 * natively. `ollama`/`lmstudio` are the keyless localhost servers — they get a
 * placeholder auth.json entry so the backend and Stem's provider filter treat
 * them as signed in. `custom` is a user-supplied endpoint: any URL, optionally
 * behind an API key, with the model ids typed by hand (see below).
 */
export type BuiltInLocalProviderId = 'ollama' | 'lmstudio';
/** Legacy `custom` is retained for existing installs; new endpoints use `custom-<slug>`. */
export type CustomProviderId = 'custom' | `custom-${string}`;
export type LocalProviderId = BuiltInLocalProviderId | CustomProviderId;

/**
 * Which API flavor the custom endpoint speaks. Ollama and LM Studio are always
 * OpenAI-compatible; only custom endpoints may set this to `anthropic-messages` (for
 * Anthropic's Messages API or a proxy that speaks it). Default (absent) is
 * `openai-completions` — matches the pre-existing single-flavor behavior.
 */
export type LocalProviderApi = 'openai-completions' | 'anthropic-messages';

/**
 * What one model of a custom endpoint needs said about it that its `/v1/models`
 * listing cannot say — above all that it reasons, and how to ask it to.
 *
 * This is pi's `modelOverrides` entry, deliberately unchanged: the value is
 * written into models.json verbatim, so what someone types into Settings is
 * exactly what a hand-written models.json would hold. Fields Stem understands
 * are validated (see server/pi/model-overrides.ts); the index signature is for
 * the ones pi grows next, which pass through untouched because pi's schema
 * tolerates unknown keys.
 */
export interface ModelOverride {
  name?: string;
  /** The whole point: without this, pi reports no efforts and the picker hides. */
  reasoning?: boolean;
  /** pi thinking level → the value this server wants; null marks one it can't do. */
  thinkingLevelMap?: Record<string, string | null>;
  input?: ('text' | 'image')[];
  contextWindow?: number;
  maxTokens?: number;
  /** Wire-format switches — `thinkingFormat` is what carries the thinking flag. */
  compat?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LocalProviderSettings {
  enabled: boolean;
  /** User-facing name for a named custom endpoint. */
  name?: string;
  /** Server root, e.g. http://localhost:11434 (no path; Stem appends /v1/…). */
  baseUrl: string;
  /**
   * API flavor the server speaks. Custom endpoints only — Ollama/LM Studio always use
   * `openai-completions`. Absent = `openai-completions`.
   */
  api?: LocalProviderApi;
  /**
   * Bearer token for endpoints that require one (`custom`). Absent/empty = the
   * keyless placeholder. Stored here rather than only in auth.json because every
   * step of the enable flow — probe, models.json write, credential write — needs
   * it in the same pass, and re-probing later (the 30s local-model refresh) needs
   * it again without a round-trip through pi.
   */
  apiKey?: string;
  /**
   * Model ids entered by hand, used verbatim instead of probing GET /v1/models.
   * Endpoints behind a gateway often don't serve a listing (or serve one far
   * larger than what the key can actually reach), so `custom` names its models
   * explicitly; empty/absent means "ask the server".
   */
  models?: string[];
  /**
   * Per-model facts the endpoint doesn't report, keyed by model id — written to
   * this provider's `modelOverrides` in models.json on every sync, which is what
   * keeps them from being rebuilt away. Custom endpoints only: Ollama reports its own
   * capabilities and LM Studio's users are better served by a Custom entry than
   * by a second place to hand-configure.
   *
   * Survives a disconnect on purpose (see ipc/auth.ts) — the strings take real
   * debugging to find, and an override only ever applies to a matching model id,
   * so one left over from another endpoint is inert.
   */
  modelOverrides?: Record<string, ModelOverride>;
  /**
   * The paired computer the server runs on, when that is not the machine
   * hosting stem-server. `baseUrl` is then read ON that computer —
   * `http://localhost:1234` is its LM Studio — and every request, the model
   * listing included, travels over that computer's link to Stem
   * (server/llm-device/). Absent = stem-server reaches `baseUrl` itself.
   */
  location?: { deviceId: string };
}

/** A patch to one local provider; `location: null` moves it back to the server. */
export type LocalProviderPatch = Omit<Partial<LocalProviderSettings>, 'location'> & {
  location?: { deviceId: string } | null;
};

/**
 * How a local provider's last model check went, as the server recorded it.
 * `manual` = its model ids were typed by hand, so nothing is ever checked.
 * `models` is what pi was given, which after a failed check is the list the
 * last good one found — the reason a dead server can still show models.
 */
export interface LocalProviderHealth {
  state: 'ok' | 'down' | 'manual';
  error?: string;
  models: string[];
  /** Epoch ms of the check. */
  checkedAt: number;
}

export type LocalProvidersSettings = {
  ollama: LocalProviderSettings;
  lmstudio: LocalProviderSettings;
  /** Migration-compatible slot for configurations written before named endpoints. */
  custom: LocalProviderSettings;
} & Record<`custom-${string}`, LocalProviderSettings>;

/** Result of probing a local server's /v1/models (the "Test" button / onboarding). */
export interface LocalProviderTestResult {
  ok: boolean;
  /** Model ids the server reported (ok only), minus tool-incapable ones. */
  models?: string[];
  /**
   * Which API flavor answered the probe (ok only) — the caller's own pick when
   * one was given, otherwise whatever auto-detect settled on. Renderer uses it
   * to snap the API dropdown to the detected value so Enable writes the same
   * flavor that just tested green.
   */
  api?: LocalProviderApi;
  /**
   * Models hidden because they can't call tools (Ollama reports capabilities and
   * rejects tool-bearing requests outright — and Stem's turns always carry tools).
   */
  skippedNoTools?: number;
  /** Human-readable failure, e.g. ECONNREFUSED (not ok only). */
  error?: string;
}

/**
 * Main → renderer pushes while a provider login is in flight. `input-request`
 * expects the renderer to answer via providerLoginRespond(requestId, value)
 * (e.g. pasting the code manually when the localhost callback can't run).
 */
export type AuthUiEvent =
  | { kind: 'auth-url'; url: string; instructions?: string }
  | { kind: 'device-code'; userCode: string; verificationUri: string }
  | { kind: 'progress'; message: string }
  | { kind: 'input-request'; requestId: string; message: string; placeholder?: string }
  | { kind: 'done'; ok: true; provider: string }
  | { kind: 'done'; ok: false; provider: string; error: string };

/** Result of a providerLogin/setApiKey IPC call; status is fresh when ok. */
export interface ProviderLoginResult {
  ok: boolean;
  error?: string;
  status?: RuntimeStatus;
}

// ---- Turn lifecycle ----

/**
 * A file/image the user attached to a turn. Carries either an on-disk `path`
 * (native dialog pick or dropped file) or raw `dataBase64` bytes (clipboard
 * paste, which has no path). The main process ingests these at send time.
 */
export interface TurnAttachment {
  /** Basename — used for display and as the on-disk filename when staging. */
  name: string;
  /** Source path when the file already exists on disk. */
  path?: string;
  /** Base64-encoded bytes for pasted data with no path. */
  dataBase64?: string;
  /** MIME type when known (esp. for pasted images). */
  mime?: string;
}

/** Server-stamped origin of a turn. Never inferred from its conversation. */
export interface TurnOrigin {
  kind: 'interactive' | 'mail' | 'background';
  deviceId?: string;
}

/**
 * A chat message sent while the chat's reply was still running (chats:enqueue).
 * The server holds it and starts it as the next turn when the reply ends — all
 * queued messages of a chat together, as one turn — unless the user steers it
 * into the running turn first (chats:queueSteer). Pushed to every client on
 * `chats:queueChanged` as the thread's whole queue.
 */
export interface QueuedChatMessage {
  id: string;
  threadId: string;
  text: string;
  /** Display shape of the attachments (names/kinds), when it has any. */
  attachments?: { kind: 'image' | 'file'; name?: string }[];
  /** epoch ms */
  createdAt: number;
  /**
   * queued: waits for the reply to end. steering: handed to the running turn,
   * waiting for the model to read it (pi reads a steer at its next tool call;
   * unread when the turn ends, it goes back to queued and is sent next).
   */
  state: 'queued' | 'steering';
  /** False when it cannot be steered (it has attachments). */
  canSteer: boolean;
  /** The device that queued it. */
  deviceId?: string;
}

/** `chats:queueChanged` payload: the thread's whole queue, oldest first. */
export interface ChatQueueChanged {
  threadId: string;
  items: QueuedChatMessage[];
  /**
   * Set on the change that sent the queue as the chat's next turn: that turn's
   * id and the message it sends (the queued texts joined). A turn started by
   * the server has no client to draw its user bubble, so every client draws it
   * from this; the reply then streams in under `turnId` as usual. If the start
   * fails the messages come back in a later change, with these ids.
   */
  sent?: {
    turnId: string;
    text: string;
    ids: string[];
    attachments?: QueuedChatMessage['attachments'];
  };
}

export interface LiveTurnInfo {
  threadId: string;
  turnId: string | null;
  origin?: TurnOrigin;
}

/**
 * One earlier firing of a scheduled task, as its next run sees it: the mail it
 * sent (headline + notify line) and the reply that came with it, when one did.
 */
export interface ScheduledRunReport {
  /** ms. */
  at: number;
  /** The firing's own headline (notify_user title), else the conversation subject. */
  headline: string;
  /** The notify_user message. */
  body: string;
  /** The run's final reply, attached once it settled; absent when it had none. */
  reply?: string;
}

/**
 * A draft the server may run a turn's retrieval for ahead of Send
 * (PiRuntime.prefetchTurn). Only the text decides what is computed; the turn
 * reuses the results when it is sent with the same text.
 */
export interface PrefetchTurnInput {
  /** The open chat; absent for a new one. */
  threadId?: string;
  /** Exactly the text Send would start the turn with. */
  text: string;
  /** A new chat that will be private: nothing is computed. */
  private?: boolean;
  /** The chat's persona, if it runs as one (its recall setting applies). */
  personaId?: string;
}

export interface StartTurnInput {
  /** Server-internal: authenticated submitting device; overwritten at the RPC boundary. */
  originDeviceId?: string;
  input: string;
  /**
   * Client-minted turn id (UUID). Lets Stop interrupt a turn from the moment it
   * is sent — even while the start call is still queued behind the foreground
   * gate or building its prompt — instead of waiting for this call to return an
   * id. The backend validates the format and mints its own when absent or
   * malformed (scheduled runs never send one). A resend with the same id gets
   * the turn already started (server/start-turn-once.ts).
   */
  turnId?: string;
  threadId?: string;
  model?: string;
  /** Reasoning effort override (low/medium/high/xhigh). */
  effort?: string;
  /** Service tier override: 'priority' = Fast; null = Standard. */
  serviceTier?: string | null;
  /**
   * Output format for a NEW chat: 'mdx' = rich components (default); 'md' =
   * plain Markdown. Honored only on the turn that creates the thread; the
   * format is then stored with the chat (switch it with `chats:setFormat`) and
   * read back on later turns, because it picks the system prompt the chat's
   * worker is spawned with.
   */
  format?: ChatFormat;
  /**
   * Start a PRIVATE chat: nothing said in it is captured into Recall (no
   * distillation, no episodic history), no recall is injected, and the recall
   * search tools are off — for every turn of the thread, whichever persona
   * runs it. Honored only on the turn that creates the thread (no `threadId`);
   * the flag is then stored with the thread and read back on later turns, so a
   * client cannot flip an existing chat either way. The chat itself is still
   * saved and searchable — private means "not learned from", not ephemeral.
   * Server-side callers (the mail router) set it on every delivery of a
   * private conversation, whose hidden run threads are not in the chat store.
   */
  private?: boolean;
  /**
   * Which client surface asked for this turn. The two per-surface settings below
   * are resolved from it by the `backend:startTurn` handler, so a client states
   * where it is rather than reading the user's settings itself. Omitted means
   * 'main' — the main window never sends it, and that is what it would say.
   */
  surface?: 'main' | 'quickChat';
  /**
   * Whether native (server-side) web search is allowed this turn. Resolved from
   * `surface` (main → `webSearch.main`; Quick Chat → `webSearch.quickChat`), so a
   * value arriving on the channel is overwritten. The backend only injects the
   * tool when the selected model's provider actually supports it; otherwise this
   * is a no-op. Defaults to enabled when omitted, which is how the scheduler's
   * headless runs — which call the backend directly — ask for it.
   */
  webSearch?: boolean;
  /**
   * The user's standing custom instructions, resolved from `surface` (main →
   * `customInstructions.main`; Quick Chat → main + quickChat). Injected as an
   * authoritative high-priority block in the turn's context. Empty/omitted → no
   * block. Internal turns (distill/consolidate via `complete()`) and scheduled
   * runs never set this.
   */
  instructions?: string;
  /** Files/images attached to this turn. */
  attachments?: TurnAttachment[];
  /**
   * "Ask about this window": the window the user asked from (Quick Chat's
   * window shortcut, Mac only). Its picture rides in `attachments`; this is
   * what the picture cannot say exactly — which app, which window, and the
   * text it shows — put before the model as a `<stem_window>` block.
   */
  windowContext?: WindowContext;
  /**
   * Set by the scheduler for a scheduled-task run. The backend prepends an
   * automated-run preamble (so the agent knows it's running headless and should use
   * notify_user) plus a replay-detectable marker, and tags the turn's events so the
   * UI renders the run collapsed. `at` is the run's ISO timestamp. `prior` is
   * what this task's earlier runs already mailed the user (newest first): a run
   * has no thread history, so this is how a watch task knows what it has
   * reported and does not report it again.
   */
  scheduled?: {
    at: string;
    taskId: string;
    prior?: ScheduledRunReport[];
    /** Server-side: a parked run continuing on its own thread after the user's Allow/Deny. */
    resumed?: true;
  };
  /**
   * Run this turn AS a persona, by id. The one client-settable persona input:
   * the `backend:startTurn` handler resolves the id against the registry and
   * refuses it unless that persona's `clients` flag is on, then builds the
   * server-internal `persona` block below itself — so a client names a persona
   * the user opened up, and can never smuggle an arbitrary prompt or pin. The
   * persona's pinned model/effort win over this input's (the scheduler's
   * precedence).
   */
  personaId?: string;
  /**
   * A recorded skill draft this turn practices (the draft card's "Practice
   * run"). The server checks it is a ready draft of this same chat, then puts
   * the draft's text before the model and starts the run's evidence here.
   */
  practiceDraftId?: string;
  /**
   * Server-internal: the draft `practiceDraftId` resolved to, put before the
   * model as `<stem_practice_skill>`. Stripped by the `backend:startTurn`
   * handler, which sets it only from a draft of the same chat.
   */
  practiceSkill?: { name: string; description: string; body: string };
  /**
   * Server-internal: the persona this turn runs as (mail deliveries). Carries
   * the role prompt because that is spawn-time state — the pool matches the
   * turn to a worker spawned for this persona, replacing a child whose prompt
   * has since been edited. `harness` is the persona's coding-agent pin, filling
   * coding_agent's agent/cwd defaults for the turn. Stripped by the
   * `backend:startTurn` transport handler; only server-side callers (the mail
   * router) set it.
   */
  persona?: {
    id: string;
    /** Display name — only for refusals that have to say which persona this is. */
    name?: string;
    prompt: string;
    harness?: PersonaHarnessPin;
    /** The persona's computer-control pin; the `computer` tool exists for the turn exactly when present. */
    computer?: PersonaComputerPin;
    /** The persona's browser pin; the `browser` tool exists for the turn exactly when present. */
    browser?: PersonaBrowserPin;
    /**
     * The persona's memory-note index (id + title, newest first), rendered
     * into the mail preamble so the persona sees what it knows every turn and
     * fetches bodies with read_notes. Present (possibly empty) exactly when
     * the persona owns a memory — its presence is also what tells the
     * preamble to mention remember_note.
     */
    notes?: { id: string; title: string }[];
    /**
     * Code personas only: the standing answers the user keeps for this persona
     * (title = the coding agent's question or situation, body = the answer),
     * rendered whole into the mail preamble so the relay can answer the agent
     * without asking the user again. Present exactly when the persona keeps
     * them (workspace/persona-memory.ts personaKeepsAnswers).
     */
    answers?: { title: string; body: string }[];
    /**
     * `false` when the persona's `recall` flag is off: the prompt assembler
     * then skips the recall block for this turn (see Persona.recall).
     */
    recall?: false;
    /**
     * The persona's MCP allowlist (server names from mcp.json), present only
     * when the persona is restricted: the catalog, find_tools/describe_tool
     * and list_mcp_servers show these servers only, and invoke_tool refuses
     * the rest (see Persona.mcpServers). Absent = every configured server.
     */
    mcpServers?: string[];
  };
  /**
   * Server-internal (stripped at the transport handler like `persona`): this
   * turn is a mail delivery. The backend prepends a fenced mail preamble — who
   * the mail is from, and that the final message becomes the reply — and runs
   * the turn under nobody-is-watching exec semantics, except that coding_agent
   * stays available (the assisted approval tiers answer its cards).
   */
  mail?: {
    conversationId: string;
    subject: string;
    from: string;
    participants: string[];
    /** Display names by persona or agent id (participants, agents, and the persona itself), for the preamble. */
    names?: Record<string, string>;
    /** The persona may start agents (Persona.canSpawn, within the depth limit). */
    canSpawn?: boolean;
    /** Agents this persona started in this conversation — the ones it may mail. */
    agents?: string[];
    /**
     * The personas this one may start agents of (set with canSpawn): every
     * persona not pinned to the user's computer, plus pinned ones the user put
     * in this conversation. The model rides along so the lead can pick roles
     * on different models for independent attempts.
     */
    roles?: { id: string; name: string; model?: string; blind?: true; code?: true }[];
    /**
     * Personas pinned to the user's computer that are NOT in this
     * conversation, with what each drives. The lead cannot start them, but
     * without the list it told the user to make a browser persona that
     * already existed instead of asking them to add it.
     */
    outside?: { id: string; name: string; does: string }[];
    /**
     * Personas outside this conversation that the driver may bring in by
     * mailing them (set with Persona.addsPersonas). `computer` marks the ones
     * pinned to the user's computer.
     */
    addable?: { id: string; name: string; computer?: true }[];
    /**
     * Model ids spawn_agent may put an agent on (set with roles when a role
     * has no model of its own), the default marked — so two agents of one
     * role can still run on different models.
     */
    models?: string[];
    /**
     * Set when this delivery runs an AGENT (see MailAgent): its role's name
     * and who started it — the one it reports to.
     */
    agent?: { role: string; spawnedBy: string };
    /**
     * The user mail that began the current wave, riding non-driver deliveries
     * so a consulted persona reads the original request verbatim instead of a
     * driver paraphrase. Rendered by the mail preamble as quoted context —
     * never persisted into the internal MailItem bodies. `attachmentNames`
     * names the source mail's attachments for display; the bytes themselves
     * ride only the original user delivery.
     */
    source?: { itemId: string; body: string; attachmentNames?: string[] };
    /**
     * Inter-Stem: the conversation is with another Stem's owner. The turn is
     * external context — side-effect tools are removed in code, web reads
     * always ask — and send_mail to `address` saves a draft for the user.
     */
    external?: { address: string };
  };
}

// ---- Models (backend catalog) ----

export interface ModelServiceTier {
  id: string;
  name: string;
  description: string;
}

/** A selectable model from the backend's catalog, shaped for the UI. */
export interface ModelSummary {
  id: string;
  displayName: string;
  description: string;
  /** Provider slug, e.g. 'openai-codex' / 'anthropic' (first segment of `id`). */
  provider: string;
  /** Friendly provider name for the UI, e.g. 'ChatGPT' / 'Claude'. */
  providerName: string;
  // No web-search capability flag: search is served by the vendored pi-web-access
  // extension rather than the provider, so every model in this list has it.
  /** e.g. ['low','medium','high','xhigh']. */
  supportedEfforts: string[];
  defaultEffort: string;
  /** Empty => model has no Fast (priority) tier; hide the speed control. */
  serviceTiers: ModelServiceTier[];
  isDefault: boolean;
  /** Context window size in tokens; denominator of the context meter. Absent => hide it. */
  contextWindow?: number;
  /** What the model accepts; absent when pi did not say (treated as text-only by the editor's vision warning). */
  input?: ('text' | 'image')[];
}

export interface StartTurnResult {
  threadId?: string;
  turnId?: string;
  handled?: boolean;
  /** The user stopped this turn before it reached the model — no turn ran, no
   * reply is coming. Always paired with `handled: true`. */
  canceled?: boolean;
  assistantMessage?: string;
  rememberedPath?: string;
}

// ---- Backend events (Stem's canonical normalized protocol) ----
//
// Events arrive from the backend as { method, params } envelopes. We dispatch on
// `method`. Unknown methods are forwarded with the generic envelope and ignored
// by the UI.

export interface BackendEventEnvelope {
  method: string;
  params: unknown;
  receivedAt: string;
}

/** `item/agentMessage/delta` — a streamed token chunk of the assistant reply. */
export interface AgentMessageDeltaParams {
  /** UTF-16 offset in the accumulated reply; permits safe overlap with history. */
  offset?: number;
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

export interface BackendItemContentPart {
  type: string;
  text?: string;
}

export interface BackendItem {
  type: string; // 'userMessage' | 'agentMessage' | 'reasoning' | 'commandExecution' | 'mcpToolCall' | ...
  id: string;
  /** agentMessage carries its text here (a plain string). */
  text?: string;
  /** userMessage carries content as parts. */
  content?: BackendItemContentPart[];
  /** Tool items carry the real tool name (e.g. 'read', 'bash', 'mcp__…'). */
  name?: string;
  /** Tool items carry a short human target (file basename, command, query). */
  detail?: string;
  /** Tool items on `item/completed`: how the call ended. */
  status?: 'ok' | 'error';
  /** Tool items on `item/started`: when the call began (epoch ms). */
  startedAt?: number;
  /** A finished generate_image call: the picture it made (a ref, never bytes). */
  image?: GeneratedImageRef;
  /** A finished share_audio call: the sound it put in the chat (a ref, never bytes). */
  audio?: ChatAudioRef;
  /** A coding_agent call on `item/started` that asked for a new agent conversation. */
  freshSession?: true;
}

/** `item/started` and `item/completed`. The completed agentMessage item carries authoritative text. */
export interface ItemEventParams {
  item: BackendItem;
  threadId: string;
  turnId: string;
}

/** `turn/completed` and `turn/failed` (the latter carries the failure text). */
export interface TurnCompletedParams {
  threadId: string;
  turn: { id: string; status: string; durationMs?: number | null };
  /** Human-readable failure reason on `turn/failed`. */
  error?: string;
}

/** `turn/timing` — per-turn latency breakdown emitted when a turn ends. */
export interface TurnTimingParams {
  threadId: string;
  turnId: string;
  ensureMs: number;
  buildMs: number | null;
  recall: { total: number | null; facts?: number | null; embed?: number | null; rerank?: number | null; search?: number | null };
  thinkingMs: number;
  toolMs: number;
  answerMs: number;
  sendToFirstActivityMs: number | null;
  sendToFirstTokenMs: number | null;
  firstTokenToEndMs: number | null;
  totalMs: number | null;
  /** Output tokens and stream time of the turn's timed model calls (null when none was). */
  outputTokens?: number | null;
  generationMs?: number | null;
}

/** `turn/usage` — per-turn token usage emitted when an assistant message completes. */
export interface TurnUsageParams extends TurnUsage {
  threadId: string;
  turnId: string;
}

/** `turn/sources` — web sources cited by the search tools, emitted at turn end. */
export interface TurnSourcesParams {
  threadId: string;
  turnId: string;
  sources: SourceRef[];
}

/** `account/rateLimits/updated`. */
export interface RateLimitsParams {
  rateLimits: {
    primary?: { usedPercent: number; resetsAt?: number } | null;
    secondary?: { usedPercent: number; resetsAt?: number } | null;
    planType?: string | null;
  };
}

// Helper to pull the authoritative assistant text out of a completed agentMessage item.
// agentMessage stores its text as a plain `text` string; fall back to `content[]` parts.
export function agentMessageText(item: BackendItem): string {
  if (item.type !== 'agentMessage') return '';
  if (typeof item.text === 'string' && item.text.length > 0) return item.text;
  if (item.content) {
    return item.content
      .filter((p) => typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('');
  }
  return '';
}

// ---- Skills ----

export interface SkillSummary {
  slug: string;
  name: string;
  description: string;
  enabled: boolean;
  path: string;
  /** 'agent' = auto-authored by Stem via manage_skill; 'user' = dropped in / bundled. */
  source: 'agent' | 'user';
  /** Version bumped on each agent patch/curate (auto-authored skills only). */
  version?: number;
  /** ISO timestamp of the last agent write (auto-authored skills only). */
  updatedAt?: string;
  /** Times the assistant consulted this skill (0 = never since tracking began). */
  useCount?: number;
  /** ISO timestamp of the most recent use. */
  lastUsedAt?: string;
  /** Turns in which the assistant reported one of this skill's steps as wrong. */
  failCount?: number;
  /** The most recent such report. */
  lastFailure?: { at: string; reason: string };
  /** Tools whose first call in a turn hands this skill over (`server.tool`, `server.*`, or a tool name). */
  tools?: string[];
  /**
   * How the recorded uses ended (server/skills/cases.ts): accepted, and went
   * wrong (corrected, asked again, or reported). Absent with no graded use.
   */
  outcomes?: { accepted: number; failed: number };
  /** Earlier versions kept, which Manage can restore. */
  versions?: number;
  /** Why the current version was written, when the writer said. */
  change?: string;
  /**
   * How often the task is expected to come up again: the writer's estimate, or
   * the user's own from Manage. Absent when nobody has said.
   */
  recurs?: SkillRecurrence;
  /**
   * Days without use after which Stem switches this skill off by itself, which
   * follows from `recurs`. Absent for a skill Stem never switches off (the
   * user's own file).
   */
  retiresAfterDays?: number;
}

/** How often a skill's task is expected to come up again (server/skills/contract.ts). */
export type SkillRecurrence = 'weekly' | 'monthly' | 'quarterly' | 'yearly' | 'occasional';

/** One kept earlier version of a skill (server/skills/store.ts). */
export interface SkillVersionSummary {
  version: number;
  /** ISO timestamp when that version was written. */
  updated: string;
  description: string;
  /** Why that version was written, when the writer said. */
  change?: string;
}

// ---- Files (the persistent drop-place the assistant can read) ----

/**
 * How many file names the per-turn Files context lists before truncating (see
 * server/files/inject.ts). Shared so the Files tab can warn once the folder grows
 * past the point where the assistant is still told about every file.
 */
export const FILES_CONTEXT_LIMIT = 100;

/** Most files one listing walks before it stops and says so; the Files tab cannot show more usefully anyway. */
export const FILES_LISTING_CAP = 5_000;

/** One file in the Files folder. `rel` is the path relative to files/ (the id). */
export interface FileEntry {
  /** Path relative to files/, e.g. `Recipes/cake.pdf`. Unique id for removal. */
  rel: string;
  /** Basename, e.g. `cake.pdf`. */
  name: string;
  /** Top-level subfolder it lives in, or '' for the root of files/. */
  dir: string;
  /** Bytes on disk, for display. */
  size: number;
  /** Last modified, in ms. Absent from servers older than the Files cleanup view. */
  mtimeMs?: number;
}

/**
 * A tool folder inside files/ (a virtualenv, node_modules, a cache) that the
 * listing names once instead of walking — see server/files/bulky.ts.
 */
export interface SkippedFilesDir {
  /** Path relative to files/, e.g. `qwen-test/.venv`. Removable through removeFile. */
  rel: string;
  /** Top-level subfolder it is or lives in (the group it shows under), or '' at the root of files/. */
  dir: string;
  /** What it is, for people: "Python environment", "Node packages". */
  kind: string;
}

/** The Files folder contents: top-level subfolders (drive the drop bands) + files. */
export interface FilesListing {
  /** Absolute on-disk path of the Files folder (for "Open in Finder" + display). */
  root: string;
  /** Sorted top-level subfolder names. */
  dirs: string[];
  files: FileEntry[];
  /** Tool folders left out of `files`. Absent from older servers. */
  skipped?: SkippedFilesDir[];
  /** True when the walk stopped at FILES_LISTING_CAP, so `files` is not everything. */
  truncated?: boolean;
}

// ---- Connected folders (external folders the assistant reads in place) ----

/**
 * One external folder the user has connected so the assistant can read it where
 * it lives on disk (never copied). `mode` governs write protection (read-only is
 * enforced at the tool-call layer), `memorize` whether content read from it may
 * enter Stem's cross-chat memory (off = private; the client vault default).
 */
export interface ConnectedFolder {
  /** Stable id (randomUUID), used for update/remove. */
  id: string;
  /** Absolute path on disk. */
  path: string;
  /** Display name (defaults to the folder's basename). */
  label: string;
  /** 'read' = the assistant may read but not modify; 'readwrite' = may also edit. */
  mode: 'read' | 'readwrite';
  /** When false, content read from this folder is kept out of Stem Recall. */
  memorize: boolean;
  /** Optional one-line description, injected so the assistant knows what it is. */
  note?: string;
  /**
   * When true, Stem maintains a local search index (FTS + embeddings) over the
   * folder's text files so relevant content surfaces in recall pre-turn injection
   * and semantic search. The folder itself is never modified; disconnecting or
   * toggling this off deletes the index.
   */
  index?: boolean;
  /**
   * How Stem learns durable facts from this folder's indexed content (only
   * effective while `index` and `memorize` are both on). Ordinal — each level
   * includes the ones below it:
   *  'off'  — never learn from this folder;
   *  'use'  — (default when absent) learn only from excerpts that actually
   *           surfaced in conversations, riding the normal conversation distill;
   *  'new'  — additionally distill files added or changed from now on;
   *  'all'  — backlog-sweep every indexed file, then behave like 'new'.
   */
  learnMode?: 'off' | 'use' | 'new' | 'all';
  /** Model for 'new'/'all' distillation; absent = the Settings → Memory model. */
  learnModel?: string;
  /**
   * What the person said the folder is when connecting it (the wizard's kinds).
   * A label only — it picks the folder's icon and changes no behaviour (the
   * one exception is 'claude'); the settings it suggested are stored in their
   * own fields. Absent on folders connected before it existed.
   */
  kind?: ConnectedFolderKind;
  /**
   * Present on a folder that lives on a paired desktop, not on this machine.
   * `path` is then the server-side mirror the client syncs one-way into (see
   * docs: client-connected folders); `clientPath` is where the folder really
   * lives on that device — the path device-targeted commands write to.
   */
  origin?: { deviceId: string; clientPath: string };
  /** ISO timestamp of the last completed mirror sync (client folders only). */
  lastSyncedAt?: string;
  /**
   * The owning device reported its folder root gone (unmounted disk, renamed
   * folder). Sync is frozen — never treated as "delete everything" — until the
   * device reports the root back. Client folders only.
   */
  rootMissing?: boolean;
  /** Computed on list: the path no longer exists on disk. Not persisted. */
  missing?: boolean;
  /** Computed on list: label of the owning device (client folders only). */
  deviceLabel?: string;
  /** Computed on list: the owning device has an open event stream right now. */
  deviceConnected?: boolean;
  /** Computed on list: the owning device is no longer paired (see MCP pinning ⑩). */
  orphaned?: boolean;
  /** Computed on list: where the mirror stands (client folders only). */
  syncState?: 'ok' | 'awaiting-sync' | 'root-missing';
  /** Computed on list: files the last sync could not mirror (too big, unreadable). */
  skippedCount?: number;
}

/**
 * 'claude' is the "Claude Code" folder (memory + session transcripts from one
 * machine, converted there). Unlike the others it is set by the connect flow,
 * never picked for an ordinary folder, and it does change behaviour: memory
 * files are learned even in 'use' mode (folder-index/learn.ts).
 */
export type ConnectedFolderKind = 'notes' | 'code' | 'docs' | 'private' | 'claude';

/**
 * A cheap look inside a folder, for the model that suggests its settings: what
 * the tree holds, never the files themselves (beyond one short README excerpt).
 * Taken on whichever machine the folder lives on — the server for its own
 * folders and mirrors, the desktop for a folder not yet connected from it.
 */
export interface FolderSample {
  /** The folder's own name (last path segment). */
  name: string;
  /** Files counted, up to the walk's cap; `truncated` when the cap was hit. */
  fileCount: number;
  truncated: boolean;
  /** Count per lower-cased extension ('' for none), most common first, top 20. */
  extensions: [string, number][];
  /** Top-level entries, directories with a trailing '/'. */
  topLevel: string[];
  /** Tell-tale names found anywhere in the walk (.git, .obsidian, package.json…). */
  markers: string[];
  /** A spread of relative file paths. */
  paths: string[];
  /** The start of a README (or the first Markdown file), if any. */
  excerpt?: { file: string; text: string };
}

/** What the model thinks a folder's settings should be (the wizard's / editor's fields). */
export interface FolderSuggestion {
  kind: ConnectedFolderKind | null;
  writable: boolean;
  memorize: boolean;
  index: boolean;
  learnMode: NonNullable<ConnectedFolder['learnMode']>;
  /** A one-line "what's in it", for an empty note field. */
  note: string;
  /** Why, in a sentence, shown beside the applied settings. */
  reason: string;
}

/** The mutable fields of a connected folder (label, mode, memorize, note, index, learning, kind). */
export type ConnectedFolderPatch = Partial<
  Pick<ConnectedFolder, 'label' | 'mode' | 'memorize' | 'note' | 'index' | 'learnMode' | 'learnModel'>
> & {
  /** A kind, or null to clear it. */
  kind?: ConnectedFolderKind | null;
};

// ---- Client-folder mirror sync (one-way, client → server) ----
//
// The owning device scans its folder, asks the server what differs
// (mirror:diff), streams the wanted files through POST /upload, lands them
// with mirror:apply, and closes the round with mirror:report. The server
// keeps a per-folder manifest of {size, client mtime} — its own filesystem
// mtimes mean nothing next to another machine's — and never initiates
// anything: the client list is authoritative over what leaves its disk.

/** One file as the owning device sees it, `rel` always '/'-separated. */
export interface MirrorManifestEntry {
  rel: string;
  size: number;
  mtimeMs: number;
}

/** One client folder bound to the calling device, as mirror:hello answers. */
export interface MirrorFolderInfo {
  folderId: string;
  clientPath: string;
  mode: 'read' | 'readwrite';
  label: string;
}

/** What mirror:diff answers: upload these, then ask apply to drop those. */
export interface MirrorDiffResult {
  want: string[];
  delete: string[];
  /**
   * The server manifest's identity. A server that sends it accepts a changes-
   * only diff ({ since, changed, removed }) against it on the next round; an old
   * server never sends it, and must only ever get the full file list.
   */
  epoch?: string;
  /** The changes-only diff named an epoch the server no longer has: send the full list. */
  resync?: boolean;
}

/**
 * mirror:diff's payload. Either the whole scan (`files`), or, once a server has
 * answered with an `epoch`, only what changed since the round that saw it:
 * a 90k-file folder is ~12 MB of manifest, and the full list every round kept
 * a slow uplink busy forever.
 */
export type MirrorDiffInput =
  | { files: MirrorManifestEntry[] }
  | { since: string; changed: MirrorManifestEntry[]; removed: string[] };

/** One mirror:apply batch: staged handles to land, and rels to remove. */
export interface MirrorApplyInput {
  puts: { rel: string; handle: string; size: number; mtimeMs: number }[];
  deletes: string[];
}

/**
 * Closes a sync round (state 'ok': stamps lastSyncedAt, records what the scan
 * skipped) or freezes it (state 'root-missing': the folder is unreachable on
 * the device — never treated as "everything was deleted").
 */
export interface MirrorReportInput {
  state: 'ok' | 'root-missing';
  skipped?: { rel: string; reason: string }[];
}

/**
 * One directory of the SERVER's filesystem, as the remote folder picker walks
 * it. The native OS picker opens on the client's machine, which is the wrong
 * disk whenever the server is elsewhere — so the picker asks the server for one
 * level at a time and renders this.
 */
export interface ServerFolderListing {
  /** Absolute path listed (resolved on the server). */
  path: string;
  /** Its parent, or null when `path` is the filesystem root. */
  parent: string | null;
  /** The server user's home directory — where browsing starts. */
  home: string;
  /** Sub-directories (dot-directories filtered), sorted by name. */
  dirs: { name: string; path: string }[];
  /** Set when `path` could not be read; `dirs` is empty and navigation stays up. */
  error?: string;
}

/**
 * Index health for one indexed connected folder (computed from its index DB —
 * never persisted in connected-folders.json).
 */
export interface FolderIndexStatus {
  /** Documents currently in the index. */
  indexedCount: number;
  /** Files seen but not indexed, total (sum of skippedByExt). */
  skippedCount: number;
  /** Skip breakdown: extension (or 'too-large' / 'binary') → count. */
  skippedByExt: Record<string, number>;
  /** Indexed docs still waiting for an embedding vector. */
  pendingEmbeds: number;
  /** Unix seconds of the last completed scan, or null before the first one. */
  lastScanTs: number | null;
  /** Total characters of indexed text (drives the "≈N model calls" estimate). */
  totalTextChars: number;
  /** Fact-learning state (the 'new'/'all' distill engine + attribution). */
  learn: {
    /** Docs not yet distilled at their current content (backlog + changed). */
    pending: number;
    /** Active facts attributed to this folder (source `folder:<id>`). */
    facts: number;
    /** Unix seconds of the last successful learn batch, or null. */
    lastTs: number | null;
  };
}

// ---- Scheduled tasks ----
//
// A scheduled task re-runs a prompt as a full autonomous agent turn on a schedule.
// It is created conversationally (the assistant's `schedule_task` tool) or edited
// in the Tasks tab. Every firing runs in a FRESH thread with no history — the
// prompt, the persona (if any) and recall are all it knows — so no chat ever
// accumulates run after run. Runs are silent by default; the agent calls
// `notify_user` when a run produces something worth surfacing, and that becomes
// mail (grouped per task in the Inbox). A run that sent mail keeps its thread,
// hidden from the Chats list and reachable from the mail's Work history; a run
// that sent none is deleted with its thread. Stem-owned (the pi backend has no
// concept of schedules), persisted as tasks.json under userData.

/** When a task fires: a recurring cron expression, or a one-time ISO datetime. */
export type TaskSchedule =
  | { kind: 'cron'; expr: string }
  | { kind: 'once'; at: string };

/**
 * Who a task's runs execute as — exactly one of:
 * - `default`: a plain run on the app's default model;
 * - `persona`: AS that persona (its worker, role prompt, memory, coding-agent
 *   pin and model settings; its notify_user mails arrive from it);
 * - `model`: a plain run pinned to a model (`provider/modelId`) and optional
 *   reasoning effort.
 * A union rather than independent fields so "persona set, model ignored" is not
 * a state a task can be in.
 */
export type TaskRunsAs =
  | { kind: 'default' }
  | { kind: 'persona'; personaId: string }
  | { kind: 'model'; model: string; effort?: string };

export interface ScheduledTask {
  /** Stable id (randomUUID). */
  id: string;
  /**
   * The conversation this task was scheduled FROM — a chat, or a mail persona's
   * hidden session when a persona scheduled it. Used only for the clock badge
   * on that chat's row and to keep an unattended run's task tools to its own thread.
   * No run ever writes to it: each firing gets a thread of its own.
   */
  threadId: string;
  /** The prompt re-run on each firing. */
  prompt: string;
  schedule: TaskSchedule;
  /** Paused tasks stay in the list but never fire. */
  enabled: boolean;
  /** ISO timestamp the task was created. */
  createdAt: string;
  /** ISO timestamp of the last completed run (for catch-up + the UI). */
  lastRunAt?: string;
  /** ISO timestamp of the next scheduled firing (computed; null once a `once` task is done). */
  nextRunAt?: string | null;
  /** Outcome of the most recent run. */
  lastStatus?: 'ok' | 'failed' | 'running';
  /**
   * Why the most recent run failed, cleared by the next run that doesn't. A row
   * that says only "failed" is a row nobody can act on: the reason lived in the
   * log at best, and for a whole class of failures not even there.
   */
  lastError?: string;
  /**
   * The firing in flight: when it started and, once the backend named it, its
   * thread. Cleared when the run settles, so one still set at boot is a run the
   * process died under — the schedule had already moved on, so without this the
   * firing vanished with the row stuck on "running".
   */
  inFlight?: { at: string; threadId?: string };
  /**
   * Short human label for the list, the chat badge and the task's mail subject:
   * the prompt's first line until a small model has written a name for it
   * (scheduler/title.ts), then that name.
   */
  title: string;
  /** The title is a written name for the current prompt; cleared whenever the prompt changes. */
  titleWritten?: boolean;
  /** Who and what this task's runs execute as (see {@link TaskRunsAs}). */
  runsAs: TaskRunsAs;
  /**
   * Set when Stem rewrote the prompt on the update that gave every run a thread
   * of its own: the old prompt was written for a run that could read its chat,
   * and a blind run needs everything spelled out. `original` is the prompt as
   * it stood, for Revert; cleared by Revert or by the user's own prompt edit.
   */
  rewritten?: {
    at: string;
    original: string;
    /** 'edit': the assistant's update_task changed it in a chat; absent: the stand-alone rewrite pass. */
    kind?: 'edit';
  };
  /**
   * The last few firings, newest first (at most TASK_RECENT_RUNS). The run
   * thread itself is deleted when it sent no mail, so this is the only trace a
   * quiet run leaves; `threadId` is set only for a run whose thread was kept.
   */
  recentRuns?: TaskRunRecord[];
  /**
   * The mail conversation this task reports into, when it was scheduled from
   * mail: a persona's session in that conversation, or a scheduled run that
   * itself reported there (a follow-up check scheduled by an earlier check).
   * Its notify_user mails land in that thread as replies, so a chain of
   * "check again in 15 minutes" tasks reads as one conversation in the Inbox
   * rather than a new mail per check. Absent = the task's own conversation,
   * opened by its first mail.
   */
  mailConversationId?: string;
}

/** One firing of a scheduled task, as the Tasks tab's Runs list shows it. */
export interface TaskRunRecord {
  /** ISO time the run started. */
  at: string;
  status: 'ok' | 'failed';
  /** Why it failed (clipped like lastError). */
  error?: string;
  /** The run's thread, kept because it sent mail (its mail item carries the same runThreadId). */
  threadId?: string;
  /** Stopped for an Allow/Deny that went out by mail. */
  parked?: boolean;
  /** Cut off by a server restart; the next boot ran it once more. */
  interrupted?: boolean;
}

/** How many firings a task remembers in `recentRuns`. */
export const TASK_RECENT_RUNS = 10;

/** What the assistant's `schedule_task` tool passes (exactly one of cron/at). */
export interface ScheduleTaskRequest {
  prompt: string;
  /** A 5-field cron expression for a recurring task. */
  cron?: string;
  /** An ISO datetime for a one-time task. */
  at?: string;
  /** Run the task as this persona (validated to exist when the task is created). */
  personaId?: string;
}

/** The assistant's update_task edit: any subset, at most one of cron/at. */
export interface UpdateTaskRequest {
  prompt?: string;
  cron?: string;
  at?: string;
  enabled?: boolean;
}

/** Editable fields when updating a task's schedule from the Tasks tab. */
export type TaskSchedulePatch = { schedule: TaskSchedule };

/** The Tasks tab's prompt editor: the instruction every run re-executes. */
export type TaskPromptPatch = { prompt: string };

/** The Tasks tab's "runs as" picker: replaces the whole choice. */
export type TaskRunsAsPatch = { runsAs: TaskRunsAs };

/** Main → renderer: the agent called notify_user during a run; show the alert modal. */
export interface TaskNotifyPayload {
  /** The run's own (hidden) thread — for scoping, not for opening. */
  threadId: string;
  taskId?: string;
  /** The mail conversation the notification landed in — what "Open" opens. Absent when the mail could not be delivered. */
  conversationId?: string;
  title?: string;
  message: string;
  /** ISO timestamp the notification fired. */
  at: string;
}

// ---- MCP servers ----

/**
 * HOW a server is spoken to: stdio = a spawned `command` + `args`; http = a
 * streamable-HTTP `url`. Not WHERE it runs — that is {@link McpServerLocation},
 * a perpendicular axis, and all four combinations are meaningful.
 */
export type McpTransport = 'stdio' | 'http';

/**
 * Which machine a server runs on, as the panel needs to render it. Absent on a
 * summary means the machine hosting stem-server, which is where every server has
 * always run.
 */
export interface McpServerLocation {
  deviceId: string;
  /** The device's label, carried along so a row can name a place without a second call. */
  label: string;
  /** The deviceId is no longer in the registry — that device was unpaired. */
  orphaned?: boolean;
  /**
   * What that device was called when the pin was written, kept in mcp.json
   * beside the id. Pairing mints a NEW id, so re-pairing the same Mac — after
   * the rollback in running-on-a-server.md, after an import, after switching to
   * "this computer's server" and back — orphans every server pinned to it. This
   * is what lets the orphan say which machine it meant instead of showing an id.
   *
   * A display fact and nothing else. Nothing routes on it, nothing matches on it
   * to decide what may run, and it is not in the spec fingerprint: a label is
   * typed by a person and duplicated as easily as it is chosen, and ⑩ refuses to
   * guess which machine an orphan meant precisely because guessing wrong runs
   * somebody's command somewhere they did not put it.
   */
  rememberedLabel?: string;
}

export interface McpServerSummary {
  name: string;
  transport: McpTransport;
  /** stdio only (empty string for http). */
  command: string;
  /** stdio only. */
  args: string[];
  /** http only (empty string for stdio). */
  url: string;
  /** Raw `auth_status` from the backend's MCP listing, when reported (e.g. 'o_auth'). */
  authStatus?: string;
  /**
   * Whether the server is connected on (re)start. A disabled server stays in
   * `mcp.json` (config + OAuth token preserved) but the bridge skips it. Derived
   * from `!def.disabled`.
   */
  enabled: boolean;
  /** Where it runs; absent = on the machine hosting the server. */
  location?: McpServerLocation;
  /** "Works with apps", as set; absent = matched by the server's name. */
  apps?: string[];
}

/**
 * Live connection status of an MCP server in the running app-server, from
 * `mcpServer/startupStatus/updated` notifications. `ready` = tools available;
 * `failed` = the server dropped (for remote OAuth servers, usually a rejected
 * token → needs re-login). Distinct from `authStatus`, which only reflects
 * whether credentials exist on disk, not whether the connection works.
 */
export interface McpServerStatus {
  status: string;
  error: string | null;
}

export interface McpServerInput {
  name: string;
  transport: McpTransport;
  /** Required for stdio. */
  command?: string;
  args?: string[];
  /** Required for http. */
  url?: string;
  /** Environment variables for the spawned stdio server (e.g. API tokens). */
  env?: Record<string, string>;
  /** HTTP headers for a remote server (e.g. `Authorization: Bearer …`). pi backend. */
  headers?: Record<string, string>;
  /**
   * OAuth (http only) for servers without dynamic client registration — you
   * pre-register an app with the provider and supply its credentials. When
   * `oauthClientId` is set, Stem's sign-in skips DCR and runs the confidential-
   * client code flow. `oauthScope` is the space/comma-separated scope string
   * (must match what you enabled on the provider app).
   */
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthScope?: string;
  /**
   * Pin the server to a paired desktop instead of running it where stem-server
   * runs. Omitted = the server's own machine, which is what every add has meant
   * so far. The label is NOT supplied here — it is read from the registry, so a
   * caller cannot make a row claim to be a machine it is not.
   */
  location?: { deviceId: string };
}

/**
 * What the Edit form is handed: the stored definition, with every value that
 * looks like a credential replaced by MCP_SECRET_MASK. Sending it back
 * unchanged keeps the stored value, which is what lets a person change one env
 * var or the URL without retyping the token beside it. The mask is a value a
 * person would not type, and a value that happens to equal it is kept rather
 * than saved — so the one thing this can never do is store the mask itself.
 */
export interface McpServerDetails {
  name: string;
  transport: McpTransport;
  command: string;
  args: string[];
  url: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  oauthClientId: string;
  /** MCP_SECRET_MASK when one is stored, '' when none is. */
  oauthClientSecret: string;
  oauthScope: string;
}

/** Stands in for a stored secret in McpServerDetails; see there. */
export const MCP_SECRET_MASK = '••••••••';

/**
 * Whether a stored MCP env var or header holds a credential, by its name: a
 * value cannot say what it is, and a name that says "token" is the one
 * convention every MCP server's README follows. Values under other names
 * (NODE_OPTIONS, PATH, a URL) are shown, because they change what runs.
 */
export function looksLikeMcpSecret(key: string): boolean {
  return /token|secret|passw|credential|api[_-]?key|private|authorization|cookie|bearer/i.test(key);
}

export interface McpLoginResult {
  ok: boolean;
  error?: string;
}

// ---- Servers pinned to a device (docs/mcp-device-pinning.md) ----
//
// A server with a `location` runs on a paired desktop instead of on the machine
// hosting stem-server, and everything below is what the two ends say to each
// other about one: what a device is asked to host, what it reports back, and the
// single call in flight between them.
//
// The types live here rather than beside the router because both ends need them
// and neither owns them — the desktop reads a request off its event stream and
// answers on a channel the server registered, so a copy on either side would be
// a copy that can drift.

/**
 * The name of the addressed control frame that carries one call to the device
 * hosting a server. A control frame rather than a push because it is addressed:
 * it goes to one device's streams and never enters the replay ring, which every
 * connected device is entitled to read (see transport/server.ts).
 */
export const MCP_REQUEST_FRAME = 'mcp-request';

/**
 * The name of the addressed control frame that tells one device its assignments
 * changed. It carries nothing: the answer to "what do I host now" is
 * `mcpHost:hello`, and a frame that also carried the new list would be a second
 * copy of that answer able to disagree with it.
 *
 * It exists because mcp.json is written centrally and read by whichever machine
 * runs the server. Without it, a pin edited from a phone — or by the assistant,
 * or from a second desktop — reaches the hosting machine only at its next launch
 * or reconnect, which means a removed server keeps its child alive over there
 * and a re-added one keeps running the spec it was approved for last week.
 */
export const MCP_ASSIGNMENTS_FRAME = 'mcp-assignments';

/**
 * The addressed control frame that tells the device a client-connected folder
 * lives on that the folder's registry entry changed (its mode, or it was
 * disconnected). Empty for the MCP frame's reason: `mirror:hello` is the answer.
 *
 * Without it, the device's mirrors.json — which its exec host reads to refuse
 * commands in read-only folders — catches up only at the next reconnect or the
 * 15-minute reconcile, so a folder just switched to Writable keeps refusing.
 */
export const MIRROR_FOLDERS_FRAME = 'mirror-folders';

/**
 * The transport half of an entry in mcp.json, as the machine that will actually
 * run the server needs it. Credentials are IN it — decrypted env values, header
 * values — because the spec is what the client connects with; it travels to
 * exactly one device, the one the entry names, over the same authenticated
 * stream everything else rides.
 */
export interface DeviceMcpSpec {
  /** stdio: the command spawned on the hosting machine. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** http: the URL opened FROM the hosting machine's own network. */
  url?: string;
  headers?: Record<string, string>;
}

/** One server a device is asked to host, and the hash it is approved against. */
export interface DeviceMcpAssignment {
  name: string;
  spec: DeviceMcpSpec;
  /**
   * The whole spec, hashed (src/shared/mcp-fingerprint.ts). Approval is per
   * fingerprint rather than per name, which is what makes editing an already
   * approved entry's `args` or `env` a new approval rather than a silent
   * widening (docs/mcp-device-pinning.md, ④).
   */
  fingerprint: string;
  /**
   * Switched off centrally. Sent rather than withheld, because "not yours any
   * more" and "yours, but off" are different facts and only the first should
   * cost this machine its approval: turning a server off and on again must not
   * ask you to approve a spec you already approved (the entry keeps its config
   * AND its approval — see setMcpServerEnabled). Nothing disabled ever starts
   * here; a host that receives one stops it and says so.
   */
  disabled?: boolean;
  /**
   * Names of `env`/`headers` values that are IN mcp.json and could not be
   * decrypted there — an import with the wrong passphrase, a rotated key. The
   * values are gone from the spec, so its fingerprint moved and the hosting
   * machine will ask for approval again; without this the card would say the
   * spec "changed", which is true and misleading. Nobody edited it, and
   * approving it starts a server missing a credential.
   *
   * Names only, and never the values: this is the same rule McpHostSpecPreview
   * follows, for the same reason.
   */
  lostSecrets?: string[];
}

/** One tool's real input schema, as the machine hosting it knows it. */
export interface DeviceMcpToolSchema {
  name: string;
  description?: string;
  /** The server's own JSON Schema, verbatim. Absent when the tool declares none. */
  inputSchema?: unknown;
  /**
   * Set when this could not be fetched from the hosting machine and was rebuilt
   * from the compact signature instead: what is missing, and why. It is rendered
   * into the schema's own `description` so the model reads it where it reads the
   * arguments, rather than somewhere it may not look.
   */
  partial?: string;
}

/** One tool on a hosted server, as the catalog block renders it. */
export interface DeviceMcpTool {
  name: string;
  description?: string;
  /** Compact argument signature; the full schema is fetched on demand. */
  signature?: string;
}

/**
 * What one hosted server looks like from the machine running it.
 *
 * `unapproved` is not a failure: the spec is sitting in that machine's Manage
 * panel waiting for someone to say yes, and saying so is what lets the assistant
 * tell the difference between a server that is broken and one nobody has agreed
 * to run yet.
 */
export interface DeviceMcpServerReport {
  name: string;
  status: 'ready' | 'failed' | 'unapproved';
  /** Why it is not ready, in the words the hosting machine used. */
  error?: string;
  /**
   * Which spec this report is about. The server already HAS the spec — it sent
   * it — so the fingerprint is enough to say which one, and a stale report from
   * before an edit is recognisable as one.
   */
  fingerprint?: string;
  tools?: DeviceMcpTool[];
}

/** A client's whole account of what it is hosting — `mcpHost:announce`. */
export interface DeviceMcpAnnouncement {
  servers: DeviceMcpServerReport[];
}

/** One device's last announcement, as the server remembers it. */
export interface DeviceMcpCatalogEntry {
  deviceId: string;
  /** ISO timestamp of the announcement, so a stale catalog can say how stale. */
  announcedAt: string;
  servers: DeviceMcpServerReport[];
}

/**
 * Every device's announced catalog, kept across disconnection on purpose: an
 * unavailable server stays listed and marked, so the assistant can say "once
 * your Mac is awake" instead of silently lacking the capability (③).
 */
export interface DeviceMcpCatalog {
  version: 1;
  devices: Record<string, DeviceMcpCatalogEntry>;
}

/** One call, addressed to the device hosting `server`. */
export interface DeviceMcpRequest {
  /**
   * Unguessable and single-use. Every server channel is also bound to ipcMain on
   * the desktop, so a renderer can call `mcpHost:result` — this id is what keeps
   * a forged answer from being able to affect anything but a request that device
   * was legitimately handed.
   */
  requestId: string;
  server: string;
  /**
   * `describe` is the on-demand half of the compact catalog: the per-turn block
   * carries names and a compact signature, and this fetches one tool's real
   * schema from the machine that handshook with it. It is a separate op rather
   * than a fatter `tools` because the whole point of the compact list is not
   * paying for schemas nobody asked for.
   */
  op: 'tools' | 'call' | 'describe';
  /** `call` and `describe` only. */
  tool?: string;
  args?: unknown;
}

/** What the hosting machine answers with — `mcpHost:result`. */
export type DeviceMcpResult =
  | { ok: true; tools?: DeviceMcpTool[]; content?: unknown; schema?: DeviceMcpToolSchema }
  | { ok: false; error: string };

// ---- Commands run on a paired computer (run_command's `device` target) ----
//
// The same rails as the pinned-MCP types above — an addressed control frame out,
// an ordinary RPC back — carrying one shell command instead of one tool call.
// The POLICY (allowlist / judge / approval card) runs on the server before any
// of this is sent; the machine at the far end holds the one decision the server
// must never make for it: whether it accepts commands at all, a client-local
// switch that is off until its owner turns it on there.

/**
 * The addressed control frame that carries one command to the device that will
 * run it. Addressed like MCP_REQUEST_FRAME and for the same reasons: one
 * device's streams only, never the replay ring.
 */
export const EXEC_REQUEST_FRAME = 'exec-request';

/** One command, addressed to the device that will run it. */
export interface DeviceExecRequest {
  /** Unguessable and single-use — same defence as {@link DeviceMcpRequest.requestId}. */
  requestId: string;
  /** The chat the command belongs to; the device keys its scratch folder off it. */
  threadId: string;
  command: string;
  /**
   * Optional working directory ON THE TARGET machine. Absolute paths only —
   * the default (absent) is the target's own per-chat scratch folder, and a
   * relative path would resolve against a folder the server cannot see.
   */
  cwd?: string;
  /** Already clamped by the server to the same [1s, 300s] the local path uses. */
  timeoutMs: number;
}

/**
 * What the device answers with — `execHost:result`. `text` carries the same
 * exit-code/stdout/stderr block the local executor produces, built on the
 * device, so the model reads one format wherever a command ran.
 */
export type DeviceExecResult = { ok: true; text: string } | { ok: false; error: string };

/**
 * The addressed frame that asks a device to write one file the server holds
 * (save_file into a writable folder that lives on that computer). Its own
 * frame, not a DeviceExecRequest with no command: a client that predates it
 * drops a frame it does not know, where it would have run an empty command
 * and answered "exit 0".
 */
export const EXEC_SAVE_FRAME = 'exec-save';

/** One file for the device to fetch from its outbox and write — answered on `execHost:result`. */
export interface DeviceSaveRequest {
  /** Unguessable and single-use — same defence as {@link DeviceExecRequest.requestId}. */
  requestId: string;
  threadId: string;
  /** The outbox entry holding the bytes (files/outbox.ts), fetched as GET /files/stem-outbox:<id>. */
  outboxId: string;
  /**
   * Absolute path ON THE DEVICE. The device writes it only inside a folder it
   * mirrors read & write, checked against its own list.
   */
  path: string;
}

/**
 * A device's account of whether it runs commands — `execHost:announce`, sent on
 * connect and whenever the switch is flipped. `platform` travels with it because
 * the server's policy (tier-1 grammar, the judge's shell name) is decided
 * against the platform of the machine that will run the command, and the device
 * is the authority on what it is.
 */
export interface DeviceExecAnnouncement {
  enabled: boolean;
  platform: 'darwin' | 'linux' | 'win32';
  /** Understands EXEC_SAVE_FRAME. Absent on clients that predate save_file. */
  saves?: boolean;
}

/** One device's last exec announcement, as the server remembers it. */
export interface DeviceExecHostEntry extends DeviceExecAnnouncement {
  deviceId: string;
  announcedAt: string;
}

/**
 * The exec host's account of THIS machine — the answer to `execHost:localState`,
 * a client-owned channel that never goes on the wire (same rule as
 * McpHostLocalState below).
 */
export interface ExecHostLocalState {
  enabled: boolean;
}

// ---- Computer control on the user's own Mac (the `computer` tool) ----
//
// Same rails as the exec device path — addressed control frames out, ordinary
// authenticated RPCs back, 128-bit single-use requestIds — carrying one
// screen action (screenshot, click, type, …) instead of one shell command.
// Which machine is the persona's `computer` pin, read from the live turn and
// never from the tool payload. The machine holds the two decisions the server
// must never make for it: whether it lets Stem drive its screen at all (a
// client-local switch, off until its owner flips it there), and the kill
// switch — the moment the person at that keyboard touches anything, the run
// is over.

export const COMPUTER_REQUEST_FRAME = 'computer-request';
/** The run for a thread is over (turn ended, cancelled, worker died): drop the banner, stop the helper. */
export const COMPUTER_END_FRAME = 'computer-end';

/**
 * One screen action, in the helper's own vocabulary. Coordinates are pixels of
 * the last screenshot — of the whole main display, or, once a window has been
 * selected for the run, of that window. In window mode the pointer actions are
 * delivered through Accessibility (a click is a hit-test + AXPress, keys go to
 * the app's process), so the app need not be in front and the user's own mouse
 * and keyboard are left alone; the AX kinds (snapshot, press, focus, menu,
 * set_value) act on element ids from the last snapshot.
 */
export type ComputerAction =
  | { kind: 'screenshot' }
  | { kind: 'cursor' }
  | { kind: 'move'; x: number; y: number }
  | { kind: 'click'; x?: number; y?: number; button: 'left' | 'right' | 'middle'; count: 1 | 2 | 3 }
  | { kind: 'drag'; from: { x: number; y: number }; to: { x: number; y: number } }
  | { kind: 'scroll'; x?: number; y?: number; dir: 'up' | 'down' | 'left' | 'right'; amount: number }
  | { kind: 'type'; text: string }
  | { kind: 'key'; combo: string }
  | { kind: 'hold'; combo: string; ms: number }
  | { kind: 'wait'; ms: number }
  | { kind: 'zoom'; x: number; y: number; w: number; h: number }
  | { kind: 'list_windows' }
  /** Pick the run's window by id or by app name (+ title substring); none of them = back to the whole screen. */
  | { kind: 'select_window'; windowId?: number; app?: string; title?: string }
  | { kind: 'snapshot'; depth?: number }
  | { kind: 'press'; id: number }
  | { kind: 'focus'; id: number }
  | { kind: 'menu'; id: number }
  | { kind: 'set_value'; id: number; text: string };

/** The window a run is working on, as the helper reports it back. */
export interface ComputerTarget {
  app: string;
  title: string;
  windowId: number;
}

export interface DeviceComputerRequest {
  /** Unguessable and single-use — same defence as {@link DeviceExecRequest.requestId}. */
  requestId: string;
  /** The turn's thread; the device keys its run (banner, helper, watchdog) off it. */
  threadId: string;
  action: ComputerAction;
  /**
   * False: skip the picture and answer with text alone — a step in the middle
   * of a batch, whose frame nobody would look at. Absent = the usual frame. A
   * Mac that predates the flag ignores it and answers with a frame anyway.
   */
  shot?: false;
}

/** A frame of the screen, as the device answers it. */
export interface ComputerScreenshot {
  jpegBase64: string;
  width: number;
  height: number;
  /** Display points per screenshot pixel (absent on a zoom, whose pixels are not clickable). */
  scale?: number;
  zoomed?: boolean;
}

export type DeviceComputerResult =
  | {
      ok: true;
      /** Absent only on the text-only answers (list_windows, and any action sent with `shot: false`). */
      screenshot?: ComputerScreenshot;
      cursor?: { x: number; y: number };
      /** The windows list or the accessibility snapshot. */
      text?: string;
      /** The run's window after this action; null = whole-screen mode. Absent when unchanged and unknown. */
      target?: ComputerTarget | null;
    }
  | {
      ok: false;
      error: string;
      /** The person at the machine took over (their input, or the banner's Stop). */
      aborted?: true;
    };

/** The three macOS grants the helper needs, as the device last saw them. */
export interface ComputerAccess {
  screen: boolean;
  accessibility: boolean;
  inputMonitoring: boolean;
}

/** A device's account of whether it lets Stem drive its screen — `computerHost:announce`. */
export interface DeviceComputerAnnouncement {
  enabled: boolean;
  platform: 'darwin' | 'linux' | 'win32';
  access?: ComputerAccess;
}

export interface DeviceComputerHostEntry extends DeviceComputerAnnouncement {
  deviceId: string;
  announcedAt: string;
}

/** `computerHost:event` — the device reporting that the person took over. */
export interface DeviceComputerEvent {
  threadId: string;
  kind: 'human-input';
}

/**
 * Where computer control stands on a Linux desktop, which needs Stem's GNOME
 * Shell extension (native/linux/gnome-extension): `ready`; `not-installed`
 * (or an older copy is installed); `relogin` (installed, loads at the next
 * login); `disabled` (turned off in GNOME's Extensions app); `extensions-off`
 * (all user extensions are off); `error` (the shell failed to load it);
 * `not-gnome` / `not-wayland` / `no-gjs` (this desktop cannot run it).
 */
export type LinuxComputerSetupState =
  | 'ready'
  | 'not-installed'
  | 'relogin'
  | 'disabled'
  | 'extensions-off'
  | 'error'
  | 'not-gnome'
  | 'not-wayland'
  | 'no-gjs';

export interface LinuxComputerSetup {
  state: LinuxComputerSetupState;
  error?: string;
}

/** The answer to `computerHost:localState` — client-owned, never on the wire. */
export interface ComputerHostLocalState {
  /** False where there is no helper to run (macOS before 14, other systems). */
  supported: boolean;
  enabled: boolean;
  access: ComputerAccess | null;
  /** Linux only: the GNOME Shell extension's setup. */
  linux?: LinuxComputerSetup;
}

// ---- Skill recorder: the person shows Stem a task, Stem writes the skill ----
//
// The Mac records what the person does by NAME (the AX role + label of what
// they clicked, the field they typed into, the page URL) plus the text they
// had in front of them. The desktop links each typed or pasted value to where
// it was seen (see desktop/recorder/matcher.ts); only the steps and those
// short source snippets go to the server, which writes a SKILL.md draft from
// them. Raw window text and pictures stay on the Mac, except the few pictures
// sent for a value no text explains.

export type RecordedStepKind = 'click' | 'type' | 'key' | 'copy' | 'cut' | 'paste' | 'switch' | 'note';

export interface RecordedStep {
  kind: RecordedStepKind;
  /** Milliseconds since the recording started. */
  t: number;
  app: string;
  bundleId?: string;
  window: string;
  /** The web page the step happened on (browsers' AXURL). */
  url?: string;
  /** click: what was clicked ("button", "row", "link"…) and what it said. */
  role?: string;
  label?: string;
  /** click: the titled region around it (`group "Delivery"`). */
  within?: string;
  /** click in a file list: the file's path, when the list exposes it. */
  file?: string;
  /** click on a file dialog's button: the selected files (paths or names), one per line. */
  files?: string;
  /** click in a file dialog: the folder it shows (a path, or only its name). */
  folder?: string;
  /** click on a dialog's button: the text the dialog showed then — its settings. */
  form?: string;
  /** click on a dialog's button: a picture of the dialog (Mac path / upload handle), for one authoring pass. */
  shot?: string;
  button?: 'right';
  count?: number;
  /** type/paste: the field and the value ("[password]" for secure fields). */
  field?: string;
  value?: string;
  before?: string;
  secure?: boolean;
  /** copy/cut/paste/note: the text. */
  text?: string;
  /** key: e.g. "return", "cmd+s". */
  combo?: string;
}

/** Where a value the person typed or pasted came from. */
export interface RecordingLink {
  /** Index into the example's steps. */
  step: number;
  value: string;
  /** `copy`: copied there and pasted here; `seen`: the text showed it. */
  via: 'copy' | 'seen';
  /** How it matched: as is, or after reading both as a date / number. */
  form: 'exact' | 'date' | 'number';
  source: { app: string; window: string; url?: string; t: number; snippet: string };
}

/** One recording, ready for the author. */
export interface RecordingExample {
  id: string;
  recordedAt: string;
  durationMs: number;
  steps: RecordedStep[];
  links: RecordingLink[];
  /** Values no text explains; pictures of what was on screen just before (Mac paths / upload handles). */
  unmatched: { step: number; value: string; shots: string[] }[];
  /** A long recording lost its middle: `steps` steps were dropped just before index `at`. */
  cut?: { at: number; steps: number };
  /** What the person and the author should know about how it was recorded ("Screen Recording was off…"). */
  notes?: string[];
}

export type RecordingDraftStatus = 'drafting' | 'ready' | 'saved' | 'discarded' | 'failed';

export interface RecordingVariable {
  /** What changes each run ("Delivery date"). */
  name: string;
  /** Where the skill finds it ("the delivery date in the supplier's email"). */
  from: string;
}

/** The card a recording becomes in its chat: the draft skill, open until saved or discarded. */
export interface RecordingDraft {
  id: string;
  threadId: string;
  createdAt: string;
  updatedAt: string;
  status: RecordingDraftStatus;
  /** Every example recorded for this draft (pictures dropped once authored). */
  examples: RecordingExample[];
  skill: { name: string; description: string; body: string } | null;
  variables: RecordingVariable[];
  questions: string[];
  /** Answers the person gave to earlier questions, fed to the next rewrite. */
  answers: { question: string; answer: string }[];
  /** Why there is no draft, or what went wrong. */
  message?: string;
  /** Set once saved. */
  savedSlug?: string;
  /** A saved skill that looks like the same procedure (dedup); Save then updates it. */
  duplicateOf?: string;
  /**
   * The steps that change something outside the screen (save, send, archive,
   * delete), named as recorded: a practice run's message asks the agent to
   * stop before each one unless the person says otherwise.
   */
  finalSteps?: string[];
  /** What the last practice-run rewrite changed, in plain words. */
  changes?: string[];
  /** An MCP server the author recommends for an app the skill drives by screen. */
  tip?: string;
  /** A practice run in progress: the agent trying the draft in this chat. */
  practice?: RecordingPractice;
}

/** A practice run of a draft: from its first turn until "Update the skill from this run". */
export interface RecordingPractice {
  /** The turn the practice message started; evidence is read from here on. */
  startTurnId: string;
  /** Turns settled since it started; the card offers the update once this is > 0. */
  turns: number;
  /** The person took over (mouse/keys on a computer run, Stop on a browser run). */
  takeover?: {
    kind: 'computer' | 'browser';
    at: string;
    why?: 'stuck' | 'unwanted' | 'other';
    note?: string;
  };
}

export interface RecordingSaveResult {
  ok: boolean;
  message: string;
  draft?: RecordingDraft;
}

/** What dictation on this Mac can take (client-owned; see desktop/dictation.ts). */
export interface DictationLanguages {
  available: boolean;
  /** Why not, when unavailable (not a Mac, older than macOS 26). */
  reason?: string;
  languages: { id: string; name: string }[];
  /** The Mac's own language, which "Automatic" uses. */
  current: string;
}

/** Live dictation text: `final` is settled, `volatile` the tail still being guessed. */
export interface DictationUpdate {
  session: number;
  final: string;
  volatile: string;
  /** The language's model is downloading (its first use on this Mac). */
  downloading?: boolean;
}

/** The Mac recorder, as the chat sees it. */
export interface RecorderState {
  phase: 'idle' | 'recording' | 'paused' | 'authoring';
  /** The chat the recording belongs to. */
  threadId: string | null;
  /** Re-recording for an existing draft ("Record another example"). */
  draftId: string | null;
  startedAt: number | null;
  steps: number;
  lastStep: string | null;
  error: string | null;
}

// ---- Browser control on the user's own Mac (the `browser` tool) ----
//
// The computer-control rails again — addressed control frames out, ordinary
// authenticated RPCs back, 128-bit single-use requestIds — but the far end is
// the Stem extension in the user's own browser (Arc, Chrome, Dia, Brave),
// reached from the desktop client through a native-messaging host. The guards
// are the computer-control ones by the user's choice (2026-10-05): the persona
// pin or the chat setting, a client-local switch on the Mac, the marker in the
// tab, and Stop. Any ordinary tab, no per-tab grants, no submit approvals.

export const BROWSER_REQUEST_FRAME = 'browser-request';
/** The run for a thread is over: the extension detaches and takes its markers down. */
export const BROWSER_END_FRAME = 'browser-end';

/**
 * A file the server put in its outbox for one upload: the Mac fetches the bytes
 * by `id` (single-use, bound to that device) before the extension needs them.
 */
export interface BrowserOutboxFile {
  id: string;
  name: string;
  size: number;
}

/**
 * One browser action. `tab` is a tab id from `tabs`; absent = the run's current
 * tab (the one it last opened or acted in). `ref` is an element reference from
 * the tab's last `snapshot` (e.g. "e12"); x/y are CSS pixels of the viewport,
 * as in the last screenshot.
 */
export type BrowserAction =
  | { kind: 'tabs' }
  | { kind: 'open'; url: string }
  | { kind: 'navigate'; tab?: number; url?: string; to?: 'back' | 'forward' | 'reload' }
  | { kind: 'snapshot'; tab?: number }
  | { kind: 'screenshot'; tab?: number; fullPage?: boolean }
  | { kind: 'click'; tab?: number; ref?: string; x?: number; y?: number; button?: 'left' | 'right' | 'middle'; count?: 1 | 2 }
  | { kind: 'hover'; tab?: number; ref?: string; x?: number; y?: number }
  | { kind: 'type'; tab?: number; ref?: string; text: string; submit?: boolean }
  | { kind: 'fill'; tab?: number; ref: string; value: string }
  | { kind: 'press'; tab?: number; key: string }
  | { kind: 'scroll'; tab?: number; ref?: string; dir?: 'up' | 'down' | 'left' | 'right'; amount?: number }
  | { kind: 'wait'; tab?: number; text?: string; url?: string; ms?: number }
  | { kind: 'dialog'; tab?: number; accept: boolean; text?: string }
  | { kind: 'evaluate'; tab?: number; script: string }
  | { kind: 'console'; tab?: number; errorsOnly?: boolean }
  | { kind: 'network'; tab?: number; filter?: string; request?: string }
  | { kind: 'upload'; tab?: number; ref: string; files: BrowserOutboxFile[] }
  | { kind: 'downloads'; wait?: boolean; ms?: number }
  | { kind: 'close'; tab?: number };

export interface DeviceBrowserRequest {
  /** Unguessable and single-use — same defence as {@link DeviceComputerRequest.requestId}. */
  requestId: string;
  /** The turn's thread; the extension keeps the run's tabs under it. */
  threadId: string;
  action: BrowserAction;
  /** The browser profile the model named; absent = the one the thread is using, else the Mac's default. */
  profile?: string;
  /**
   * The only profiles this turn may use (BrowserInfo.id), from the persona's
   * pin or the chat setting; absent = every profile. The Mac lists, resolves
   * and falls back within these alone.
   */
  allowed?: string[];
}

/** A finished download the Mac streamed up (POST /upload); the server files it for the thread. */
export interface BrowserDownloadReceipt {
  /** Staging handle from /upload. */
  handle: string;
  name: string;
  size: number;
  mime?: string;
}

export type DeviceBrowserResult =
  | {
      ok: true;
      /** The outline, the tab list, the script's value, the log — or a one-line account of the action. */
      text?: string;
      screenshot?: { jpegBase64: string; width: number; height: number };
      /** The tab the action ran in (becomes the run's current tab). */
      tab?: number;
      downloads?: BrowserDownloadReceipt[];
    }
  | {
      ok: false;
      error: string;
      /** The user pressed Stop (in the tab or the extension): the rest of the turn is refused. */
      stopped?: true;
    };

/** A browser with the Stem extension, as the Mac knows it. */
export interface BrowserInfo {
  /**
   * Stable key: the app bundle path the native host was launched from, then
   * "#" and the profile id the extension keeps in that browser profile. A key
   * without "#" was remembered before profiles were told apart (0.6.0).
   */
  id: string;
  /** The app's display name ("Arc", "Google Chrome"). */
  name: string;
  /**
   * The profile's name — the user's, or "Arc 2" when an app has several
   * unnamed ones. Absent for an app's only profile until the user names it.
   */
  profile?: string;
  /** `profile` is the user's name for it, not a number Stem gave. This Mac's Settings only. */
  named?: boolean;
  /** A few sites open in the profile when it last connected, to tell unnamed ones apart. This Mac's Settings only. */
  hint?: string;
  connected: boolean;
  /** The extension's version, when connected. */
  version?: string;
}

/** A device's account of whether it lets Stem drive its browser — `browserHost:announce`. */
export interface DeviceBrowserAnnouncement {
  enabled: boolean;
  platform: 'darwin' | 'linux' | 'win32';
  browsers: BrowserInfo[];
  /** The browser Stem uses on this computer (BrowserInfo.id); absent = none known yet. */
  chosen?: string;
  /**
   * This Mac keeps an action within DeviceBrowserRequest.allowed. A Mac
   * without it (older than 0.7.0) would ignore the list, so the server never
   * sends it a limited action.
   */
  enforcesProfiles?: true;
}

export interface DeviceBrowserHostEntry extends DeviceBrowserAnnouncement {
  deviceId: string;
  announcedAt: string;
}

/** `browserHost:event` — the user pressed Stop for this thread's run. */
export interface DeviceBrowserEvent {
  threadId: string;
  kind: 'stopped';
}

/** The answer to `browserHost:localState` — client-owned, never on the wire. */
export interface BrowserHostLocalState {
  /** False on every platform but macOS for now. */
  supported: boolean;
  enabled: boolean;
  browsers: BrowserInfo[];
  chosen: string | null;
  /** Where Set up put the extension (for Load unpacked); null before Set up ran. */
  extensionPath: string | null;
  /** The browsers on this Mac Set up's steps offer to open, the one Stem would open first leading. */
  setupBrowsers: SetupBrowser[];
}

/** A browser on this Mac the extension can be loaded into. */
export interface SetupBrowser {
  name: string;
  /** What `open -a` takes ("Brave Browser"). */
  app: string;
  /** Its extensions page, to type into the address bar. */
  extensionsUrl: string;
  /** A Snap or Flatpak browser's own copy of the extension, when it cannot read the shared one. */
  extensionPath?: string;
}

// ---- Model servers on the user's own devices (LocalProviderSettings.location) ----
//
// pi talks HTTP to a loopback relay inside stem-server; the relay hands each
// request to the device as an addressed control frame, and the device answers
// with ordered chunk batches over ordinary authenticated RPCs (`llmHost:chunk`).
// Same rails as the exec and harness paths: off the replay ring, 128-bit
// single-use request ids. A cancel frame exists because pi aborts streams
// (the user stops a turn), and an abandoned generation would keep the Mac's
// GPU busy for nothing.

/** Addressed control frame carrying one HTTP request to the device. */
export const LLM_REQUEST_FRAME = 'llm-request';
/** Addressed control frame telling the device the caller hung up. */
export const LLM_CANCEL_FRAME = 'llm-cancel';

export interface DeviceLlmRequest {
  requestId: string;
  /** Absolute URL on the device's side; the device refuses anything off its own network. */
  url: string;
  method: 'GET' | 'POST' | 'OPTIONS';
  headers: Record<string, string>;
  body?: string;
}

/**
 * One batch of a response, `llmHost:chunk`. `seq` orders them (0, 1, 2, …);
 * the first carries `status` and `headers`, the last `done` or `error`. An
 * empty batch is a heartbeat while the server is still loading a model.
 */
export interface DeviceLlmChunk {
  requestId: string;
  seq: number;
  status?: number;
  headers?: Record<string, string>;
  data?: string;
  done?: true;
  error?: string;
}

/** The answer to a chunk: `live: false` = nobody is listening any more, abort. */
export interface DeviceLlmAck {
  live: boolean;
}

// ---- Coding agents on the user's own devices (coding_agent's `device`) ----
//
// Same rails as the exec device path: addressed control frames out (one
// device's streams only, never the replay ring), ordinary authenticated RPCs
// back, 128-bit single-use requestIds as the whole correlation story, and a
// client-local consent switch the server only ever hears announcements about.
// What is different is deliberate: a harness turn has no self-bound, so —
// unlike exec's no-cancel rule (exec-device/router.ts) — there IS a cancel
// frame. It maps to ACP's graceful turn cancel on the client, never a process
// signal, and it can only name a turnId the server itself minted, so the
// bigger-capability argument that rules out killing processes does not apply.

/** Addressed control frame carrying one ensure/run to the hosting device. */
export const HARNESS_REQUEST_FRAME = 'harness-request';
/** Addressed control frame asking the device to gracefully cancel one turn. */
export const HARNESS_CANCEL_FRAME = 'harness-cancel';

/** One harness operation, addressed to the device that will run it. */
export type DeviceHarnessRequest =
  | {
      /** Unguessable and single-use — same defence as {@link DeviceExecRequest.requestId}. */
      requestId: string;
      op: 'ensure';
      agent: string;
      /** Absolute path ON THE TARGET machine; the device validates it. */
      cwd: string;
      /** A session the device minted earlier, to resume; absent starts fresh. */
      sessionId?: string;
      /** Model pin from the driving persona; absent = agent default. */
      model?: string;
      /** The persona's Auto opt-in (PersonaHarnessPin.autoMode); absent = acceptEdits. */
      autoMode?: true;
    }
  | {
      /** For a run the requestId IS the turnId — events and the cancel frame cite it. */
      requestId: string;
      op: 'run';
      agent: string;
      cwd: string;
      sessionId: string;
      prompt: string;
      /** Model pin, re-sent so the device's restart re-ensure keeps it. */
      model?: string;
      /** Auto opt-in, re-sent for the same reason. */
      autoMode?: true;
      /** Enforced by the CLIENT (it owns the adapter); default ~2h there. */
      maxTurnMs?: number;
    }
  | {
      /** Unguessable and single-use, like the other ops. */
      requestId: string;
      /**
       * Enumerate the models the agent offers on THIS device — a read-only
       * probe (start/reuse a session, read its advertised model list), never a
       * turn. Answers the persona editor; the switch on that machine still gates
       * it, so a device that runs no coding agents answers with a refusal.
       */
      op: 'models';
      agent: string;
    };

export interface DeviceHarnessCancel {
  turnId: string;
}

/**
 * What the device answers a held request with — `harnessHost:result`.
 * Ensure answers a sessionId; run answers the turn's outcome and the last
 * event sequence it sent (gaps below it are log lines, not failures — the
 * result is the sole authority).
 */
export type DeviceHarnessResult =
  | { ok: true; sessionId: string }
  | { ok: true; stopReason: 'end_turn' | 'cancelled' | 'max_turn'; text: string; finalSeq: number }
  | { ok: true; models: string[]; currentModelId?: string }
  | { ok: false; error: string };

/**
 * One flushed batch of live turn events — `harnessHost:event`, POSTed every
 * 250ms/64 events while a turn runs; an EMPTY batch every 15s is the
 * heartbeat. The ack ({action}) is load-bearing: every POST is a cancellation
 * delivery opportunity, which is what covers a lost cancel frame.
 */
export interface DeviceHarnessEventBatch {
  turnId: string;
  /** Sequence of the first event in this batch; stale batches are dropped. */
  firstSeq: number;
  events: unknown[];
  state: 'running' | 'awaiting-permission';
}

/** The server's ack to an event batch. */
export interface DeviceHarnessEventAck {
  action: 'continue' | 'cancel';
}

/**
 * A permission ask escalated from the device's harness —
 * `harnessHost:permission`, a BLOCKING RPC answered when the card settles.
 * `permissionId` is the client-minted idempotency key: a retry after a
 * transport drop reuses it and gets the same answer, never a second card.
 */
export interface DeviceHarnessPermissionAsk {
  turnId: string;
  permissionId: string;
  title: string;
  toolName?: string;
  /** Exact shell input for a kind-'execute' ask; the server's approval tiers key off it. */
  command?: string;
  description?: string;
  options: HarnessApprovalOption[];
  content?: HarnessApprovalContent[];
}

/** The card's answer to a device ask; `expired` means nobody answered. */
export type DeviceHarnessPermissionDecision = { optionId: string } | { expired: true };

/**
 * A device's account of whether it runs coding agents — `harnessHost:announce`,
 * sent on connect and whenever the switch is flipped.
 */
export interface DeviceHarnessAnnouncement {
  enabled: boolean;
  platform: 'darwin' | 'linux' | 'win32';
}

/** One device's last harness announcement, as the server remembers it. */
export interface DeviceHarnessHostEntry extends DeviceHarnessAnnouncement {
  deviceId: string;
  announcedAt: string;
}

/** The harness host's account of THIS machine — client-owned, never on the wire. */
export interface HarnessHostLocalState {
  enabled: boolean;
}

// ---- What the MCP host on THIS machine has to say about itself ----
//
// The types below never go on the wire. They are the answer to
// `mcpHost:localState`, a client-owned channel, because approval is a fact about
// one computer: the panel in a window on your Mac is asking your Mac, and a
// server pinned to some other device has nothing to answer with. That is also
// what makes the panel work against a server whose client half is a phone or an
// older build — the question was never sent anywhere.

/**
 * What approving a spec would run, with the credential VALUES left out.
 *
 * The spec itself carries decrypted API keys and bearer headers; it stops in the
 * main process, where the thing that spawns lives. A card needs to show what
 * gets executed, not what it gets executed with, so the names of the variables
 * travel and their values do not — enough to notice `AWS_SECRET_ACCESS_KEY`
 * appearing in something you thought only read your notes.
 */
export interface McpHostSpecPreview {
  command?: string;
  args?: string[];
  url?: string;
  /** Names only. */
  envKeys?: string[];
  /** Names only. */
  headerKeys?: string[];
}

/** One spec pinned to this machine that nobody here has said yes to yet. */
export interface McpHostPendingServer {
  name: string;
  /** The fingerprint being approved; the approval is sent back with it. */
  fingerprint: string;
  preview: McpHostSpecPreview;
  /**
   * True when this machine had approved a DIFFERENT spec under this name. The
   * card says "changed" rather than "new", because the two are answered
   * differently by somebody who knows they did not edit it.
   */
  changed: boolean;
  /**
   * Set when the spec looks like it can run anything, rather than exposing a
   * bounded set of tools. ⑤ removed per-call confirmation on the argument that
   * an MCP server's surface is fixed at approval time — for a shell-like server
   * that argument does not hold, and the card has to say so out loud.
   */
  unbounded?: string;
  /**
   * Names of credentials this spec carries whose values could not be read on the
   * machine holding mcp.json. See DeviceMcpAssignment.lostSecrets — the card says
   * a value was LOST rather than changed, because the two are answered
   * differently and only one of them is somebody's own edit.
   */
  lostSecrets?: string[];
}

/** How one server pinned to this machine is doing, right now, here. */
export interface McpHostServerStatus {
  status: 'starting' | 'ready' | 'failed' | 'unapproved' | 'disabled';
  /** Why it is not ready, in the words the failure used. */
  error?: string;
  /** How many tools it exposed, once it has connected. */
  tools?: number;
}

/** Everything the panel needs about the MCP servers hosted on this computer. */
export interface McpHostLocalState {
  /** server name → the fingerprint this machine approved. */
  approved: Record<string, string>;
  pending: McpHostPendingServer[];
  status: Record<string, McpHostServerStatus>;
  /**
   * Set when the server this client is talking to is older than this build and
   * does not answer the host channels at all. Everything else here is then
   * empty — not because nothing is pinned here, but because there was nobody to
   * ask — and an empty panel that says nothing is the one answer a person cannot
   * act on.
   */
  unsupported?: string;
}

// ---- Assistant-initiated MCP changes (the `stem-admin` self-management server) ----
//
// When the chat assistant calls its add/remove MCP tools, the backend gates the
// call through an approval. Stem surfaces that as an in-app confirm card; only on
// approval is the MCP config written and hot-reloaded.

/**
 * A pending assistant-proposed MCP change awaiting the user's approval.
 * `id` is the backend's approval request id — pass it back to approve/decline.
 */
export interface McpAdminProposal {
  id: number | string;
  threadId: string;
  action: 'add' | 'remove' | 'edit';
  /** Present for `add`: the server the assistant wants to configure. */
  input?: McpServerInput;
  /** The server name: what to remove or edit, and the label for an add. */
  name?: string;
  /** Present for `edit`: only what changes. Everything it leaves out stays as stored. */
  patch?: McpServerPatch;
  /** Present for `edit`: how the server is reached now, so the card can show old → new. */
  before?: {
    command?: string;
    args?: string[];
    url?: string;
    /** Names of stored env vars / headers (and the OAuth client secret) the edit keeps. */
    keptKeys?: string[];
  };
}

/**
 * A change to one existing MCP server, made by the assistant's `edit_mcp_server`.
 * An add replaces the whole entry, and the assistant cannot read a stored token
 * back, so before this it could not change a command without wiping the token
 * beside it. Omitted fields keep their stored values; `env` / `headers` set only
 * the keys they name, and `removeEnv` / `removeHeaders` drop keys.
 */
export interface McpServerPatch {
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  removeEnv?: string[];
  removeHeaders?: string[];
}

/**
 * The assistant proposed a change to the user's custom instructions (via the
 * `set_custom_instructions` tool). Surfaced as a confirm card where the user edits
 * the resulting text and picks the target surface before it's applied. `id` is the
 * bridge's elicitation id — pass it back to apply/cancel.
 */
export interface InstructionsProposal {
  id: number | string;
  threadId: string;
  /** What the assistant asked for; the card computes the resulting text from it. */
  action: 'append' | 'replace' | 'clear';
  /** The text the assistant wants to append/replace with ('' for clear). */
  incomingText: string;
  /** The surface the assistant hinted at; the card defaults to it but the user decides. */
  suggestedSurface?: 'main' | 'quickChat';
}

/**
 * The assistant wants to save a procedure as a skill and the mode is `ask`, so the
 * write waits on a card. `id` is the bridge's elicitation id — pass it back to
 * apply or cancel.
 *
 * The card shows the whole file because that is the point: a skill is followed on
 * later turns, so an unreviewed one is a standing instruction nobody read. The
 * user can edit the text before accepting.
 */
export interface SkillProposal {
  id: number | string;
  threadId: string;
  /** Slug and heading of the proposed skill; also the folder name. */
  name: string;
  description: string;
  /** The full body, front-matter excluded. */
  body: string;
  /** True when this would overwrite an existing skill rather than add one. */
  isPatch: boolean;
  /** Which surface asked: a live tool call, the end-of-turn pass, or `/learn`. */
  origin: 'assistant' | 'turn' | 'learn';
}

/** Outcome of `/learn`. `message` is written to be shown to the user verbatim. */
/** What `/compact` did. Either count is null when pi did not report it. */
export interface CompactChatResult {
  tokensBefore: number | null;
  /** pi's estimate of the condensed context, before the next turn measures it. */
  tokensAfter: number | null;
}

export type SkillLearnResult =
  | { ok: true; slug: string; saved: boolean; message: string }
  | { ok: false; message: string };

/** State of the one-time migration off the pre-rebuild skill library. */
export interface SkillsResetStatus {
  needed: boolean;
  count: number;
}

/** What the migration did. `exportFolder` is a subfolder name under Files. */
export interface SkillsResetResult {
  exported: number;
  exportFolder: string;
  removed: number;
}

/**
 * What one curator pass did, alongside the fresh listing. The counts travel with
 * the list because a merge and a no-op leave the panel looking the same from the
 * outside — the list just quietly changes — and the caller cannot tell them apart
 * by diffing it.
 */
export interface SkillsCurateResult {
  skills: SkillSummary[];
  /** Skills split into one skill per job. Optional: a server older than the renderer omits it. */
  split?: number;
  merged: number;
  archived: number;
  /**
   * Skills the deterministic lifecycle clock retired on this run (server/skills/
   * lifecycle.ts) — reported separately from `archived` because it is not the
   * curator's doing: no model saw them, they simply went untouched past the cutoff.
   */
  expired: number;
}

/** Main -> renderer: a pending approval was answered or expired. */
export interface ApprovalResolvedPayload {
  id: string;
}

// ---- Command execution (the `run_command` tool) ----

/**
 * A command that fell through the exec policy's auto-approve tiers (static
 * allowlist → LLM judge) and needs the user's decision. Surfaced as an approval
 * card; `id` is minted by the ExecService — pass it back to resolve.
 */
export interface ExecApprovalRequest {
  id: string;
  threadId: string;
  /** The full shell command awaiting approval. */
  command: string;
  /** The resolved working directory it would run in. */
  cwd: string;
  /**
   * What "Always allow" would persist to the user allowlist: the learnable prefix
   * of every chained segment not already allowlisted. Empty = nothing learnable
   * (the command has shell semantics tier 1 can never match), so the card offers
   * no "Always allow" button.
   */
  prefixes: string[];
  /**
   * The LLM judge's verdict that caused the escalation.
   * null = judge skipped (manual mode); 'failed' = complete() threw before a verdict.
   */
  judgeVerdict: 'unsafe' | 'unsure' | 'failed' | null;
  /**
   * The judge's short reason, or — when the check failed — why it could not run,
   * in the same lowercase-fragment shape. The underlying error goes to the log.
   */
  judgeReason?: string;
  /**
   * Set when the command targets a paired computer instead of the machine Stem
   * runs on. The card must say so — approving a command is approving WHERE it
   * runs as much as what runs — and "Always allow" learns into that device's own
   * allowlist rather than the shared one.
   */
  deviceId?: string;
  /** The device's label at the moment the card was raised, for the card text. */
  deviceLabel?: string;
  /**
   * When this card stops being answerable (epoch ms), or absent while it is still
   * queued behind an older one — a card nobody can see yet is not running a clock.
   * The server arms the head of the queue and says so on {@link ExecApprovalArmed};
   * the card counts down to it, because a deadline nobody was shown is one the
   * user can only discover by being told, afterwards, that they said no.
   */
  expiresAt?: number;
}

/** `exec:approvalArmed` — a queued card reached the head and its clock started. */
export interface ExecApprovalArmed {
  id: string;
  /** Epoch ms; the card is answerable until then. */
  expiresAt: number;
}

/** The user's answer to an exec approval card. */
export type ExecDecision = 'allowOnce' | 'alwaysAllow' | 'deny';

// ---- Coding harness (coding_agent) approvals ----

/** A piece of the ACP permission request's tool content the card can render. */
export type HarnessApprovalContent =
  | { type: 'diff'; path: string; oldText?: string; newText?: string }
  | { type: 'text'; text: string };

/** One choice the harness offered (ACP permission options, passed through). */
export interface HarnessApprovalOption {
  optionId: string;
  /** ACP option kind ('allow_once', 'allow_always', 'reject_once', ...). */
  kind?: string;
  name?: string;
}

/**
 * `harness:approvalRequest` — an external coding agent escalated a tool call
 * and Stem raises a card. The options are still the harness's own and the
 * chosen one goes back to it verbatim — but since the approval tiers moved in
 * front of the card, only escalations get here: Stem auto-answers command asks
 * the approval mode clears (allowlist / LLM judge / yolo), and a card carries
 * the verdict that put it on screen.
 */
export interface HarnessApprovalRequest {
  id: string;
  threadId: string;
  agent: string;
  /** "this server" or the hosting device's label — approving WHERE it runs matters. */
  hostLabel: string;
  /** The harness's own title for the ask (usually the command or tool name). */
  title: string;
  description?: string;
  options: HarnessApprovalOption[];
  content?: HarnessApprovalContent[];
  /**
   * Why the tiers escalated a command ask: the judge's verdict, or null when
   * manual mode skipped the judge. Absent on non-command asks.
   */
  judgeVerdict?: 'unsafe' | 'unsure' | 'failed' | null;
  judgeReason?: string;
  /**
   * Set when the command references a read-only folder: never auto-approved,
   * whatever the mode. Unlike exec this is advisory — the agent, not Stem,
   * runs the command, so the user may still allow it.
   */
  guardReason?: string;
  /** Same visible-clock contract as {@link ExecApprovalRequest.expiresAt}. */
  expiresAt?: number;
}

/** `harness:approvalArmed` — a queued harness card reached the head of the queue. */
export interface HarnessApprovalArmed {
  id: string;
  expiresAt: number;
}

/**
 * `harness:progress` — a throttled live update for a running coding_agent
 * call ("claude: editing src/foo.ts · 12 tool calls · $0.40"). Missing one is
 * harmless: the final state rides the tool result when the turn settles.
 */
export interface HarnessProgress {
  threadId: string;
  runId: string;
  agent: string;
  detail: string;
  /** The turn strip row to update, when the tool call said which one it is. */
  itemId?: string;
  /** True on the run's last update. */
  settled?: boolean;
}

/** `mcp/login/url` — the OAuth authorize URL, streamed mid-login as a fallback link. */
export interface McpLoginUrlParams {
  name: string;
  url: string;
}

// ---- Memory ----

export interface MemorySettings {
  enabled: boolean;
  useMemories: boolean;
  generateMemories: boolean;
  /** Max chat text kept in the episodic store, in bytes (0 = unlimited). */
  episodicLimitBytes: number;
  /** New-fact count that triggers an automatic tidy-up (0 = manual only). */
  tidyThreshold: number;
  /** Maximum non-pinned durable facts selected for one turn. */
  maxRelevantFacts: number;
}

/** Metadata for the Level-2 episodic store, shown in the Memory → Recall sub-tab. */
export interface EpisodicStats {
  /** Number of captured messages in the episodic store. */
  messageCount: number;
  /** UTF-8 bytes of captured message text — what the storage limit counts. */
  textBytes: number;
  /** On-disk size of recall.sqlite (+ WAL sidecar) in bytes, vectors and facts included. */
  sizeBytes: number;
}

/** `note` is a user-provided memory; `native` is a backend-generated technical file. */
export type MemoryFileKind = 'note' | 'native';

/** One on-disk memory markdown file; `exists:false` when not yet written. */
export interface MemoryFile {
  name: string;
  label: string;
  content: string;
  exists: boolean;
  kind: MemoryFileKind;
  /** Notes only: the durable-fact id, for the "forget this" affordance. */
  id?: number;
  /** Notes only: the cleaned fact (boilerplate/blockquote stripped). */
  statement?: string;
  /** Notes only: short human chip for how it was captured. */
  source?: string;
  category?: FactCategory;
  sensitivity?: FactSensitivity;
  confidence?: number;
  status?: FactStatus;
  pinned?: boolean;
  validUntil?: number | null;
  evidenceCount?: number;
  /** Notes only: turns this fact was injected into / visibly used by the reply. */
  timesInjected?: number;
  timesUsed?: number;
  lastUsedAt?: number | null;
  /** Notes only: how many images were saved with this fact. */
  imageCount?: number;
  /** Notes only: when the fact was first learned (unix seconds). */
  createdAt?: number;
}

/** One thread's rolling episodic summary (Level 1.5), shown in Memory → Recall. */
export interface ThreadSummary {
  id: number;
  threadId: string;
  text: string;
  firstTs: number;
  lastTs: number;
  messageCount: number;
  updatedAt: number;
}

export interface MemoryContents {
  files: MemoryFile[];
  /** True when no file has any non-whitespace content. */
  isEmpty: boolean;
}

/** Which selection path chose a turn's durable facts (see chooseFacts in recall/inject). */
export type FactTier =
  | 'reranked'
  | 'hybrid'
  | 'embedding'
  | 'lexical'
  | 'pinned-only'
  | 'none'
  // Recall v1 values remain readable on previously recorded active turns.
  | 'all'
  | 'recency';

export type FactCategory =
  | 'identity'
  | 'preference'
  | 'relationship'
  | 'work'
  | 'project'
  | 'health'
  | 'finance'
  | 'location'
  | 'schedule'
  | 'other';
export type FactSensitivity = 'standard' | 'sensitive';
export type FactStatus = 'active' | 'conflicted' | 'superseded';
export type FactSelectionReason = 'pinned' | 'semantic' | 'lexical';

export interface FactEvidence {
  id: number;
  messageId: number | null;
  threadId: string | null;
  role: 'user' | 'assistant' | null;
  timestamp: number;
  excerpt: string;
  /** 'folder_doc' = an indexed connected-folder file (folderId/relPath set).
   *  'assistant_claim_web' = an assistant message from a turn that used web tools,
   *  i.e. the excerpt may restate untrusted public-web content. */
  origin: 'explicit_user' | 'user_message' | 'assistant_claim' | 'assistant_claim_web' | 'legacy' | 'folder_doc' | 'segment_context' | 'contact_mail';
  /** Connected-folder id, for 'folder_doc' evidence. */
  folderId?: string | null;
  /** Folder-relative file path, for 'folder_doc' evidence. */
  relPath?: string | null;
}

export interface FactDetails {
  id: number;
  text: string;
  source: string;
  category: FactCategory;
  sensitivity: FactSensitivity;
  confidence: number;
  status: FactStatus;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  validFrom: number | null;
  validUntil: number | null;
  supersededBy: number | null;
  /** How many turns this fact was injected into (graded turns only). */
  timesInjected: number;
  /** How many of those turns the reply visibly drew on it. */
  timesUsed: number;
  lastUsedAt: number | null;
  /** Last time an injection of this fact was graded (used or not). */
  lastGradedAt: number | null;
  evidence: FactEvidence[];
  /** Images saved with the note (composer `/note` + attached picture). */
  images: FactImage[];
}

/** An image stored alongside a durable fact, as shown in the fact's details. */
export interface FactImage {
  id: number;
  name: string;
  mime: string;
  /** Stored bytes. */
  size: number;
  /** `data:<mime>;base64,…` — the full image, for the details view. */
  dataUrl: string;
}

export interface MemoryConflict {
  id: number;
  factA: FactDetails;
  factB: FactDetails;
  reason: string;
  createdAt: number;
}

/** Resolutions the user can pick in the Conflicts card. */
export type ManualConflictResolution = 'keep_newer' | 'keep_older' | 'keep_both';
/** Resolutions the background adjudicator records (never user-selectable). */
export type AutoConflictResolution = 'auto_supersede' | 'auto_keep_both' | 'auto_rewrite';
export type ConflictResolution = ManualConflictResolution | AutoConflictResolution;

/** A conflict the background adjudicator resolved, for the audit list in the Facts tab. */
export interface AutoResolvedConflict {
  id: number;
  factA: FactDetails;
  factB: FactDetails;
  reason: string;
  resolution: AutoConflictResolution;
  resolvedAt: number;
}

export interface MemoryRebuildStatus {
  state: 'available' | 'running' | 'paused' | 'complete' | 'failed';
  processedMessages: number;
  totalMessages: number;
  cursorMessageId: number;
  cursorOffset: number;
  lastError?: string;
}

/**
 * Every background pass that the toolbar activity indicator can report. One id
 * per logical job, not per call site: the folder passes run once per connected
 * folder but share a kind (the folder's label lands in `detail`).
 */
export type ActivityKind =
  | 'models.factRerank'
  | 'memory.distill'
  | 'memory.summaries'
  | 'memory.relationCheck'
  | 'memory.relationSweepBackfill'
  | 'memory.adjudicate'
  | 'memory.consolidate'
  | 'memory.groups'
  | 'memory.profile'
  | 'memory.people'
  | 'memory.deepCheck'
  | 'memory.episodicEmbed'
  | 'memory.factEmbed'
  | 'memory.summaryEmbed'
  | 'memory.summaryBackfill'
  | 'memory.rebuild'
  | 'skills.curate'
  | 'folders.scan'
  | 'folders.embed'
  | 'folders.learn'
  | 'mirror.sync'
  | 'harness.run'
  | 'chatIndex.backfill'
  | 'models.embed'
  | 'models.rerank'
  | 'tasks.run'
  | 'mail.deliver'
  | 'chats.autoFile';

/**
 * One background run — in flight, or finished and kept in the history buffer.
 * `activeMs` accumulates only time actually spent working: the stepped passes
 * (rebuild, folder learn, model download) yield to interactive work and resume
 * minutes later, so wall-clock start→finish would read as hours of "work".
 */
export interface ActivityEntry {
  id: string;
  kind: ActivityKind;
  /** Imperative while running ("Distilling facts"); the UI past-tenses history rows. */
  label: string;
  /** What the run actually did ("Learned 3 facts") or which folder it was for. */
  detail?: string;
  startedAt: number;
  activeMs: number;
  state: 'running' | 'done' | 'failed';
  /** Stepped passes only — oneshot runs are too short for a bar to mean anything. */
  progress?: { done: number; total: number };
  error?: string;
  /**
   * The mail conversation this run works or wrote to. Makes the row a doorway —
   * clicking opens the conversation, and a running mail row carries a Stop control.
   */
  conversationId?: string;
}

/** Everything the activity popover renders, pushed on `activity:changed`. */
export interface ActivitySnapshot {
  running: ActivityEntry[];
  /** Newest first, capped at ACTIVITY_HISTORY_LIMIT. Runs that did nothing are omitted. */
  history: ActivityEntry[];
  /** A run has failed since the user last opened the panel — drives the sticky dot. */
  unseenFailure: boolean;
}

/** The durable facts injected on a turn (last turn or a draft preview), plus their tier. */
export interface ActiveFacts {
  facts: Array<{
    id: number;
    text: string;
    source: string;
    sensitivity?: FactSensitivity;
    reason?: FactSelectionReason;
    /** Injected as the representative of an open conflict (see Fact.disputed). */
    disputed?: boolean;
  }>;
  tier: FactTier;
  /** Parent memories (broader memories over related facts) chosen with the facts; draft preview only. */
  parents?: Array<{ text: string; sensitive: boolean }>;
}

/** Outcome of saving a composer quick note (`/note` / `//`) as a durable fact. */
export interface MemoryNoteResult {
  saved: boolean;
  factId?: number;
  /** Why the note was not saved. 'image' = an attachment was not a usable image
   *  (unsupported type, unreadable, or over the size cap); nothing was stored. */
  reason?: 'empty' | 'disabled' | 'secret' | 'image';
}

/** Outcome of a manual consolidation pass, plus the refreshed memory list. */
export interface MemoryConsolidateResult {
  merged: number;
  corrected: number;
  dropped: number;
  /** Chunks whose model call failed — those facts were never reviewed this pass. */
  failedChunks: number;
  contents: MemoryContents;
}

/** The user summary (recall/profile.ts): a prose portrait written from the facts and the user's own messages. */
export interface UserProfile {
  enabled: boolean;
  /** Empty until the first summary is written. */
  text: string;
  /** Last model rewrite (ms). */
  generatedAt: number | null;
  /** Last hand edit (ms); null when the text is the model's own. */
  editedAt: number | null;
  /** Facts the summary is written from (not sensitive, not from folders). */
  factCount: number;
  /** Facts added, reworded or retired since the last rewrite. */
  pendingChanges: number;
  /** Below this many facts no summary is written. */
  minFacts: number;
}

export interface UserProfileRewriteResult {
  profile: UserProfile;
  updated: boolean;
  reason?: 'disabled' | 'not-enough' | 'unusable-reply' | 'superseded';
}

// ---- Personas (named agent configurations the mail Inbox addresses) ----
//
// A persona is a named configuration, not an engine feature: a role prompt plus
// optional pins (model/effort, a coding-harness agent+cwd). The special
// behaviours of the built-ins are their prompts and the tools they use, never
// server code that knows a persona by name. Personas run on dedicated pool
// workers (the prompt is a spawn-time argument — see pi/runtime.ts), and the
// mail router addresses them by id.

/**
 * Pins coding_agent for this persona: which external agent it drives and where.
 * This is the whole meaning of a persona's "working directory" — pi's own cwd
 * never moves off the workspace root. A "code — stem" persona is exactly this
 * pin plus a prompt.
 */
export interface PersonaHarnessPin {
  /** acpx agent name (claude, opencode, …), as HarnessSettings.agents keys it. */
  agent: string;
  /**
   * Absolute path coding_agent runs in for this persona. May be '' for a pin
   * saved before its directory is decided; the runtime treats a blank pinned
   * cwd as no cwd.
   */
  cwd: string;
  /**
   * Paired computer the agent runs on (device id; resolveHarnessTarget also
   * accepts labels). Absent = Stem's server, the default host.
   */
  device?: string;
  /**
   * Model the pinned agent runs, as that agent names it (e.g.
   * `claude-fable-5-1[1m]`, `claude-haiku-4-5`) — chosen from the live list
   * the agent advertises on the pinned host. Absent = the agent's own default
   * on that machine. Travels explicitly because acpx hides the machine's own
   * Claude Code config from Stem-run sessions.
   */
  model?: string;
  /**
   * Claude Code decides its own permission asks (its Auto mode: a model
   * classifier approves or refuses each one). Through ACP, Auto never asks
   * Stem anything — no approval card, no read-only folder guard, no exec
   * dial, no auto-approval log (re-verified 2026-10-06: git, web reads,
   * kubectl and an rm -rf outside the project all ran unasked). Absent = the
   * default acceptEdits, where every non-edit ask reaches Stem's tiers. Set
   * only from the persona editor; claude only — other agents ignore it.
   */
  autoMode?: true;
}

/**
 * A persona's computer-control pin: the paired Mac whose screen it drives with
 * the `computer` tool (screenshot, click, type). Like the harness pin, the pin
 * IS the capability, in every kind of turn — a persona without one has no
 * such tool, and the device cannot be chosen per call.
 */
export interface PersonaComputerPin {
  /** Paired computer id (a desktop that announced computer control). */
  device: string;
}

/**
 * A persona's browser pin: the paired Mac whose browser it drives with the
 * `browser` tool, through the Stem extension. Same rule as the computer pin —
 * the pin IS the capability, in every kind of turn.
 */
export interface PersonaBrowserPin {
  /** Paired computer id (a desktop that announced browser control). */
  device: string;
  /**
   * The browser profiles on that Mac it may use (BrowserInfo.id). Absent =
   * every profile, including ones added later.
   */
  profiles?: string[];
}

/**
 * Someone in the user's life Stem should know about (Manage → People). Facts
 * belong to a person by name: a fact whose text names them (name, alias, email
 * or Stem address) is theirs — see server/recall/people-match.ts.
 */
export interface Person {
  id: string;
  name: string;
  /** Other names the user uses for them: a nickname, first name only. */
  aliases: string[];
  /** Who they are to the user: "colleague at Awantech", "sister". */
  relation: string;
  /** Their Stem address, when they have one (inter-Stem mail). Empty when none. */
  stemAddress: string;
  emails: string[];
  /** Other places to reach them, free-form: "Slack: @peter", "+421 900 …". */
  handles: string[];
  /** The user's own notes, shown to the assistant whenever this person comes up. */
  notes: string;
  /** 'suggested': proposed from memory, not used until the user accepts it. */
  status: 'active' | 'suggested';
  /** Why it was suggested (suggested people only). */
  reason?: string;
  createdAt: number;
  updatedAt: number;
}

/** A fact that names a person, as the People editor lists it. */
export interface PersonFact {
  id: number;
  text: string;
  source: string;
  sensitivity: FactSensitivity;
  pinned: boolean;
}

/** What a People "Suggest" pass did. */
export interface PeopleSuggestResult {
  /** New suggestions added. */
  added: number;
  people: Person[];
}

export interface Persona {
  /** Stable id (built-ins use fixed slugs; user personas a UUID). */
  id: string;
  /** Unique (case-insensitive) — this is what the To: field addresses. */
  name: string;
  /** Role prompt, appended to the base system prompt at worker spawn. */
  prompt: string;
  /** Model pinned to this persona (`provider/modelId`); absent → app default. */
  model?: string;
  /** Reasoning effort pinned to this persona. */
  effort?: string;
  harness?: PersonaHarnessPin;
  computer?: PersonaComputerPin;
  browser?: PersonaBrowserPin;
  /**
   * Run via the sessionless one-shot path (ChatBackend.complete) instead of a
   * worker: cheaper, but no tools and no memory between mails. For pure-text
   * roles only.
   */
  lightweight?: boolean;
  /**
   * May start agents (spawn_agent): named, conversation-scoped instances of
   * other personas that work a piece of a job and report back to it. Off by
   * default — every agent is a full turn, and the To: list is the user's.
   * Stored `canManagePersonas` / `canAddPersonas` from before migrate to this
   * flag on read.
   */
  canSpawn?: boolean;
  /**
   * May bring any persona into a conversation it drives, without asking the
   * user: mailing a persona that is not a participant adds it, and that
   * includes personas pinned to the user's computer (which otherwise only the
   * user can bring in). The built-in Secretary ships with it — "do what needs
   * doing and don't bug me". Never passed on to agents.
   */
  addsPersonas?: boolean;
  /**
   * Whether this persona keeps a private memory (expertise notes). Default on;
   * stored only when switched off (`false`) — e.g. the built-in Critic, whose
   * value is the untainted outside view, ships without one. Agents (spawned
   * instances, see MailAgent) keep no memory regardless of this flag.
   */
  memory?: boolean;
  /**
   * Whether this persona's turns get Stem Recall injected (the user's facts,
   * episodic history, indexed folder excerpts). Default on; stored only when
   * switched off (`false`). Separate from `memory` on purpose: that one is the
   * persona's own notebook, this one is what it may see of the user's. The
   * built-in Critic ships with both off — a cold reader who is handed the
   * author's facts alongside the draft stops being cold, and telling it to
   * ignore who wrote the material is weaker than never showing it. Only
   * injection is gated; what the turn writes to recall follows the mail and
   * scheduled-run rules as before.
   */
  recall?: boolean;
  /**
   * Max persona-addressed mails this persona may INITIATE per wave (per
   * conversation, reset on each user send), 1..100. Unset = unlimited.
   * Implicit replies to the turn's initiator are exempt, so a capped persona
   * can always finish its assignment; the global exchange cap applies on top.
   */
  sendBudget?: number;
  /**
   * Chat turns may run as this persona: clients (the phone's composer today)
   * offer it in their persona picker and pass its id as
   * StartTurnInput.personaId. Off by default — a persona is a mail/task
   * worker until the user opens it up, because a chat run gets the persona's
   * worker, role prompt, and coding-agent pin from any paired device.
   */
  clients?: boolean;
  /**
   * Which MCP servers this persona's turns may use, by server name (the key
   * in mcp.json, which is the server's id). Absent = all configured servers,
   * today's behaviour; `[]` = none. Only Stem's own servers (stem-recall,
   * stem-admin) are outside this list — they have their own gates. A server
   * that is not allowed is hidden from the turn rather than refused: it is
   * left out of the prompt's integration catalog, of find_tools and of
   * list_mcp_servers, and invoke_tool refuses it as the backstop. Pinned and
   * server-hosted servers are one flat list — the question is which
   * integrations, not which machine. Names that no longer match a configured
   * server stay inert (the editor flags them). Editor-only, like every other
   * capability: the mail bridge cannot set it.
   */
  mcpServers?: string[];
  /** Seeded by Stem. Editable like any persona, but cannot be deleted. */
  builtin?: boolean;
}

/**
 * One entry in a persona's private memory: a durable lesson from its past work
 * (a procedure, a gotcha, a stable domain fact) — deliberately NOT facts about
 * the user, which live in the one global recall. Personas keep notes; agents
 * (spawned instances) never do, and a persona's store dies with the persona.
 */
export interface PersonaNote {
  /** Short id, unique within this persona's store — what read_notes fetches by. */
  id: string;
  /** One line; the face the note shows in the injected index and the editor. */
  title: string;
  body: string;
  /** Epoch ms of the last write. */
  at: number;
  /**
   * Who wrote it: the end-of-turn reflection pass, the remember_note tool, the
   * user, or — code personas only — the user's mail reply to a question the
   * coding agent asked (`answer`: title is the question, body the answer).
   */
  source: 'reflection' | 'tool' | 'user' | 'answer';
}

/** What one consolidation pass did to a persona's memory (see server/mail/consolidate.ts). */
export interface PersonaNotesConsolidation {
  ok: boolean;
  reason?: string;
  before: number;
  after: number;
  dropped: number;
  rewritten: number;
}

// ---- Mail (the email-like Inbox: conversations between the user and personas) ----
//
// Mail is the one primitive: the user's compose, a persona's reply, and (in a
// later phase) persona-to-persona exchanges are all MailItems in one
// conversation. The Inbox lists conversations and shows the items addressed to
// the user; the persona work behind a reply lives in hidden pi threads (one per
// conversation+persona, recorded in `sessions`) and is collapsible, not gone.

/**
 * 'user', a persona id, an agent id (`role~name`), or — inter-Stem mail — an
 * email address of another Stem's owner (contains '@').
 */
export type MailAddress = string;

/** An address on another Stem (an email address), never a persona or agent. */
export const isExternalAddress = (a: string): boolean => a.includes('@');

/**
 * Inter-Stem state of one mail item (docs/inter-stem-mail-design.md).
 * Inbound: `held` until the user releases it — no agent, recall, capture or
 * draft touches a held item. Outbound: the send's progress.
 */
export interface MailExternal {
  /** The relay envelope id (dedupe for inbound, status lookups for outbound). */
  envelopeId?: string;
  held?: boolean;
  /** Inbound: the sender's key differs from the one pinned for them. */
  keyChanged?: boolean;
  /**
   * Outbound progress. Toward strangers 'sent' is all the relay ever says.
   * 'waiting': they aren't on Stem (or only take mail from people they wrote
   * to); the mail stays here and Stem looks for them now and then. 'joined':
   * they can be reached now — the user sends it with one click.
   * 'unreachable': the wait ran out.
   */
  status?: 'queued' | 'sent' | 'delivered' | 'expired' | 'failed' | 'unreachable' | 'key-changed' | 'waiting' | 'joined';
  error?: string;
  /** Inbound mail in a format this Stem doesn't understand. */
  unsupported?: boolean;
}

/**
 * Where a conversation with another person stands, written by the memory
 * model from the mail the user's agents may read (released, and the user's
 * own). Shown above the thread and on its Inbox row.
 */
export interface MailCollab {
  /** What the two are working out, in a line. */
  goal: string;
  /** Settled between them. */
  agreed: string[];
  /** Still to decide or do. */
  open: string[];
  /** The next step, if one is clear. */
  next?: string;
  /** The item it was written from (the newest readable one). */
  basedOn: string;
  updatedAt: number;
}

/** The other side of an inter-Stem conversation. */
export interface MailExternalThread {
  /** Their email address. */
  address: string;
  /** Shared conversation token both Stems file the thread under (32 hex). */
  thread: string;
  /** Which of OUR addresses this conversation runs under. */
  self: string;
}

export interface InterStemContact {
  address: string;
  /** request = they knocked and we haven't answered; accepted = a contact. */
  state: 'request' | 'accepted' | 'blocked';
  keyFp: string;
  /** Upgraded from "verified by email" by an in-person fingerprint check. */
  verifiedByUser?: boolean;
  /** Their key changed since it was pinned and the user hasn't acknowledged it. */
  keyChanged?: boolean;
  firstSeen: number;
  /** The name the user gave them (shown beside the address, never instead of it). */
  name?: string;
  /**
   * Their new mail is released to the persona below, which drafts a reply at
   * once. Only for contacts verified by the user; sending still waits for them.
   */
  autoDraft?: boolean;
  /** The persona that last drafted a reply to them: the default next time. */
  draftPersona?: string;
}

/** Whether an address can be mailed, checked before sending (interstem:lookup). */
export type InterStemReach =
  | { state: 'reachable' | 'unreachable' | 'self' | 'blocked' }
  | { state: 'refused'; reason: string };

export interface InterStemAddress {
  address: string;
  state: 'pending' | 'verified';
  relay: string;
}

export interface InterStemStatus {
  addresses: InterStemAddress[];
  unlisted: boolean;
  /** Our key fingerprint, for in-person verification. */
  fingerprint: string;
  /** Live connection to each verified address's relay. */
  connected: boolean;
  contacts: InterStemContact[];
  /**
   * Set when an organization policy file limits inter-Stem mail: "off", or
   * only these domains through the organization's own relay. Absent = no limit.
   */
  policy?: { mode: 'off' } | { mode: 'restricted'; domains: string[] };
}

/** Recorded work, separate from mail delivery/read state. Never contains reasoning. */
export interface MailWorkActivity {
  id: string;
  kind: 'tool' | 'progress';
  label: string;
  at: number;
  endedAt?: number;
  status: 'running' | 'ok' | 'error';
  input?: string;
  output?: string;
  parentId?: string;
}

export interface MailWorkRun {
  id: string;
  personaId: string;
  threadId?: string;
  turnId?: string;
  startedAt: number;
  endedAt?: number;
  status: 'running' | 'ok' | 'failed' | 'aborted';
  error?: string;
  activities: MailWorkActivity[];
}

export interface MailWorkGroup {
  id: string;
  conversationId: string;
  sourceItemId?: string;
  notificationItemId?: string;
  /** Multiple notify_user calls in the same scheduled run share its recorded work. */
  notificationItemIds?: string[];
  runs: MailWorkRun[];
  historical?: boolean;
  gaps?: string[];
}

export interface MailWorkResult { groups: MailWorkGroup[] }

/** One immutable mail in a conversation. */
export interface MailItem {
  id: string;
  conversationId: string;
  from: MailAddress;
  to: MailAddress[];
  body: string;
  /** ms. */
  at: number;
  /** Present when a scheduled task's run produced this mail. */
  taskId?: string;
  /**
   * Scheduled-task mail only: the fresh thread this firing ran in. Its presence
   * is what keeps that thread: a run that sent mail is inspectable from here
   * (Work history), a run that sent none is deleted with its thread. The thread
   * goes when the task or this conversation is deleted. The chat list hides it.
   */
  runThreadId?: string;
  /**
   * Scheduled-task mail only: this firing's own headline (the run's notify_user
   * title). The conversation's subject follows the latest one; each item keeps
   * its own, so an older firing still reads under the headline it had.
   */
  subject?: string;
  /**
   * Scheduled-task mail only: the run's final reply — the report or the drafts
   * the short notify line announced — attached once the run settled ok. Absent
   * while the run is still going, or when it ended without a reply.
   */
  result?: string;
  /**
   * The user had already sent a newer mail into this conversation when this
   * reply landed — it answers an EARLIER message. The renderer badges it so a
   * late reply is never mistaken for the answer to the latest one.
   */
  stale?: boolean;
  /**
   * Persona→user only: written after this persona's run had already been
   * reported failed — pi woke the agent again on its own (an extension
   * continuation) and it finished the work with no delivery waiting. The
   * renderer badges it so it reads as the answer that came after the
   * "run failed" notice, not a fresh turn.
   */
  late?: boolean;
  /**
   * Persona↔persona only: this mail reached a persona that had already given
   * its answer for the wave (the driver had answered the user, or a lead had
   * reported back), so it was filed here instead of starting another turn.
   * The renderer shows it beside that answer, never as consulting under way.
   */
  filed?: boolean;
  /**
   * User mail only: it asked how the work was going while the personas were
   * still at it, and was answered on the spot from the thread and the live
   * work log (a `statusReply` item) instead of being delivered to them.
   */
  statusQuery?: boolean;
  /**
   * The on-the-spot answer to a progress question asked mid-work, written from
   * the thread and the live work log — not by the persona it is from, whose
   * turn was left running undisturbed.
   */
  statusReply?: boolean;
  /**
   * What the sender attached, for DISPLAY: image thumbnails as data URLs,
   * everything else a named chip. The attachment bytes themselves ride only
   * the delivery turn — they are never persisted here.
   */
  attachments?: MessageAttachment[];
  /**
   * Pictures a persona or scheduled run made for this reply (refs; the bytes
   * stay in the thread named on each ref, fetched with `chats:image`).
   */
  images?: GeneratedImageRef[];
  /**
   * Code personas only: what the coding agent itself replied during the turn
   * that produced this item, verbatim, one entry per coding_agent exchange —
   * next to the persona's own (relayed) answer in `body`, so the user can
   * check the relay against the source. Shown collapsed; never fed back to
   * any model. Absent when the turn made no coding_agent call.
   */
  agentReplies?: string[];
  /**
   * The system version in force when this item was appended — for a persona's
   * reply, the code that produced it. Absent on items predating the stamp.
   */
  sys?: SystemVersion;
  /**
   * A parked run's request for the user's Allow/Deny (the safety check would
   * not run a command, and nobody was watching). The item is the park itself:
   * persisted with the mail, answered by `mail:resolveApproval`.
   */
  approval?: MailApproval;
  /** Inter-Stem mail only — see MailExternal. */
  external?: MailExternal;
}

export type MailApprovalStatus = 'pending' | 'allowed' | 'denied' | 'superseded' | 'cancelled';

export interface MailApproval {
  id: string;
  /** 'send' = a persona's draft to another Stem, waiting for the user to send it. */
  kind: 'exec' | 'harness' | 'send';
  /** exec/harness: the command. send: the draft body (the user may edit it before sending). */
  command: string;
  /** send only: the external address the draft goes to. */
  to?: string;
  cwd?: string;
  /** The paired computer it would run on (absent = the Stem server). */
  deviceLabel?: string;
  /** Why the safety check would not run it, in its words. */
  reason?: string;
  status: MailApprovalStatus;
  /** Server-side: where the answer resumes the run. Clients ignore it. */
  resume: {
    personaId: string;
    threadId: string;
    from: string;
    epoch: number;
    sourceItemId: string;
    deviceId?: string;
    /** A scheduled run's park: the task and the run thread it resumes. */
    taskId?: string;
  };
}

/**
 * An agent: a named instance of a persona (its role) inside one mail
 * conversation, started by spawn_agent to work one piece of a job. It runs
 * with the role's prompt, model and capabilities, keeps no memory, reports to
 * whoever started it, and ends with the conversation — it never enters the
 * persona registry. Its id is `<roleId>~<name>`, so any client can label it
 * from the persona list alone.
 */
export interface MailAgent {
  id: string;
  /** The persona id it is an instance of. */
  role: string;
  /** Short slug, unique within the conversation (reviewer-a). */
  name: string;
  /** Persona or agent id that started it — the one it reports to. */
  spawnedBy: string;
  /** Judges blind: no recall, and its mails never name the sender. */
  blind?: true;
  /** The model it runs on, chosen at start — only for a role without a model of its own. */
  model?: string;
}

export interface MailConversation {
  id: string;
  subject: string;
  /**
   * The To: list — the conversation's closed participant set (persona ids).
   * The first entry is the driver: it receives the user's mails and owns
   * returning to them.
   */
  participants: string[];
  /** personaId -> hidden pi threadId, created on that persona's first delivery. */
  sessions: Record<string, string>;
  /**
   * Agents started in this conversation (spawn_agent). Not participants: the
   * user never addresses them, and they never answer the user. Each has its
   * own hidden thread in `sessions` under its id.
   */
  agents?: MailAgent[];
  /**
   * Composed private: every delivery in it runs as a private turn (nothing
   * captured into Recall, no recall injected or searchable, no persona
   * reflection), whoever the participants are. Set at compose, never changed.
   */
  private?: true;
  /**
   * Owned by a server feature instead of a persona: replies go to that
   * feature, never to a model turn with tools. 'memory-check' is the Memory
   * tab's deep check (server/recall/deep-check.ts).
   */
  owner?: 'memory-check';
  /**
   * Inter-Stem: the conversation is with another Stem's owner. Every turn in
   * it is external context (side-effect tools gated in code); personas in
   * `participants` only ever draft — the user sends.
   */
  external?: MailExternalThread;
  /**
   * An internal conversation that carries mail from another person (the
   * user forwarded it in): every turn in it is external context, the same as
   * in the conversation with them — side-effect tools gated, nothing captured
   * as the user's — and what was learned from them is recalled here.
   */
  outside?: { address: string };
  /** Mail with another person: where the collaboration stands (interstem/collab.ts). */
  collab?: MailCollab;
  /**
   * 'working' while a delivery is in flight; 'awaiting-user' when the wave is
   * held on the user rather than answered (a paired computer offline, the
   * exchange cap spent) — a persona's answer, explicit or implicit, settles
   * idle; 'failed' when a delivery
   * could not produce a reply (persona gone, turn never started or crashed) —
   * the notice mail says why, the status says it is not an answer; 'aborted'
   * after the user stopped the conversation mid-wave (it surfaces in the Inbox
   * so the stop is visible, and clears on the next delivery); 'idle' otherwise.
   */
  status: 'idle' | 'working' | 'awaiting-user' | 'failed' | 'aborted';
  /** Inter-persona mails spent, against the global cap (later phase). */
  exchangeCount: number;
  /**
   * Per-persona mails initiated this wave (persona id -> count), against that
   * persona's optional sendBudget. Reset with exchangeCount on each user send.
   */
  sendCounts: Record<string, number>;
  /** ms of the latest item, whoever it addressed (sort key). */
  updatedAt: number;
  /**
   * ms of the latest item addressed to the USER — the unread/placement input,
   * so persona-internal traffic can never resurrect an archived conversation.
   */
  userUpdatedAt: number;
  /**
   * ms of the USER's latest send. A conversation whose last user-relevant
   * event is the user's own send (userSentAt >= userUpdatedAt) has been dealt
   * with — the turn is on the personas — so it waits under Sent, not Inbox.
   */
  userSentAt: number;
  /**
   * ms of the user's latest answer to an approval item (Allow/Deny, or a send
   * draft). Like a send, it deals with the mail that asked: the conversation
   * leaves the Inbox for Working. Kept apart from userSentAt, which is also
   * the stale-reply epoch — an answer resumes the same wave, it starts none.
   * Absent from servers predating it.
   */
  userAnsweredAt?: number;
  createdAt: number;
}

/** The whole mail payload: conversations + items + per-conversation triage state. */
/** mail:changed's payload: which conversations changed. Older servers send none. */
export interface MailChange {
  conversationIds?: string[];
}

export interface MailListResult {
  conversations: MailConversation[];
  items: MailItem[];
  /**
   * Read/archive/snooze per CONVERSATION id — same semantics as the chat
   * Inbox's state (src/shared/inbox.ts), fed `userUpdatedAt` as the activity
   * timestamp.
   */
  inbox: InboxState;
  /** The version of the system serving this list — what items' `sys` compare against. */
  sys?: SystemVersion;
  /**
   * Present on a partial answer: the conversations it speaks for. Their
   * conversation and items replace the client's; a named id with no
   * conversation here was deleted. Absent = the full list. See shared/mail-delta.ts.
   */
  delta?: { conversationIds: string[] };
}

/** What the compose surface sends. */
export interface MailComposeInput {
  /** Persona ids for the To: field; empty = the built-in Normal persona. */
  to: string[];
  /**
   * Optional: a blank (or markup-only) subject is derived from the body's
   * first meaningful line instead (see shared/mail-subject).
   */
  subject?: string;
  body: string;
  /** Files riding the first delivery turn, same shape as a chat turn's. */
  attachments?: TurnAttachment[];
  /** Start the conversation private — see MailConversation.private. */
  private?: boolean;
  /**
   * A forward: the mail item it carries. When that mail came from (or went
   * to) another person, the new conversation inherits their mark — see
   * MailConversation.outside.
   */
  forwardOf?: string;
}

// ---- Chats (backend-backed) + Folders (Stem-owned organization) ----
//
// A "chat" is a backend thread (the backend persists threads on disk in its home).
// Folders are a pure-organization layer Stem owns: the backend has no folder
// concept, so the folder tree and the chat->folder assignment live in a Stem JSON store.

/** A user-managed folder. `parentId: null` = top level; nesting via `parentId`. */
export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  /** Sort order among siblings. */
  order: number;
  /** What belongs here, in the user's words. The idle-chat filer reads it beside the name. */
  description?: string;
  /**
   * Idle chats may be filed into this folder (see server/chats/autofile.ts).
   * Absent = off: a folder only receives chats once the user opts it in.
   */
  autoFile?: boolean;
  /**
   * Epoch ms. While set, only chats started at or after it are filed here — the
   * folder takes new chats only. Cleared when the user asks for older chats too.
   */
  autoFileSince?: number;
}

/** What the folder settings dialog edits. */
export interface FolderSettings {
  name: string;
  description: string;
  autoFile: boolean;
}

/**
 * Per-thread run state shown as a status dot on each chat row.
 * - `idle`    nothing in flight (no dot)
 * - `running` a turn is generating (pulsing dot)
 * - `done`    finished while you were viewing another chat — unread (solid dot, cleared on open)
 * - `error`   the last turn failed (red dot)
 */
export type ThreadStatus = 'idle' | 'running' | 'done' | 'error';

/** A chat row in the sidebar — a backend thread merged with its folder assignment. */
// ---- Chat pinboard ----

/**
 * What the user kept from one chat: a whole message, a passage of one, or a note
 * of their own. Shown on the chat's pinboard and sent to the model on every turn
 * of that chat (see docs/chat-pinboard-plan.md).
 */
export type ChatPinKind = 'message' | 'passage' | 'note';

export interface ChatPin {
  id: string;
  threadId: string;
  kind: ChatPinKind;
  /**
   * Which turn the pinned text came from: the message's `runtimeTurnId` when it
   * has one (the same live, after a reload and in a fork), else its `turnId`.
   * Null for notes. A pin whose turn is no longer in the chat (retry, edit,
   * delete-from-here) keeps its text and just loses the jump.
   */
  anchor: string | null;
  /** The pinned message's role; null for notes. */
  role: 'user' | 'assistant' | null;
  /** A snapshot of the pinned text (message / passage) or the note's body. */
  text: string;
  /** A 2–4 word label for the collapsed board. Null until one is written. */
  label: string | null;
  /** Who wrote the label: a background model call, or the user (never overwritten). */
  labelSource: 'auto' | 'user' | null;
  /** Unix milliseconds. */
  createdAt: number;
  updatedAt: number;
}

export interface ChatPinInput {
  kind: ChatPinKind;
  text: string;
  anchor?: string | null;
  role?: 'user' | 'assistant' | null;
}

/** Fields a pin can change after it is made. `text` only for notes; `label: null` clears it. */
export interface ChatPinPatch {
  text?: string;
  label?: string | null;
}

/** A chat's output format: rich MDX components, or plain Markdown. */
export type ChatFormat = 'md' | 'mdx';

export interface ChatSummary {
  threadId: string;
  /** Computed main-side as `name ?? preview ?? 'New chat'`. */
  title: string;
  /**
   * A short subject written by a model from the thread's conversation, when
   * Settings → App → Subjects has subjects on. The Inbox shows this in place of `title`.
   * At the `everywhere` setting the thread was also renamed to it, so the two
   * agree; at `inbox` they deliberately differ. Absent = never written.
   */
  subject?: string;
  /**
   * First ~200 characters of the latest message in the thread, whoever wrote it —
   * the two-line preview under an Inbox row. Read off the session file's tail
   * during the same mtime-cached scan that produces the title, so it costs
   * nothing extra; absent for optimistic rows that have no file yet.
   */
  preview?: string;
  folderId: string | null;
  /** The chat was started private (see StartTurnInput.private): Stem learns nothing from it. */
  private?: true;
  /** Set when the chat runs as plain Markdown; absent means MDX (see StartTurnInput.format). */
  format?: 'md';
  /** Unix seconds. */
  createdAt: number;
  updatedAt: number;
}

/** One chat matched by the sidebar search, with a snippet of why it matched. */
export interface ChatSearchHit {
  threadId: string;
  title: string;
  /** FTS5 snippet of the best-matching message; «…» wrap the matched terms. */
  snippet: string;
  /** bm25 score of the best-matching doc (lower = better). */
  score: number;
  /** Unix seconds of the matched message (0 for a title-only match). */
  ts: number;
}

/** Full chat contents for replay when a chat is opened. */
export interface ChatHistory {
  /** False when the transcript could only be read partially. */
  complete?: boolean;
  threadId: string;
  title: string;
  messages: ChatMessage[];
  /**
   * This came out of the client's own read-only cache because the server could
   * not be reached — see src/desktop/offline-cache.ts. Never set by the server,
   * and never set while it is answering.
   */
  offline?: boolean;
}

/**
 * One turn the server still has in flight, as reported to a client the moment
 * its event stream opens.
 *
 * `turnId` is what makes this useful rather than decorative: it is the id Stop
 * interrupts, and a thread marked as running without one would show a button
 * that cannot do anything. Null only for a turn whose first event predates the
 * server learning to record it, which is a restart away from impossible.
 */
export interface LiveTurn {
  threadId: string;
  turnId: string | null;
}

/** The complete sidebar payload: chats + the folder tree, fetched together. */
export interface ChatListResult {
  chats: ChatSummary[];
  folders: Folder[];
  /**
   * Per-thread read/archive/snooze state for the Inbox mode. Carried alongside the
   * chats rather than stamped onto each ChatSummary because a summary is also
   * produced by the backend runtime and by the renderer's optimistic rows, neither
   * of which knows anything about the Inbox. See src/shared/inbox.ts.
   */
  inbox: InboxState;
  /** Served from the client's offline cache; see {@link ChatHistory.offline}. */
  offline?: boolean;
}

// ---- App settings (Stem-owned, persisted by the main process) ----
//
// Renderer per-turn picks (model/effort/format) still live in localStorage; this
// store holds settings the main process itself needs — notably the global
// Quick Chat shortcut, which can only be registered from main.

/** Configuration for the global Quick Chat overlay. */
export interface QuickChatSettings {
  /** Electron global accelerator (e.g. 'Alt+Space'); null = shortcut disabled. */
  shortcut: string | null;
  /**
   * "Ask about this window" (Mac only): summons Quick Chat with the window the
   * user is in attached. Electron accelerator; null = off.
   */
  windowShortcut: string | null;
  /** Model the overlay opens with; null = follow the app's default model. */
  defaultModel: string | null;
  /** Reasoning effort the overlay opens with (low/medium/high/xhigh). */
  defaultEffort: string;
  /** Service tier the overlay opens with: 'priority' = Fast; null = Standard. */
  defaultServiceTier: string | null;
  /** Float the overlay across every Space and on whichever display is active. */
  showOnAllDisplays: boolean;
  /**
   * Inactivity window (ms) after which re-summoning the overlay starts a *fresh*
   * thread instead of continuing the current one. 0 = never auto-reset (always
   * continue the existing session).
   */
  newThreadTimeoutMs: number;
  /**
   * Show the bottom-left progress pill for main-window threads whenever the main
   * window loses focus (you switch Spaces or apps), so an active thread's progress
   * stays visible. Hidden again when the main window regains focus.
   */
  followAcrossSpaces: boolean;
  /**
   * "Ask about this window" panels keep to their window (macOS): stacked just
   * above it instead of over everything, and hidden while it is minimised,
   * hidden or on another Space. Off: the panel floats on top and only follows
   * the window's position.
   */
  stayWithWindow: boolean;
  /** Play a macOS chime when a turn finishes while the progress pill is visible. */
  finishSound: boolean;
}

/**
 * Whether the configured summon key is actually live, reported by main because the
 * renderer cannot see an OS-level grab. `registered` false means the OS refused the
 * accelerator (another app holds it). `wayland` true means the grab is meaningless
 * even when it succeeds — the compositor never routes the key to Stem — and
 * `summonCommand` is what to bind as a system shortcut there instead.
 */
/** A right-hand panel tab, as the View menu names the place to jump to. */
export type ManageTabId = 'chats' | 'memory' | 'mcp' | 'personas' | 'folders' | 'tasks' | 'settings';

/**
 * Something picked from the application menu, delivered to the main window. A
 * `shortcut` runs the very handler the key would have (see renderer/shortcuts.tsx),
 * so the menu and the keyboard can never disagree about what an action does.
 */
export type MenuCommand =
  | { kind: 'shortcut'; id: ShortcutId }
  | { kind: 'manage-tab'; tab: ManageTabId; intent?: ManageIntent }
  | { kind: 'open-chat'; threadId: string };

/** Where a jump to a panel tab lands inside it (renderer/manage/intents.ts). */
export type ManageIntent =
  /** MCP: a new server filled in from the official-server catalog (mcp-app-catalog.ts). */
  | { kind: 'mcp-connect'; entryId: string }
  /** Settings → Features → Browser control. */
  | { kind: 'browser-control' }
  /** Settings, opened on purpose: put the focus in its search field. */
  | { kind: 'settings-search' };

export interface QuickChatShortcutStatus {
  accelerator: string | null;
  registered: boolean;
  /** The same two for the "Ask about this window" shortcut. */
  windowAccelerator: string | null;
  windowRegistered: boolean;
  wayland: boolean;
  summonCommand: string;
  /** The command for "Ask about this window" (`--ask-window`), bound the same way. */
  windowSummonCommand: string;
}

/**
 * The Quick Chat settings that describe a MACHINE rather than Stem.
 *
 * A hotkey is a grab on somebody's keyboard and the two visibility flags are
 * about where a window sits among that machine's Spaces and displays — none of
 * them mean anything on a server, and a second paired Mac must be free to
 * disagree about all three. So they are stored on the client and merged into
 * {@link AppSettings} on the way to the renderer (src/desktop/settings.ts).
 */
export type ClientQuickChatSettings = Pick<
  QuickChatSettings,
  'shortcut' | 'windowShortcut' | 'showOnAllDisplays' | 'followAcrossSpaces' | 'stayWithWindow'
>;

/**
 * Web search, toggled independently per context and available on EVERY provider.
 *
 * Search used to be an openai-codex-only trick (Stem injected the provider's own
 * server-side tool into the outgoing request), so the toggle hid itself for every
 * other model. It is now served by the vendored pi-web-access extension, which
 * registers ordinary pi tools and therefore works identically on Claude,
 * OpenRouter, Ollama and LM Studio — so the toggle is always shown, and the
 * backend enables the tools per turn based on the originating context.
 */
export interface WebSearchSettings {
  /** Main window turns. */
  main: boolean;
  /** Quick Chat overlay turns. */
  quickChat: boolean;
  /**
   * Search backend, INDEPENDENT of the model being chatted with — an Ollama chat
   * can search through Exa, a ChatGPT chat through SearXNG. `auto` walks
   * pi-web-access's fallback chain, which ends at keyless Exa MCP so search works
   * with no configuration at all; `all` fans out across every configured backend.
   * Otherwise one of the ids in SEARCH_BACKENDS (server/pi/web-search.ts).
   */
  provider: string;
  /**
   * Credentials and endpoints, keyed by the exact field name pi-web-access reads
   * (`exaApiKey`, `searxngBaseUrl`, `openaiResponsesUrl`, …). Held as one map so
   * every backend's key can be stored at once and switching backends never means
   * re-entering one. Blank entries are simply not written to its config.
   */
  credentials: Record<string, string>;
}

/** Model used for Stem Recall's hidden memory turns (distillation + tidy-up). */
/**
 * What reads your conversations and decides what is worth remembering.
 *
 * Memory sits outside the Quick tasks deal on purpose (as does skills). The
 * quick-tasks roles are the ones you can safely make cheap; this one works
 * against a whole transcript plus everything already remembered, and a model too
 * small to hold that doesn't fail — it replies with truncated nonsense and
 * memory quietly stops learning. So an unset memory model follows the model you
 * chat with, not the quick-tasks one: the shared cheap-model setting cannot
 * silently take this role with it.
 */
export interface MemoryModelSettings {
  /** `provider/model` id; null = the model you chat with. */
  model: string | null;
  /** Reasoning effort; null = leave the model on its own default. */
  effort: string | null;
}

/**
 * How Stem saves skills of its own accord:
 * - `off`  — never. It may still SUGGEST one in its reply, and if you say yes it
 *            saves it; the mode limits Stem's initiative, not your instructions.
 * - `ask`  — it proposes, you approve in a card. The default.
 * - `auto` — it saves silently and tells you in the Manage panel.
 *
 * None of the three affects a skill the user asks for outright ("save that as a
 * skill"), which always writes once it passes the contract. That request is the
 * highest-precision authoring signal there is, and refusing it in `off` would
 * contradict the mode's own label.
 */
export type SkillsMode = 'off' | 'ask' | 'auto';

/**
 * How much of a thread's name Stem writes for you:
 * - `off`        — never call a model; a thread is named after the first line you typed.
 * - `inbox`      — write a subject and show it in the Inbox, but leave thread names alone.
 * - `everywhere` — the written subject IS the thread's name, so the Inbox, the
 *                  Chats tree, search and the window title all agree. The default.
 *
 * In both writing modes the subject is written once the thread's first reply has
 * landed and then re-checked on a widening schedule (turns 3, 8, 20, 50…), so a
 * thread that drifts onto another subject stops carrying the name of the one it
 * opened with. A re-check keeps the standing name unless the thread has clearly
 * moved on.
 *
 * A name you typed yourself is never overwritten in any mode.
 */
export type ChatSubjectMode = 'off' | 'inbox' | 'everywhere';

/** The Chats panel: how threads get named, and how much of each one the Inbox shows. */
export interface ChatsSettings {
  subjects: ChatSubjectMode;
  /** `provider/model` id for the subject writer; null = the backend default. */
  subjectModel: string | null;
  /** Reasoning effort for the subject writer; null = {@link DefaultsSettings.backgroundEffort}. */
  subjectEffort: string | null;
  /** Lines of the latest message under each Inbox row: 0 (none), 1 or 2. */
  previewLines: 0 | 1 | 2;
}

/**
 * How much a scheduled run is allowed to interrupt you when it calls `notify_user`:
 * - `alert` — raise and focus the main window, nudge at the OS level, and show the
 *             alert modal. The default: what watch-style tasks were built for.
 * - `nudge` — no window raise, no modal; just the OS-level nudge (dock bounce /
 *             taskbar flash) over the unread mail the run leaves in the Inbox.
 * - `inbox` — nothing interrupts. The run's mail simply sits unread in the
 *             Inbox, the way any other new mail would.
 *
 * The run counts as having found something in all three, and the mail carries it
 * whatever the user chose here. Only the interruption differs. No chat moves or
 * goes bold for a run in any mode: runs happen in threads of their own that the
 * Chats list never shows.
 */
export type TaskNotifyMode = 'alert' | 'nudge' | 'inbox';

/** Scheduled tasks: how a run that has something to say reaches you. */
export interface TasksSettings {
  notify: TaskNotifyMode;
}

/** Mail: the persona-conversation guard rails. */
export interface MailSettings {
  /**
   * Inter-persona mails allowed per user-send: each mail the user sends into a
   * conversation buys the personas a fresh window of this many exchanges among
   * themselves before the next hop is forced back to the user. The runaway
   * being guarded against is one wave that will not stop.
   */
  exchangeCap: number;
}

/** Skills: the automatic-authoring policy plus the model that does the writing. */
export interface SkillsSettings {
  /**
   * `provider/model` id for all skills work — authoring (the end-of-turn pass,
   * `/learn`) and curation. null = the model you chat with, like memory:
   * writing skills is judgment work, so it deliberately does NOT follow the
   * shared quick-tasks model.
   */
  model: string | null;
  /** Reasoning effort for skills work; null = the model's own default. */
  effort: string | null;
  mode: SkillsMode;
}

/**
 * How run_command approvals work:
 * - `manual`   — no LLM judge; anything not allowlisted pauses for the user.
 * - `assisted` — the tiered default: allowlist → LLM safety judge → approval card.
 * - `yolo`     — everything runs immediately (the protected-roots guard still applies).
 */
export type ExecApprovalMode = 'manual' | 'assisted' | 'yolo';

/**
 * The shell `run_command` actually spawns. Independent of `process.platform` so
 * Windows can be cmd.exe or Git Bash. The parser, allowlist, and judge prompt
 * must use this same value — a mismatch is a safety bug.
 */
export type HostShell = 'zsh' | 'cmd' | 'git-bash';

/** Windows-only setting: which host shell run_command uses. Ignored on macOS/Linux. */
export type WindowsShell = 'cmd' | 'git-bash';

/**
 * The shell facts of the machine run_command runs on — the server, which is not
 * necessarily this computer. `gitBashPath` is a filesystem-first lookup that
 * never spawns PowerShell; null off Windows or when Git for Windows is absent.
 */
export interface ExecHostShellInfo {
  platform: 'darwin' | 'linux' | 'win32';
  gitBashPath: string | null;
}

/**
 * Command execution (the `run_command` tool): a tiered auto-approve policy.
 * A static safe allowlist and the user's learned prefixes run immediately; other
 * commands are classified by an LLM judge, and only judge-flagged ones fall back
 * to a manual approval card. The judge is a heuristic, not a security boundary.
 */
export interface ExecSettings {
  /** Master switch for the run_command tool. */
  enabled: boolean;
  /** Approval policy: manual / LLM-assisted (default) / yolo. */
  approvalMode: ExecApprovalMode;
  /** `provider/model` id for the safety judge; null = {@link DefaultsSettings.backgroundModel}. */
  judgeModel: string | null;
  /** Reasoning effort for the safety judge; null = {@link DefaultsSettings.backgroundEffort}. */
  judgeEffort: string | null;
  /**
   * The user's own rules for the safety check, read by both judge stages as
   * the user's words: what to always allow, what never to allow (wins over
   * everything), and facts about their setup ("the VPS container is
   * disposable"). Free text, '' = none.
   */
  judgeAllow: string;
  judgeDeny: string;
  judgeEnvironment: string;
  /** User-approved command prefixes (e.g. "git push", "npm") that auto-run as tier 1. */
  allowlist: string[];
  /** Manual local/server regex rules, implicitly anchored to one raw command segment. */
  allowRegex: string[];
  /**
   * Learned prefixes per TARGET device, for commands that run on a paired
   * computer (`run_command`'s `device`). Kept apart from `allowlist` on purpose:
   * trust in a prefix is granted per machine, and a remote target gets no static
   * built-ins either — its tier 1 is exactly its own entries here, which start
   * empty. Keyed by device id; entries for unpaired devices are inert (the
   * device can no longer be targeted) and are cleaned up when edited.
   */
  deviceAllowlists: Record<string, string[]>;
  /**
   * Days a chat's scratch folder survives without being touched before the sweep
   * removes it; null = never. Idle counts from the NEWER of the folder's newest
   * file and the chat's last message. See server/exec/scratch.ts.
   */
  scratchTtlDays: number | null;
  /**
   * Windows host shell. Default `git-bash` when bash.exe is on disk; otherwise
   * Stem falls back to cmd.exe at spawn time. `cmd` is an explicit choice.
   */
  windowsShell: WindowsShell;
  /** Absolute path to Git for Windows `bash.exe`. Ignored unless windowsShell is git-bash. */
  gitBashPath: string | null;
}

/**
 * Coding agents (the coding_agent tool): Stem driving an external harness —
 * Claude Code, OpenCode, anything acpx's ACP registry can spawn — as a blocking
 * tool call. There is no global switch: the capability is a persona's harness
 * pin (PersonaHarnessPin), granted in the persona editor, and a turn that runs
 * as no pinned persona has no coding agent at all. What lives here is only the
 * registry plumbing.
 */
export interface HarnessSettings {
  /**
   * Per-agent overrides. `command` replaces acpx's built-in registry entry
   * (claude, opencode, …). Which MODEL an agent runs is not a setting here:
   * it belongs to the persona that drives the agent (PersonaHarnessPin.model),
   * so two personas can run the same agent on different models.
   */
  agents: Record<string, { command?: string }>;
}

/** Whether a voice call may start or go on; `reason` is shown to the user. */
export type VoiceAllowance = { ok: true } | { ok: false; reason: string };

/** One usage window of a ChatGPT plan (the 5-hour one, the weekly one). */
export interface PlanUsageWindow {
  /** Window length in seconds, when ChatGPT says (18000 = 5 h, 604800 = a week). */
  windowSeconds: number | null;
  /** 0–100, how much of the window is spent. */
  usedPercent: number;
  /** When the window resets, epoch ms; null when not given. */
  resetsAt: number | null;
}

/** How much of the ChatGPT plan's usage windows is left (Settings → Models). */
export type PlanUsage =
  | { ok: true; plan: string | null; limitReached: boolean; windows: PlanUsageWindow[] }
  | { ok: false; reason: string };

/**
 * Coding agents and computer control in chats that run as NO persona
 * (2026-09-27). Personas keep their pins as the whole story — a persona chat
 * without a pin gets neither tool whatever this says — so this only reaches
 * plain chats (Quick Chat included), never mail or scheduled runs.
 *
 * `target: null` is "let the model choose": the tool takes agent/device
 * arguments and the turn is told which computers qualify. A fixed target is
 * filled in by the server and the tool keeps its argument-free shape, which is
 * what a small local model copes with.
 */
export interface ChatFeatureSettings {
  coding: {
    allow: boolean;
    /** `device` absent = the computer Stem's server runs on. */
    target: { agent: string; device?: string } | null;
  };
  computer: {
    allow: boolean;
    /** A paired Mac's device id. */
    target: { device: string } | null;
  };
  /**
   * Browser control (the Stem extension on a paired Mac), same shape and same
   * reach as `computer`. Absent (an older server) = off.
   */
  browser?: {
    allow: boolean;
    /**
     * A paired Mac's device id, and the browser profiles there chats may use
     * (BrowserInfo.id; absent = every profile). The model choosing the Mac
     * gets every profile on it.
     */
    target: { device: string; profiles?: string[] } | null;
  };
  /**
   * Image generation (`generate_image`, the user's ChatGPT subscription).
   * Unlike the two above this covers EVERY chat, persona, mail and scheduled
   * run — not just chats run as no persona; code personas never get it. It
   * also needs an openai-codex sign-in. Absent (an older server) = on.
   */
  images?: { allow: boolean };
  /**
   * Voice chat (the composer's voice button): OpenAI's realtime voice model on
   * the user's ChatGPT subscription, handing every real question to an
   * ordinary Stem turn. Needs an openai-codex sign-in. Absent (an older
   * server) = on.
   */
  voice?: { allow: boolean };
}

/**
 * What one host answered a model probe with — the agent's advertised model
 * ids (verbatim, e.g. `claude-fable-5-1[1m]`) and whichever it treats as
 * current. Host-level: the service wraps it with the agent and host label.
 */
export type HarnessModelListing =
  | { ok: true; models: string[]; currentModelId?: string }
  | { ok: false; error: string };

/** The model probe as the persona editor receives it (host listing + context). */
export type HarnessModelsResult =
  | { ok: true; agent: string; models: string[]; currentModelId?: string; hostLabel: string }
  | { ok: false; error: string };

/** One chat's scratch folder in Settings → Features → Commands → Scratch files. */
export interface ScratchUsageRow {
  /** The thread id, or "unfiled" for the aggregate of everything not owned by a chat. */
  key: string;
  /** The chat's title; absent when no chat matches (an orphan, or the unfiled pile). */
  title?: string;
  bytes: number;
  files: number;
}

/**
 * The user's standing custom instructions (response-style directives, format/tone
 * rules, etc.) — an authoritative channel injected into every user-facing turn,
 * distinct from recalled facts. Quick Chat INHERITS Main and appends its own extra:
 * a Main turn injects `main`; a Quick Chat turn injects `main` + `quickChat`.
 */
export interface CustomInstructionsSettings {
  /** Applies to every surface (main window AND Quick Chat). */
  main: string;
  /** Quick-Chat-only extra, appended on top of `main` for overlay turns. */
  quickChat: string;
}

/**
 * How fact embeddings are produced:
 * - `off`    — no embeddings; fact selection stays lexical/recency-based.
 * - `local`  — bundled in-process model (transformers.js/ONNX in a utility
 *              process); weights download once to userData, nothing leaves the
 *              machine. The out-of-box default.
 */
export type EmbeddingsMode = 'off' | 'local';

/** Curated local embedding models (specs live in server/recall/embed-catalog.ts). */
export type LocalEmbedModelId =
  | 'embeddinggemma-2'
  | 'qwen3-embedding-0.6b'
  | 'multilingual-e5-small';

/** Quantization a local model is loaded at, passed to transformers.js as `dtype`. */
export type LocalModelDtype = 'q8' | 'q4' | 'fp32';

/** Embeddings-stage settings: an exclusive mode plus the local model it runs. */
export interface EmbeddingsSettings {
  mode: EmbeddingsMode;
  /**
   * Which local model to run when mode === 'local': a {@link LocalEmbedModelId}
   * or the id of a {@link CustomEmbedModel} the user imported. A plain string
   * rather than the union because the set is only closed until someone brings
   * their own weights; settings coercion validates it against catalog ∪ custom.
   */
  localModel: string;
}

/** Live state of the local embedding worker/model — drives the Manage-panel status line. */
export interface LocalEmbedStatus {
  /** Catalog id, or a custom model's — the same string `localModel` holds. */
  model: string;
  state: 'idle' | 'downloading' | 'loading' | 'ready' | 'error';
  /** Download progress 0–100 while state === 'downloading'. */
  progressPct?: number;
  /** Vector dimension once ready. */
  dim?: number;
  /** Human-readable failure while state === 'error'. */
  error?: string;
  /**
   * The load failed on unparseable cached weights (truncated download) and the
   * worker purged that model's cache. Signals the manager to restart the worker
   * and re-download — the retry must be a NEW process, because a failed ONNX
   * session load poisons transformers.js state for every later load in it.
   */
  purgedCorruptCache?: boolean;
}

/**
 * How the precision rerank stage runs (same shape as {@link EmbeddingsMode}):
 * - `off`    — no reranking; fact selection is embeddings-cosine only.
 * - `local`  — bundled cross-encoder (transformers.js/ONNX in the same utility
 *              process as local embeddings); weights download once to userData.
 */
export type RerankerMode = 'off' | 'local';

/** One model copied in from a folder the user supplied (Settings → Memory). */
export interface ImportedModelInfo {
  /** Catalog id, e.g. multilingual-e5-small. */
  id: string;
  /** Which stage's catalog it satisfies. */
  stage: 'embed' | 'rerank';
  /** Hugging Face repo id the files came from. */
  repo: string;
  label: string;
  /** Files copied in; 0 when every byte was already in the cache. */
  copied: number;
  alreadyPresent: boolean;
}

/**
 * Importing weights the user obtained themselves. Stem does not ship or
 * redistribute models, so this is how a machine with no route to Hugging Face
 * gets one. A refusal names what is wrong — there is no second chance to guess
 * on a machine that cannot download the missing piece.
 *
 * `unknown` is the one refusal that is not a dead end: the folder holds a model,
 * it is simply not one Stem has an entry for. The caller offers to describe it
 * (see {@link CustomImportCandidate}) rather than making the user go and find a
 * model from the list instead.
 */
export type ImportModelResult =
  | { ok: true; models: ImportedModelInfo[] }
  | { ok: false; error: string; unknown?: CustomImportCandidate[] };

/**
 * A model Stem has no catalog entry for, made selectable by what its folder
 * holds plus the few answers a folder cannot give. Everything derivable IS
 * derived at import time — repo id and quantization from the layout, size from
 * disk, name from the folder — so the only question left is the prompt
 * prefixes, which cannot be guessed and whose wrong value degrades retrieval
 * silently instead of failing.
 *
 * Deliberately shaped to BE a LocalEmbedModelSpec (server/recall/embed-catalog.ts):
 * the worker is handed the whole spec, so a synthesised entry runs through the
 * same path as a curated one with nothing to special-case.
 */
export interface CustomEmbedModel {
  /** `custom:<repo>` — namespaced so it can never collide with a catalog id. */
  id: string;
  /** Hugging Face repo id, which is also the folder it lives in under the cache. */
  repo: string;
  label: string;
  dtype: LocalModelDtype;
  approxSizeMB: number;
  /**
   * Vector dimension, null until the first successful load fills it in from the
   * worker's probe. Never asked: nothing decides anything from it (vectors carry
   * their own dim), so a wrong answer would be a lie with no error to catch it.
   */
  dim: number | null;
  /** Training-time prompt prefixes, prepended verbatim per EmbedKind. */
  prefixes: { query: string; passage: string };
}

/**
 * The reranker counterpart of {@link CustomEmbedModel}. Same derive-what-you-can
 * rule, but three answers instead of one: how the model turns a pair into a
 * logit, the instruction a causal reranker judges against, and the two score
 * floors. Read the doc comments on LocalRerankModelSpec before touching those
 * floors — they are MEASUREMENTS that belong to one specific set of weights, so
 * what is stored here starts as the curated model's numbers and is honestly
 * unmeasured for these ones until someone runs the eval.
 */
export interface CustomRerankModel {
  id: string;
  repo: string;
  label: string;
  dtype: LocalModelDtype;
  approxSizeMB: number;
  scoring: 'classifier' | 'causal-yes-no';
  /** Task instruction for 'causal-yes-no' scoring; ignored by classifiers. */
  instruct?: string;
  minRelevantScore: number;
  factGateScore: number;
}

/** A model-shaped folder that matches no catalog entry, as the import dialog gets it. */
export interface CustomImportCandidate {
  /** Read from the path: `models--org--name` → `org/name`, else `<parent>/<name>`. */
  repo: string;
  /** The folder's own name, offered as the display name. */
  label: string;
  dtype: LocalModelDtype;
  approxSizeMB: number;
  /** The directory holding config.json and onnx/ — where the copy reads from. */
  sourceDir: string;
}

/**
 * Outcome of importing, editing or dropping a custom model entry. Answers with
 * the whole retrieval config rather than just success, because every one of
 * those actions changes what the model dropdown should be offering.
 */
export type CustomModelResult =
  | { ok: true; retrieval: RetrievalSettings }
  | { ok: false; error: string };

/** Curated local reranker models (specs live in server/recall/rerank-catalog.ts). */
export type LocalRerankModelId = 'bge-reranker-v2-m3' | 'qwen3-reranker-0.6b';

/**
 * Reranker-stage settings: an exclusive mode plus the one model it runs. As
 * stored, exactly one of the two model fields is set: `factModel` for Stem GTE
 * Memory (the default), or `localModel` for a catalog or imported model.
 */
export interface RerankerSettings {
  mode: RerankerMode;
  /**
   * Stem GTE Memory for facts and skills (GTE_MEMORY_ID in recall-recommended.ts).
   * 'configured' only travels in a patch, beside the `localModel` that replaces GTE.
   */
  factModel?: 'configured' | 'gte-memory-20260905-epoch2';
  /** Catalog id or imported {@link CustomRerankModel} id; unset while Stem GTE Memory is selected. */
  localModel?: string;
}

/** Live state of the local reranker model — drives the Manage-panel status line. */
export interface LocalRerankStatus {
  /** Catalog id, or a custom model's — the same string `localModel` holds. */
  model: string;
  state: 'idle' | 'downloading' | 'loading' | 'ready' | 'error';
  /** Download progress 0–100 while state === 'downloading'. */
  progressPct?: number;
  /** Human-readable failure while state === 'error'. */
  error?: string;
  /** See LocalEmbedStatus.purgedCorruptCache. */
  purgedCorruptCache?: boolean;
}

/** Availability and lifecycle of the optional GTE model on this host. */
export interface FactRerankStatus {
  installed: boolean;
  /** This host can fetch the pinned public model when selected. */
  downloadable?: boolean;
  status: LocalRerankStatus;
}

/**
 * Reusable two-stage retrieval config: embeddings (candidate ranking) + reranker
 * (precision reorder). Used today to rank durable facts at inject time; the same
 * seam can back episodic semantic search later.
 */
export interface RetrievalSettings {
  embeddings: EmbeddingsSettings;
  reranker: RerankerSettings;
  /**
   * Models the user imported that Stem has no catalog entry for. They live here
   * rather than in a file of their own because they are exactly what the two
   * stages above select from — one read answers "which models exist" and "which
   * one is chosen", and one coercion validates that the answer is consistent.
   */
  customEmbedModels: CustomEmbedModel[];
  customRerankModels: CustomRerankModel[];
}

/** A partial retrieval patch — update either stage, any subset of its fields. */
export interface PartialRetrievalSettings {
  embeddings?: Partial<EmbeddingsSettings>;
  reranker?: Partial<RerankerSettings>;
  /** Replaced wholesale when given (a list has no per-field merge). */
  customEmbedModels?: CustomEmbedModel[];
  customRerankModels?: CustomRerankModel[];
}

export type RetrievalStage = 'embeddings' | 'reranker';

/** Result of a live probe against a retrieval stage's model (the Settings "Test" button). */
export interface RetrievalTestResult {
  ok: boolean;
  /** Human-readable detail: dims/latency or download progress on success, else the error. */
  detail: string;
}

/**
 * What the Escape key does in the main composer while a turn is running:
 * - `off`      — nothing (default; legacy behavior).
 * - `single`   — one Escape stops the turn AND retracts the just-sent message
 *                (text + attachments) back into the composer, dropping it from
 *                the chat and pi's session, as if it was never sent.
 * - `twoStage` — first Escape stops the turn (message stays, like ⌘.); a second
 *                Escape then retracts it. Armed only until the user acts.
 */
export type EscapeAction = 'off' | 'single' | 'twoStage';

/** First-run state: whether the user has been through (or past) the welcome wizard. */
export interface OnboardingSettings {
  completed: boolean;
}

/**
 * "What's new" popup state.
 *
 * `lastSeenVersion` is the newest release the user has already been shown (null
 * = nothing recorded yet, which for an already-onboarded install means "show
 * only the version they're running"). It keeps advancing even while
 * `showOnUpdate` is off, so turning the popup back on doesn't dump a backlog.
 */
export interface ReleaseNotesSettings {
  showOnUpdate: boolean;
  lastSeenVersion: string | null;
}

/** One `## <version> — <date>` section of RELEASE_NOTES.md. */
export interface ReleaseNoteEntry {
  /** Dotted numeric version, e.g. "0.3.0". */
  version: string;
  /** Whatever followed the dash in the heading ("2026-07-29", "Unreleased"), or ''. */
  label: string;
  /** The section's Markdown body, heading excluded. */
  body: string;
}

/**
 * What the renderer needs to decide whether to raise the "what's new" popup.
 * `entries` is already clamped to versions at or below `appVersion`, so notes
 * written ahead of a release never leak into a build that predates them.
 */
export interface ReleaseNotesSnapshot {
  appVersion: string;
  entries: ReleaseNoteEntry[];
  /** Versions of the entries the user hasn't been shown yet, newest first. */
  unseen: string[];
}

/** Whether this machine looks for new Stem releases on its own. */
export interface UpdatesSettings {
  checkAutomatically: boolean;
}

/**
 * Which look THIS machine renders with. `selected` is `'system'` (follow the OS
 * appearance — the default), `'light'` / `'dark'` (force a built-in palette), or
 * `'custom:<id>'` for a theme file in this machine's themes folder.
 */
/** Which palette a theme carrying both paints: follow the OS, or always one of them. */
export type ThemeAppearance = 'system' | 'light' | 'dark';

/** How the conversation draws messages: avatar rows for both sides, or the user's messages as bubbles on the right. */
export type ChatLayout = 'rows' | 'bubbles';

/** How wide the conversation column may grow: the 780px reading measure, two wider caps, or the whole pane. */
export type ChatWidth = 'comfortable' | 'wide' | 'wider' | 'full';

export interface ThemeSettings {
  selected: string;
  /** For a theme with both a light and a dark palette; one-palette themes and the built-in modes ignore it. */
  appearance: ThemeAppearance;
  chatLayout: ChatLayout;
  chatWidth: ChatWidth;
  /** macOS: the toolbar and inspector let the desktop show through (window vibrancy). Ignored elsewhere. */
  translucent: boolean;
}

/** What a theme token's value may be — each kind has its own validator in desktop/themes.ts. */
export type ThemeTokenKind = 'color' | 'font' | 'number' | 'length' | 'shadow';

/**
 * Every custom property a theme may set, by name (without the `--`) and kind.
 * These are the tokens at the top of renderer/styles.css: the palette, the two
 * font stacks, the type/space/shadow multipliers, the type and spacing scales,
 * the radii and the two shadow recipes. Everything the app draws flows from
 * these (docs/ui-conventions.md), which is what makes a theme a small file of
 * values rather than a stylesheet. Not themeable on purpose: control heights,
 * the reading measure, the z-index ladder and motion timings — changing those
 * breaks layout rather than restyling it (motion follows the OS's reduce-motion
 * preference instead).
 */
export const THEME_TOKENS = {
  // The palette — per appearance, in a theme's `light` / `dark` blocks.
  paper: 'color',
  content: 'color',
  panel: 'color',
  ink: 'color',
  muted: 'color',
  line: 'color',
  hair: 'color',
  accent: 'color',
  'accent-ink': 'color',
  surface: 'color',
  field: 'color',
  sel: 'color',
  'inline-bg': 'color',
  info: 'color',
  warn: 'color',
  success: 'color',
  danger: 'color',
  'code-bg': 'color',
  'code-ink': 'color',
  'drop-chat': 'color',
  'drop-files': 'color',
  // Text and icons on a filled danger / warn control (a red Delete button).
  'danger-ink': 'color',
  'warn-ink': 'color',
  // Chart series, in order, plus the folded "Other" slice.
  'series-1': 'color',
  'series-2': 'color',
  'series-3': 'color',
  'series-4': 'color',
  'series-5': 'color',
  'series-6': 'color',
  'series-7': 'color',
  'series-8': 'color',
  'series-other': 'color',
  // Syntax colors in code blocks, drawn on --code-bg.
  'syn-keyword': 'color',
  'syn-string': 'color',
  'syn-comment': 'color',
  'syn-number': 'color',
  'syn-function': 'color',
  'syn-type': 'color',
  // Everything else — appearance-independent, in a theme's `style` block.
  'font-ui': 'font',
  'font-mono': 'font',
  'type-scale': 'number',
  'space-scale': 'number',
  'shadow-scale': 'number',
  'fs-10': 'length',
  'fs-11': 'length',
  'fs-12': 'length',
  'fs-13': 'length',
  'fs-14': 'length',
  'fs-16': 'length',
  'fs-18': 'length',
  'fs-19': 'length',
  'fs-20': 'length',
  'sp-1': 'length',
  'sp-2': 'length',
  'sp-3': 'length',
  'sp-4': 'length',
  'sp-5': 'length',
  'sp-6': 'length',
  'sp-7': 'length',
  'sp-8': 'length',
  'sp-9': 'length',
  'sp-10': 'length',
  'sp-12': 'length',
  'radius-sm': 'length',
  radius: 'length',
  'radius-md': 'length',
  'radius-lg': 'length',
  'shadow-pop': 'shadow',
  'shadow-btn': 'shadow'
} as const satisfies Record<string, ThemeTokenKind>;

export type ThemeToken = keyof typeof THEME_TOKENS;

const themeTokensOfKind = (want: (kind: ThemeTokenKind) => boolean): ThemeToken[] =>
  (Object.keys(THEME_TOKENS) as ThemeToken[]).filter((t) => want(THEME_TOKENS[t]));

/** The color tokens — what a palette block may set. */
export const THEME_COLOR_TOKENS = themeTokensOfKind((k) => k === 'color');
/** The non-color tokens — what a theme's `style` block may set. */
export const THEME_STYLE_TOKENS = themeTokensOfKind((k) => k !== 'color');

/**
 * One theme, read from a JSON file — either shipped with the app (`themes/` in
 * the repo, `source: 'bundled'`) or written by the user into this machine's
 * themes folder (`<state root>/themes/<id>.json`, `source: 'user'`; a user file
 * shadows a bundled one of the same id). A theme carries a `light` palette, a
 * `dark` palette, or both; with both it follows the OS appearance the way
 * 'system' does. Each palette lays its colors over the built-in palette of the
 * same appearance, which also decides `color-scheme` so native controls match.
 * `style` holds the appearance-independent tokens (fonts, scales, radii,
 * shadows). A file that cannot be used still appears in the list with `problem`
 * set, so the picker can say why instead of silently dropping it.
 */
export interface CustomTheme {
  /** The file's base name — what ThemeSettings.selected points at. */
  id: string;
  /** Display name from the file, falling back to the id. */
  name: string;
  /** Shipped with the app, or from this machine's themes folder. */
  source: 'bundled' | 'user';
  /** Validated color token → CSS color value, per appearance. Unknown tokens and unsafe values are dropped. */
  light?: Record<string, string>;
  dark?: Record<string, string>;
  /** Validated non-color token → value (THEME_STYLE_TOKENS), applied whatever the appearance. */
  style?: Record<string, string>;
  /** Why the file could not be used, in words the picker can show. */
  problem?: string;
}

/**
 * Everything a window needs to paint itself: the stored choice plus the custom
 * theme it names, already read from disk. Asked on boot (`getThemeState`) and
 * pushed on every change (`client:themeChanged`).
 */
export interface ThemeState {
  selected: string;
  /** ThemeSettings.appearance — which palette a paired theme paints. */
  appearance: ThemeAppearance;
  chatLayout: ChatLayout;
  chatWidth: ChatWidth;
  translucent: boolean;
  /** The resolved custom theme, or null when `selected` is a built-in mode or the file is gone. */
  custom: CustomTheme | null;
}

/**
 * How a new release reaches this install.
 *
 * `auto` — the AppImage, and a mac build in an Applications folder: Stem
 * downloads the new build itself and swaps it in on restart. `manual` — the deb,
 * and a mac build run from the dmg or translocated out of Downloads, which can
 * only be told: Stem points at the release page and the user installs the way
 * they installed the first time. `none` — a dev run or a test, where there is nothing to update.
 */
export type UpdateMode = 'auto' | 'manual' | 'none';

/**
 * Where the updater stands, pushed on every change and askable on mount. One
 * shape for both modes; `state: 'ready'` only ever happens under `auto`.
 */
export interface UpdateStatus {
  /** The version running here — the thing every comparison is against. */
  appVersion: string;
  mode: UpdateMode;
  /** `idle` covers both "never checked" and "checked, nothing newer". */
  state: 'idle' | 'checking' | 'downloading' | 'ready' | 'error';
  /** The newer version, once one is known. Null while current or unchecked. */
  available: string | null;
  /** The release page for `available` — where a `manual` install goes to get it. */
  downloadUrl: string | null;
  /** When the last check finished, ms epoch; null before the first. */
  checkedAt: number | null;
  /** What went wrong, in words a person can act on. Only under `state: 'error'`. */
  error: string | null;
}

/**
 * App-level backend defaults. `model` is 'provider/modelId' (same shape as
 * ModelSummary.id); null = the built-in constant. Set after onboarding so the
 * default matches the provider the user actually signed in with.
 */
export interface DefaultsSettings {
  /**
   * The model you chat with — written whenever you change it, so the background
   * jobs can see what you actually use. Null only before the first sign-in has
   * picked one.
   */
  model: string | null;
  /**
   * What the quick-tasks roles (chat subjects and the command safety check) run
   * on when they aren't pinned to a model of their own. Null = the same model
   * you chat with, which is the honest default: Stem has no price or size data
   * to guess a cheaper one from, so it says what it is doing rather than picking
   * for you.
   *
   * Memory and skills are deliberately NOT on this list — both are judgment
   * work; see {@link MemoryModelSettings} and {@link SkillsSettings}.
   */
  backgroundModel: string | null;
  /**
   * How hard those same roles are allowed to think. Null = leave the model on
   * its own default, which is what every background job did before this setting
   * existed — nobody chose it, pi did.
   */
  backgroundEffort: string | null;
}

export interface AppSettings {
  quickChat: QuickChatSettings;
  webSearch: WebSearchSettings;
  memory: MemoryModelSettings;
  skills: SkillsSettings;
  /** The Chats panel: subject writing (mode + model) and Inbox preview lines. */
  chats: ChatsSettings;
  /** Scheduled tasks: how prominently a run's notify_user is allowed to interrupt. */
  tasks: TasksSettings;
  mail: MailSettings;
  /** Command execution (run_command) policy: enable switch, judge model, learned allowlist. */
  exec: ExecSettings;
  /** Coding agents (coding_agent): acpx registry overrides; the capability itself is a persona pin. */
  harness: HarnessSettings;
  /** Coding agents and computer control for chats run as no persona. */
  chatFeatures: ChatFeatureSettings;
  retrieval: RetrievalSettings;
  /** Escape-to-retract behavior in the main composer. */
  escapeAction: EscapeAction;
  /** Standing custom instructions, separate for Main and Quick Chat (QC inherits Main). */
  customInstructions: CustomInstructionsSettings;
  /** First-run wizard state. */
  onboarding: OnboardingSettings;
  /** "What's new" popup: whether to raise it after an update, and what's been seen. */
  releaseNotes: ReleaseNotesSettings;
  /** Whether this machine checks for new releases on its own. */
  updates: UpdatesSettings;
  /** Which look this machine renders with (system/light/dark or a custom theme). */
  theme: ThemeSettings;
  /** App-level backend defaults (default model). */
  defaults: DefaultsSettings;
  /** Local model servers (Ollama, LM Studio) registered with the chat backend. */
  localProviders: LocalProvidersSettings;
}

/**
 * The half of {@link AppSettings} a SERVER keeps — which is all of it except the
 * parts that describe a machine. This is the shape of settings.json now, and the
 * shape every `settings:*` channel answers with on the wire.
 *
 * The renderer never sees it: the client merges its own half back in before the
 * document reaches a window, so `window.stem.getSettings()` still resolves to a
 * whole {@link AppSettings} and no call site knows the split happened.
 */
export interface ServerSettings extends Omit<AppSettings, 'quickChat' | 'releaseNotes' | 'updates' | 'theme'> {
  quickChat: Omit<QuickChatSettings, keyof ClientQuickChatSettings>;
}

/**
 * The other half: what THIS machine keeps for itself, in client.json beside its
 * device token.
 *
 * Both entries are here for the same reason. The hotkey and the overlay's
 * visibility flags act on this machine's keyboard and displays; the "what's new"
 * marker tracks the version of the app *installed here*, which two clients of one
 * server are free to differ on — a Mac still on 0.3.0 must not be told it has
 * already seen 0.4.0's notes because another one has.
 */
export interface ClientSettings {
  quickChat: ClientQuickChatSettings;
  releaseNotes: ReleaseNotesSettings;
  /**
   * Here for the reason the other two are: the version that could be updated is
   * the one installed on THIS machine, and two clients of one server are free to
   * differ on whether they want to hear about it.
   */
  updates: UpdatesSettings;
  /**
   * And so is the theme: it names files in THIS machine's themes folder, and a
   * look chosen for a big desk monitor is not a fact about the account.
   */
  theme: ThemeSettings;
}

/**
 * A prompt the overlay runs itself (via `runQuickChat`). The overlay owns its
 * conversation, so it passes its current `threadId` for follow-up turns; omit it
 * (or after a New-thread / inactivity reset) to start a fresh thread.
 */
export interface QuickChatPrompt {
  input: string;
  /**
   * The window chip was still attached when this was sent: main adds that
   * window's text (read while the user typed) to the turn. Its picture is
   * already among `attachments`.
   */
  windowId?: number;
  /** Client-minted turn id, forwarded into StartTurnInput — see its doc there. */
  turnId?: string;
  /** Model chosen in the overlay; null = use the overlay's default model. */
  model: string | null;
  effort: string | null;
  serviceTier: string | null;
  format?: 'md' | 'mdx';
  /** Continue this thread; absent => main pre-creates a fresh one. */
  threadId?: string;
  /** Files/images attached to this turn (ChatView composer). */
  attachments?: TurnAttachment[];
}

/** HUD phases for the bottom-left status pill while the overlay is hidden. */
export type QuickChatStatusPhase = 'working' | 'waiting' | 'answering' | 'finished';

/** Main → HUD: the one-line status to display. */
export interface QuickChatStatus {
  phase: QuickChatStatusPhase;
  label: string;
  /**
   * Where clicking the pill should go: 'overlay' (default) re-summons the Quick
   * Chat overlay; 'main' raises the main window (used by the follow-me pill that
   * tracks a main-window thread across Spaces).
   */
  reveal?: 'overlay' | 'main';
  /**
   * The currently-registered global accelerator (e.g. 'Alt+Space'), so the
   * "finished" pill can prompt the user with the real key that re-summons the
   * overlay. Null when no shortcut is bound (the pill is still clickable).
   */
  shortcut?: string | null;
}

/** Main → overlay: sent on each summon; `reset` starts a fresh session. */
export interface QuickChatFocus {
  reset: boolean;
  /**
   * Summoned with the window shortcut: the window the user was in, shown as a
   * removable chip. Absent for a plain summon (which keeps whatever chip the
   * session already has).
   */
  window?: QuickChatWindow;
}

/** One conversation about a window: a tab in that window's panel. */
export interface QuickChatTab {
  id: string;
  /** The first question asked in it; null while nothing has been asked. */
  label: string | null;
  /** The tab whose window is on screen. */
  active: boolean;
  /** An answer is being written. */
  running: boolean;
  /** An answer finished while the tab was out of sight. */
  unread: boolean;
}

/**
 * Main → overlay: the tabs of the window panel this overlay belongs to, sent
 * whenever one opens, closes, switches, starts or finishes an answer. The plain
 * Quick Chat panel never gets one.
 */
export interface QuickChatTabs {
  tabs: QuickChatTab[];
  /** Which of `tabs` the receiving overlay is. */
  self: string;
  /** Another tab may still be opened (a window has a few at most). */
  canAdd: boolean;
}

/**
 * Main → overlay: a window panel shrunk to a small pill beside its window
 * (null: back to the full panel). The pill shows the answer's progress.
 */
export interface QuickChatMini {
  /** The answer's progress; null when no answer runs or waits to be read. */
  status: QuickChatStatus | null;
  /** The app the window belongs to, shown when there is no status. */
  app: string;
  /** How many conversations its window has open. */
  tabs: number;
}

/** The window "Ask about this window" captured, as the overlay shows it. */
export interface QuickChatWindow {
  /** The window server's id, which main keys the window's text by. */
  windowId: number;
  app: string;
  bundleId: string | null;
  title: string;
  /** JPEG of the window; null when Screen Recording is off. */
  imageBase64: string | null;
  /** Grants that were missing: no picture without 'screen', no text without 'accessibility'. */
  missing: ('screen' | 'accessibility')[];
  /**
   * A browser window's active tab address, read through the Stem extension;
   * absent when it is not a browser or the extension did not answer.
   */
  url?: string;
  /** A browser window whose browser has the Stem extension connected; absent = not a browser. */
  browserReady?: boolean;
}

/**
 * What the window chip offers for the app's official MCP server
 * (mcp:windowSuggestion): connect the catalog's server, or turn on the
 * user's own that covers the app but is switched off.
 */
export type WindowMcpSuggestion =
  | { kind: 'connect'; entry: McpCatalogEntry }
  | { kind: 'enable'; server: string; entry: McpCatalogEntry };

/** What the model is told about the window a turn was asked from. */
export interface WindowContext {
  /** The window server's id on the Mac the user asked from (computer control's select_window). */
  windowId: number | null;
  app: string;
  bundleId: string | null;
  title: string;
  /** The window's readable text, when the app exposes it. */
  text: string | null;
  /** A browser window's active tab address (QuickChatWindow.url). */
  url?: string;
  /**
   * A browser window: whether the asking computer's Stem extension is
   * connected in that browser. Absent from older desktops and for other apps.
   */
  browserReady?: boolean;
}

/** Main → overlay: capture an atomic state snapshot for an implicit handoff. */
export interface QuickChatHandoffRequest {
  id: string;
  threadId: string;
}

/** Overlay → main: hand the live conversation off to the main window. */
export interface QuickChatHandoff {
  threadId: string;
  messages: ChatMessage[];
  /** Complete live state, transferred atomically when handing off mid-turn. */
  running: boolean;
  streamingId: string | null;
  activity: string | null;
  activities: ActivityItem[];
  activeTurnId: string | null;
  status: ThreadStatus;
  model: string | null;
  effort: string | null;
  serviceTier: string | null;
}

/** Main → main window: adopt a handed-off conversation as the active chat. */
export type QuickChatAdopt = QuickChatHandoff;

/** Main → main window: a quickchat thread was created (optimistic sidebar row). */
export interface QuickChatSessionStarted {
  threadId: string;
  title: string;
}

// ---- Devices: who may reach this server ----

/**
 * One registered client, as Settings → Server → Devices shows it. No credential appears
 * here and none exists to show — the server keeps only a hash of each device's
 * token (see server/transport/auth.ts).
 */
export interface DeviceInfo {
  id: string;
  label: string;
  createdAt: string;
  /** Last successful authentication, or null if it has never connected. */
  lastSeenAt: string | null;
  /**
   * What the device said it was when it paired, defaulting to `desktop` for
   * every record written before the field existed. Surfaced because only a
   * desktop may host an MCP server (docs/mcp-device-pinning.md, ⑦).
   */
  kind: DeviceKind;
  /**
   * Whether this computer said it runs commands (`execHost:announce`). Absent
   * for a device that never announced — an older build, or a phone. Surfaced so
   * the Devices list can say which machines accept commands.
   */
  runsCommands?: boolean;
  /**
   * Whether this computer said it runs coding agents (`harnessHost:announce`).
   * Absent when it never announced or announced off. Surfaced so the persona
   * editor can offer it as a place a coding pin runs.
   */
  runsCodingAgents?: boolean;
  /**
   * Whether this Mac said it lets Stem drive its screen (`computerHost:announce`).
   * Absent when it never announced or announced off. Surfaced so the persona
   * editor can offer it as a computer-control pin.
   */
  runsComputer?: boolean;
  /**
   * Whether this Mac said it lets Stem drive its browser (`browserHost:announce`).
   * Same rule as runsComputer; surfaced for the persona editor's browser pin.
   */
  runsBrowser?: boolean;
  /** The browser profiles that Mac announced, for the persona editor's and Settings' profile pickers. */
  browserProfiles?: { id: string; name: string }[];
}

/**
 * A paired client's own account of what it is. Self-asserted at pairing and
 * never verified — it decides what Stem OFFERS a device, not what it may do, so
 * a client that lied about it would only be volunteering itself for work it is
 * bad at. See DeviceRecord in server/transport/auth.ts.
 */
export type DeviceKind = 'desktop' | 'mobile';

/** A pairing code that has been issued but not yet spent. */
export interface PendingPairing {
  label: string;
  expiresAt: string;
}

/** Everything Settings → Server → Devices renders: what is paired, and what is pending. */
export interface DevicesSnapshot {
  devices: DeviceInfo[];
  pending: PendingPairing[];
}

/** A freshly minted pairing code, shown once so it can be carried to a device. */
export interface PairingCodeInfo {
  /** Grouped for reading aloud, e.g. `ABCD-EFGH`. Case and dashes don't matter. */
  code: string;
  label: string;
  expiresAt: string;
}

/** What became of the data key that opens saved tool credentials, on export. */
export type SecretsState =
  /** Unwrapped through this machine's keychain, re-wrapped under the passphrase. */
  | 'rewrapped'
  /** There was no key: this install was already keeping tool secrets unencrypted. */
  | 'none'
  /** A key file exists but this machine can no longer open it (a keychain reset). */
  | 'unreadable';

/** One top-level member of an export, rolled up. */
export interface TransferGroup {
  name: string;
  files: number;
  bytes: number;
}

/** What an export produced — shown once, in Settings → Server, after it is written. */
export interface StateExportReport {
  path: string;
  bytes: number;
  files: number;
  /** What made it in, largest first. */
  included: TransferGroup[];
  /** What was deliberately left behind, and why. */
  omitted: Array<{ name: string; reason: string }>;
  secrets: SecretsState;
}

/**
 * What this client knows about its own connection — answered locally, never by
 * the server, because every one of these facts is about THIS machine.
 */
export interface ClientInfo {
  /** This client's row in the device registry, so it can mark itself in the list. */
  deviceId: string | null;
  /** The server it is talking to. */
  serverUrl: string;
  /** False when the server runs in this very process (the default install). */
  remote: boolean;
  /**
   * The server this client is CONFIGURED to use; null = the one it starts itself.
   * Differs from `serverUrl` exactly when the address was changed since launch —
   * which is what Settings → Server reads to say "restart to apply".
   */
  configuredUrl: string | null;
  /**
   * True when STEM_SERVER_URL pinned the address for this launch. The override
   * outranks anything stored, so the Server pane shows what is in force and
   * declines to write a setting that would not be read.
   */
  pinnedByEnv: boolean;
}

/**
 * Whether the server is answering right now. Unlike {@link ClientInfo.remote},
 * which is settled at launch and never moves, this changes under the app's feet
 * — so it is asked once on mount and pushed on every change afterwards.
 *
 * False means the client is running on its offline cache: chats can be read,
 * nothing can be sent, and anything that lives only on the server (memory,
 * skills, search) is unavailable rather than empty.
 */
export interface ConnectionState {
  reachable: boolean;
}

// ---- Preload API surface exposed on window.stem ----

export interface StemApi {
  /** The OS the main process runs on; drives per-platform UI (mod key, glyphs, CSS). */
  platform: 'darwin' | 'linux' | 'win32';
  /** The OS clock format (locale with region, forced 12/24-hour) for message times. */
  timeLocale: TimeLocale;
  /** Signal that the main renderer has installed all push-event listeners. */
  rendererReady(): void;
  runtimeStatus(): Promise<RuntimeStatus>;
  login(): Promise<RuntimeStatus>;
  /** Start an in-app OAuth sign-in for a provider (opens the system browser). */
  providerLogin(provider: AuthProviderId): Promise<ProviderLoginResult>;
  /** Answer an `input-request` auth event (manual code paste). */
  providerLoginRespond(requestId: string, value: string): Promise<void>;
  /** Abort the in-flight provider login. */
  providerLoginCancel(): Promise<void>;
  /** Save an API key for a provider (auth.json type:'api_key'). */
  setApiKey(provider: ApiKeyProviderId, key: string): Promise<ProviderLoginResult>;
  /**
   * Enable/disable or repoint a local model server (Ollama / LM Studio). On enable,
   * main probes the server, registers its models with the backend, and restarts it.
   */
  updateLocalProvider(id: LocalProviderId, patch: LocalProviderPatch): Promise<ProviderLoginResult>;
  /**
   * Probe a local server's /v1/models without persisting anything. `api` omitted
   * = auto-detect the flavor from the routes the endpoint exposes. `deviceId`
   * probes it from that paired computer instead of from the server.
   */
  testLocalProvider(
    id: LocalProviderId,
    baseUrl: string,
    apiKey?: string,
    api?: LocalProviderApi,
    deviceId?: string | null
  ): Promise<LocalProviderTestResult>;
  /** How each enabled local provider's last model check went. */
  localProviderHealth(): Promise<Record<string, LocalProviderHealth>>;
  /** Check every enabled local provider now (restarting the backend when its list changed). */
  refreshLocalProviders(): Promise<Record<string, LocalProviderHealth>>;
  /** Remove a provider's credentials (or disable a local provider) and refresh the backend. */
  disconnectProvider(providerId: string): Promise<ProviderLoginResult>;
  /**
   * Authoritative liveness probe for a stored credential: refreshes an expired
   * OAuth token and reports whether it can still produce a usable key. `false` =
   * signed out (refresh token dead). Used to classify a failed turn.
   */
  checkAuth(provider: string): Promise<{ alive: boolean }>;
  /** Mark the first-run wizard as finished. */
  completeOnboarding(): Promise<AppSettings>;
  /** Provider-login progress pushes (auth-url opened, device code, done, …). */
  onAuthEvent(listener: (event: AuthUiEvent) => void): () => void;
  startTurn(input: StartTurnInput): Promise<StartTurnResult>;
  /** The composer's draft, sent while the user pauses typing (PrefetchTurnInput). */
  prefetchTurn(input: PrefetchTurnInput): Promise<void>;
  /**
   * The chat queue (server/chat-queue.ts): a message sent while the chat's reply
   * runs. Check `serverChannels()` for 'chats:enqueue' first — an older server
   * has none of these.
   */
  enqueueChatMessage(input: StartTurnInput): Promise<QueuedChatMessage>;
  listChatQueue(threadId?: string | null): Promise<QueuedChatMessage[]>;
  updateQueuedMessage(id: string, text: string): Promise<QueuedChatMessage | null>;
  removeQueuedMessage(id: string): Promise<boolean>;
  steerQueuedMessage(id: string): Promise<QueuedChatMessage | null>;
  takeChatQueue(threadId: string): Promise<{ text: string; attachments?: TurnAttachment[] }[]>;
  sendChatQueue(threadId: string): Promise<void>;
  onChatQueueChanged(listener: (change: ChatQueueChanged) => void): () => void;
  /** The channels the connected server answers (listed at connect time). */
  serverChannels(): Promise<string[]>;
  interruptTurn(turnId: string): Promise<void>;
  newConversation(): Promise<void>;
  onBackendEvent(listener: (event: BackendEventEnvelope) => void): () => void;

  /** Open a native file picker; returns chosen absolute paths ([] if canceled). */
  openFiles(): Promise<string[]>;
  /** Open a chat link on this machine: browser, default app, or (for runnable files) Finder. */
  openLink(url: string): Promise<void>;
  /** Resolve the on-disk path of a dropped File (empty string if unavailable). */
  getPathForFile(file: File): string;

  listModels(): Promise<ModelSummary[]>;

  listSkills(): Promise<SkillSummary[]>;
  setSkillEnabled(slug: string, enabled: boolean): Promise<SkillSummary[]>;
  /**
   * Delete one skill's folder for good. Rejects if it isn't there. Unlike the
   * model's own retire path this covers skills the user wrote by hand — on a
   * server install the folder lives on the server, so nobody can reach it with a
   * file manager.
   */
  removeSkill(slug: string): Promise<SkillSummary[]>;
  /** Say how often a skill's task comes up, which sets how long it is kept unused. */
  setSkillRecurrence(slug: string, recurs: SkillRecurrence): Promise<SkillSummary[]>;
  /** The earlier versions of one skill that are kept, newest first. */
  listSkillVersions(slug: string): Promise<SkillVersionSummary[]>;
  /** Put an earlier version back, as a new version. Rejects with the reason when it cannot. */
  restoreSkillVersion(slug: string, version: number): Promise<SkillSummary[]>;
  /**
   * `/learn [focus]` — save a skill from the turn that just finished on this
   * thread. Bypasses the automatic gate (the user asked), but still respects the
   * mode: on `ask` the approval card appears as usual.
   */
  learnFromChat(threadId: string, focus?: string): Promise<SkillLearnResult>;
  /**
   * Whether the one-time skills migration still needs asking about, and how many
   * skills it would affect. `needed: false` on a fresh install — the question only
   * makes sense to someone with a library to lose.
   */
  skillsResetStatus(): Promise<SkillsResetStatus>;
  /**
   * Carry out the migration: optionally copy the old skills into Files as plain
   * Markdown, delete them, and record the automatic-skills mode the user picked in
   * the same dialog.
   */
  resetSkills(exportFirst: boolean, mode: SkillsMode): Promise<SkillsResetResult>;
  /** Run the skills curator now (merge duplicates, archive stale ones). Returns fresh list plus what changed. */
  curateSkills(): Promise<SkillsCurateResult>;
  /** Fired after skills change (auto-create/patch by the assistant, or the curator). */
  onSkillsChanged(listener: () => void): () => void;

  // Files: the persistent drop-place. Mutations return the fresh listing.
  listFiles(): Promise<FilesListing>;
  /** Copy files into files/<subdir> (subdir '' = root). Returns fresh listing. */
  addFiles(paths: string[], subdir?: string): Promise<FilesListing>;
  /** Delete a file by its rel path. Returns fresh listing. */
  removeFile(rel: string): Promise<FilesListing>;
  /** Create a top-level subfolder (one level only). Rejects unsafe/dotted names. */
  createFilesSubdir(name: string): Promise<FilesListing>;
  /** Delete a top-level subfolder and its contents. Returns fresh listing. */
  removeFilesSubdir(name: string): Promise<FilesListing>;
  /**
   * Open the Files folder in the OS file manager. Only meaningful when the
   * server shares this machine's disk — it rejects when it doesn't, and the
   * button is hidden in that case (see hooks/useRemoteServer.ts). Given `rel`
   * (a subfolder or file inside it), opens that subfolder or shows that file.
   */
  revealFiles(rel?: string): Promise<void>;
  /**
   * Fetch one file out of the Files folder into this machine's Downloads folder
   * and show it there. Answers with where it landed.
   */
  downloadFile(rel: string): Promise<string>;
  /**
   * Fetch one file out of the Files folder into a temporary folder on this
   * machine and open it there, or only show it when it is not a document
   * (desktop/open-link.ts). For `files/…` links in replies.
   */
  openFilesItem?(rel: string): Promise<void>;
  /** The same for a file in a chat's scratch folder (a `scratch/…` link in a reply). */
  openScratchItem?(threadId: string, rel: string): Promise<void>;
  /** Read an on-disk image → `data:` URL for a bubble thumbnail (null if not an image). */
  previewImage(path: string): Promise<string | null>;
  /**
   * Decode pasted image bytes → `data:` URL. HEIC is converted to JPEG first
   * because Chromium cannot display it. Null if this machine cannot decode it.
   */
  previewImageData(dataBase64: string, mime?: string, name?: string): Promise<string | null>;

  // Connected folders: external folders the assistant reads in place. Mutations
  // return the fresh list.
  listConnectedFolders(): Promise<ConnectedFolder[]>;
  /** Register one or more external folders (absolute paths). Returns fresh list. */
  addConnectedFolders(paths: string[]): Promise<ConnectedFolder[]>;
  /** Patch a folder's label/mode/memorize/note. Returns fresh list. */
  updateConnectedFolder(id: string, patch: ConnectedFolderPatch): Promise<ConnectedFolder[]>;
  /** Forget a connected folder (does not touch the folder on disk). Returns fresh list. */
  removeConnectedFolder(id: string): Promise<ConnectedFolder[]>;
  /** Delete the facts learned from a folder (pinned survive). Returns the count deleted. */
  forgetConnectedFolderFacts(id: string): Promise<number>;
  /** Index health per indexed folder id (indexed/skipped counts, pending embeds). */
  folderIndexStatus(): Promise<Record<string, FolderIndexStatus>>;
  /** Open a connected folder in the OS file manager. */
  revealConnectedFolder(id: string): Promise<void>;
  /** Open Stem's own workspace folder (containing the Files place) in the OS file manager. */
  openWorkspaceFolder(): Promise<void>;
  /** Open a native directory picker; returns chosen absolute paths ([] if canceled). */
  pickDirectory(): Promise<string[]>;
  /**
   * Ask the memory model what a folder's settings should be. A connected folder
   * by id, a not-yet-connected folder on the server by path, or one on THIS
   * computer (`local`), which is sampled here and only the sample sent.
   */
  suggestFolderSettings(target: { folderId: string } | { path: string; local?: boolean; note?: string }): Promise<FolderSuggestion>;
  /**
   * Connect folders that live on THIS computer, mirroring them to the server
   * (remote installs only; the picker already ran). Returns the fresh list.
   */
  addClientFolders(paths: string[]): Promise<ConnectedFolder[]>;
  /**
   * The "Claude Code" folder: fill this machine's converted copy of its Claude
   * Code memory and sessions (desktop/claude-export) and answer the path to
   * connect and its default name.
   */
  prepareClaudeCodeFolder(): Promise<{ path: string; label: string }>;
  /** This machine's per-folder sync phase (see desktop/mirror-host). */
  mirrorLocalState(): Promise<{ folderId: string; clientPath: string; phase: 'idle' | 'syncing' | 'frozen'; lastError?: string }[]>;
  /** The files the owning device's last scan could not mirror, with the reason each. */
  mirrorSkippedFiles(id: string): Promise<{ rel: string; reason: string }[]>;
  /**
   * List one directory of the SERVER's filesystem (omit `path` for the server
   * user's home). Backs the remote folder picker, where the native dialog above
   * would browse the wrong machine.
   */
  browseServerFolders(path?: string): Promise<ServerFolderListing>;

  // Scheduled tasks. Mutations return the fresh list (like the folders APIs).
  listTasks(): Promise<ScheduledTask[]>;
  /** Pause/resume a task without deleting it. Returns the fresh list. */
  setTaskEnabled(id: string, enabled: boolean): Promise<ScheduledTask[]>;
  /** Run a task immediately (off-schedule). Returns the fresh list. */
  runTaskNow(id: string): Promise<ScheduledTask[]>;
  /** Delete a task. Returns the fresh list. */
  deleteTask(id: string): Promise<ScheduledTask[]>;
  /** Replace a task's schedule (cron/once). Rejects with the reason on an invalid one. Returns the fresh list. */
  updateTaskSchedule(id: string, patch: TaskSchedulePatch): Promise<ScheduledTask[]>;
  /** Replace the prompt a task re-runs (its title follows). Rejects an empty prompt. */
  updateTaskPrompt(id: string, patch: TaskPromptPatch): Promise<ScheduledTask[]>;
  /** Replace who/what a task's runs execute as. Rejects an unknown persona. Returns the fresh list. */
  updateTaskRunsAs(id: string, patch: TaskRunsAsPatch): Promise<ScheduledTask[]>;
  /** Put back the prompt a task had before Stem rewrote it for fresh-thread runs. */
  revertTaskRewrite(id: string): Promise<ScheduledTask[]>;
  /** Fired whenever the task list changes (created/updated/run/deleted). */
  onTasksChanged(listener: (tasks: ScheduledTask[]) => void): () => void;
  /** Fired when the agent calls notify_user during a run — show the prominent alert modal. */
  onTaskNotify(listener: (payload: TaskNotifyPayload) => void): () => void;

  // Personas. Mutations return the fresh list (like the folders APIs).
  listPersonas(): Promise<Persona[]>;
  /**
   * Names the coding-agent picker offers: acpx's built-in registry plus custom
   * entries from harness settings. A listed agent still needs its CLI installed
   * wherever the turn runs (the server, or a targeted device).
   */
  listCodingAgents(): Promise<string[]>;
  /** Create or update a persona (upsert by id). Returns the fresh list. */
  savePersona(persona: Persona): Promise<Persona[]>;
  /** Delete a persona. Built-ins are refused. Returns the fresh list. */
  deletePersona(id: string): Promise<Persona[]>;
  /** A persona's memory notes, newest first. Empty for personas without a store. */
  listPersonaNotes(personaId: string): Promise<PersonaNote[]>;
  /** Add or edit one memory note (source 'user'). Returns the fresh list. */
  savePersonaNote(
    personaId: string,
    note: { id?: string; title?: string; body: string }
  ): Promise<PersonaNote[]>;
  /** Delete one memory note. Returns the fresh list. */
  deletePersonaNote(personaId: string, noteId: string): Promise<PersonaNote[]>;
  /**
   * Run the memory-model consolidation pass over a persona's notes now (merge
   * overlaps, drop advice). Never rejects: `outcome.ok` false means nothing
   * changed and `reason` says why.
   */
  consolidatePersonaNotes(personaId: string): Promise<{ outcome: PersonaNotesConsolidation; notes: PersonaNote[] }>;

  // Mail. Mutations return the fresh MailListResult, like the inbox mutators.
  listMail(): Promise<MailListResult>;
  /** Just these conversations, as a delta (shared/mail-delta.ts). Throws on a server older than it. */
  listMailConversations(conversationIds: string[]): Promise<MailListResult>;
  getMailWork(conversationId: string): Promise<MailWorkResult>;
  onMailWorkChanged(listener: (event: { conversationId: string }) => void): () => void;
  /** Compose a new mail conversation and deliver it to its driver persona. */
  composeMail(input: MailComposeInput): Promise<MailListResult>;
  /**
   * Upload a draft's attachment to a remote server now (its `path` comes back as
   * an upload handle); unchanged when the server shares this disk.
   */
  stageAttachment(att: TurnAttachment): Promise<TurnAttachment>;
  /** Forget an attachment staged by stageAttachment that never went out; a no-op for anything else. */
  discardStagedAttachment(att: TurnAttachment): Promise<void>;
  /**
   * stageAttachment for Quick Chat's window picture: main also holds the handle
   * for the calling panel and discards it if the panel closes before it is sent.
   */
  stageQuickChatPicture(att: TurnAttachment): Promise<TurnAttachment>;
  /** Stop a Quick Chat send still waiting for its picture's upload; false when it is not waiting. */
  cancelQuickChatStart(turnId: string): Promise<boolean>;
  /** Reply into a conversation (resumes the driver persona with full context). */
  replyMail(
    conversationId: string,
    body: string,
    attachments?: TurnAttachment[]
  ): Promise<MailListResult>;
  /** Pull another persona into an existing conversation's participant set. */
  addMailParticipant(conversationId: string, personaId: string): Promise<MailListResult>;
  /** Replace the conversation's personas; the first leads. */
  setMailParticipants(conversationId: string, personaIds: string[]): Promise<MailListResult>;
  /** Stop a conversation's in-flight deliveries (queued dropped, turns interrupted). */
  stopMail(conversationId: string): Promise<{ stopped: boolean }>;
  /** Allow or deny a parked run's command (an approval item in a conversation). */
  /** `body`: a send draft as the user edited it before sending. */
  resolveMailApproval(itemId: string, decision: 'allow' | 'deny', body?: string): Promise<{ ok: boolean; error?: string }>;
  // Inter-Stem mail (docs/inter-stem-mail-design.md).
  composeExternalMail(input: { to: string; subject?: string; body: string; self?: string; attachments?: TurnAttachment[] }): Promise<MailListResult>;
  /** Let the user's agents see held mail from another Stem, up to and including this item. */
  releaseMail(conversationId: string, itemId: string): Promise<MailListResult>;
  /** `release`: let the agents read the held mail first (one click: read it and draft). */
  draftExternalMail(conversationId: string, personaId: string, instructions?: string, release?: boolean): Promise<MailListResult>;
  /** Send a person's mail again: one that waited for them to join Stem, or failed. */
  resendExternalMail(conversationId: string, itemId: string): Promise<MailListResult>;
  interStemLookup(address: string): Promise<InterStemReach>;
  /** How many facts Stem learned from mail with them. */
  interStemContactMemory(address: string): Promise<{ facts: number }>;
  /** Forget every fact learned from mail with them. */
  interStemForgetContact(address: string): Promise<{ forgotten: number }>;
  interStemSetContact(address: string, patch: { name?: string | null; autoDraft?: boolean }): Promise<InterStemStatus>;
  /** A system notification was clicked: open this mail conversation. */
  onOpenMailConversation(listener: (conversationId: string) => void): () => void;
  /** Mail from another person just landed (desktop notification). */
  onInterStemMail(listener: (mail: { conversationId: string; from: string; name?: string; subject?: string }) => void): () => void;
  interStemStatus(): Promise<InterStemStatus>;
  interStemAddAddress(address: string): Promise<InterStemStatus>;
  interStemVerifyAddress(address: string, code: string): Promise<InterStemStatus>;
  interStemCheckLink(address: string): Promise<InterStemStatus>;
  interStemRemoveAddress(address: string): Promise<InterStemStatus>;
  interStemSetUnlisted(unlisted: boolean): Promise<InterStemStatus>;
  interStemContact(op: 'accept' | 'block' | 'unblock' | 'verify' | 'unverify' | 'ackKey', address: string): Promise<InterStemStatus>;
  interStemInvite(address: string): Promise<{ ok: boolean }>;
  onInterStemChanged(listener: () => void): () => void;
  setMailRead(conversationIds: string[], read: boolean): Promise<MailListResult>;
  setMailArchived(conversationIds: string[], archived: boolean): Promise<MailListResult>;
  snoozeMail(conversationIds: string[], until: number | null): Promise<MailListResult>;
  /** Delete a conversation, its items, and its hidden persona threads. */
  deleteMailConversation(conversationId: string): Promise<MailListResult>;
  /** Fired whenever mail changes server-side (a delivery landed, a reply arrived). */
  /** `change` names the conversations a write touched; absent = re-read the whole list. */
  onMailChanged(listener: (change?: MailChange) => void): () => void;
  /** Fired after any persona is saved or deleted, on every connected client. */
  onPersonasChanged(listener: () => void): () => void;

  // People (Manage → People). Mutations return the fresh list.
  listPeople(): Promise<Person[]>;
  /** Create or update a person (upsert by id; accepting a suggestion is a save with status 'active'). */
  savePerson(person: Person): Promise<Person[]>;
  /** Delete a person; a deleted suggestion is not suggested again. */
  deletePerson(id: string): Promise<Person[]>;
  /** The live facts that name this person. */
  personFacts(id: string): Promise<PersonFact[]>;
  /** Ask the model for people named in memory who are not in the list yet. */
  suggestPeople(): Promise<PeopleSuggestResult>;
  /** Fired after any person is saved, deleted or suggested, on every connected client. */
  onPeopleChanged(listener: () => void): () => void;

  listMcpServers(): Promise<McpServerSummary[]>;
  /** Live per-server connection status (keyed by name) from the running app-server. */
  getMcpStatus(): Promise<Record<string, McpServerStatus>>;
  addMcpServer(input: McpServerInput): Promise<McpServerSummary[]>;
  /** The stored definition of one server, secrets masked — what Edit opens with. */
  getMcpServer(name: string): Promise<McpServerDetails>;
  /**
   * Replace how `input.name` is reached — command, args, env, URL, headers,
   * OAuth client — keeping its name, where it runs, whether it is enabled, and
   * any value sent back as MCP_SECRET_MASK. The OAuth token survives when the
   * URL and credentials did not change.
   */
  updateMcpServer(input: McpServerInput): Promise<McpServerSummary[]>;
  removeMcpServer(name: string): Promise<McpServerSummary[]>;
  /** Enable/disable a server without removing it (preserves config + OAuth token). */
  setMcpServerEnabled(name: string, enabled: boolean): Promise<McpServerSummary[]>;
  /**
   * Move one server to a paired desktop, or back to the machine hosting the
   * server with `null`. Only the location changes: the command, the credentials
   * and the OAuth token stay exactly as they were, and the machine it moves TO
   * still approves it there before anything runs.
   */
  setMcpServerLocation(name: string, deviceId: string | null): Promise<McpServerSummary[]>;
  /** Set which apps a server works with; null = match by its name again. */
  setMcpServerApps(name: string, apps: string[] | null): Promise<McpServerSummary[]>;
  /** The MCP servers that cover an app ("Ask about this window" chip). */
  mcpServersForApp(app: string, bundleId: string | null, url?: string | null): Promise<string[]>;
  /** What the window chip offers for the app's official MCP server; null = nothing. */
  mcpWindowSuggestion(app: string, bundleId: string | null, url?: string | null): Promise<WindowMcpSuggestion | null>;
  loginMcpServer(name: string): Promise<McpLoginResult>;
  restartRuntime(): Promise<RuntimeStatus>;
  /** Assistant proposed an MCP change; fired so the UI can show a confirm card. */
  onMcpAdminApproval(listener: (proposal: McpAdminProposal) => void): () => void;
  /** Fired when an MCP approval is answered or expires, on every renderer surface. */
  onMcpAdminApprovalResolved(listener: (payload: ApprovalResolvedPayload) => void): () => void;
  /** Approve/decline an assistant-proposed MCP change by its elicitation id. */
  respondMcpAdminApproval(id: number | string, accept: boolean): Promise<void>;
  /** Fired after an assistant-initiated MCP change is applied + hot-reloaded. */
  onMcpChanged(listener: () => void): () => void;
  /** Live MCP connection-status updates (keyed by server name). */
  onMcpStatus(listener: (status: Record<string, McpServerStatus>) => void): () => void;

  // The MCP servers pinned to THIS computer. Answered by the desktop itself, not
  // by the server (see desktop/local/index.ts): approval is a fact about the
  // machine a server would run on, so these six keep working whatever the
  // machine at the other end of the wire happens to be.
  /** What this machine hosts, what it has approved, and what is waiting. */
  mcpHostState(): Promise<McpHostLocalState>;
  /** Agree to run one pinned server's current spec; the fingerprint is the one shown. */
  approveMcpHostServer(name: string, fingerprint: string): Promise<McpHostLocalState>;
  /** Withdraw agreement to run one pinned server, stopping it. */
  rejectMcpHostServer(name: string): Promise<McpHostLocalState>;
  /** Connect one pinned server now and report what actually happened. */
  testMcpHostServer(name: string): Promise<McpHostLocalState>;
  /** Re-ask the server which servers are pinned here — after moving one. */
  refreshMcpHost(): Promise<McpHostLocalState>;
  /** Fired when a server hosted here settles, fails or is re-synced. */
  onMcpHostChanged(listener: (state: McpHostLocalState) => void): () => void;

  // Whether THIS computer accepts commands from its Stem server (run_command's
  // `device` target). Client-owned for the same reason the mcpHost family is,
  // sharpened: the switch IS the consent, so the channel that flips it exists
  // only on the machine consenting. The server just hears the announcement.
  /** Whether this computer accepts commands. */
  execHostState(): Promise<ExecHostLocalState>;
  /** Whether THIS computer runs coding agents for its server (client-owned). */
  harnessHostState(): Promise<HarnessHostLocalState>;
  /** Flip the local coding-agents consent switch (client-owned). */
  setHarnessHostEnabled(enabled: boolean): Promise<HarnessHostLocalState>;
  /** Flip the switch, persist it here, and tell the server. */
  setExecHostEnabled(enabled: boolean): Promise<ExecHostLocalState>;
  /** Whether THIS Mac lets its server drive the screen (client-owned). */
  computerHostState(): Promise<ComputerHostLocalState>;
  /** Flip the local computer-control consent switch (client-owned). */
  setComputerHostEnabled(enabled: boolean): Promise<ComputerHostLocalState>;
  /** Ask macOS for the grants the helper is missing; answers with the current state. */
  requestComputerAccess(): Promise<ComputerHostLocalState>;
  /** The skill recorder on this Mac (client-owned; see desktop/recorder/). */
  recorderState(): Promise<RecorderState>;
  /** The three grants the recorder needs, read fresh (null off macOS). */
  recorderAccess(): Promise<ComputerAccess | null>;
  /** Start recording for a chat; `draftId` adds another example to that draft. Rejects with the reason. */
  startRecording(threadId: string, draftId?: string | null): Promise<RecorderState>;
  stopRecording(): Promise<RecorderState>;
  pauseRecording(): Promise<RecorderState>;
  cancelRecording(): Promise<RecorderState>;
  onRecorderState(listener: (state: RecorderState) => void): () => void;
  /** ⌃⌥R with nothing recording: open the Record sheet in the current chat. */
  onRecorderOpenSheet(listener: () => void): () => void;
  /** Dictation on this Mac's microphone (client-owned; see desktop/dictation.ts). */
  dictationLanguages(): Promise<DictationLanguages>;
  /** Starts listening (null locale = the Mac's language). Rejects with the reason. */
  /** `model`: which Whisper model listens off a Mac (a Mac ignores it). */
  startDictation(locale: string | null, model?: 'fast' | 'accurate'): Promise<{ session: number; locale: string }>;
  /** Stops and answers with everything heard. */
  stopDictation(): Promise<string>;
  cancelDictation(): Promise<void>;
  onDictationUpdate(listener: (update: DictationUpdate) => void): () => void;
  /** The recording drafts of a chat, oldest first. */
  recordingDrafts(threadId: string): Promise<RecordingDraft[]>;
  /** Save a draft as a skill, optionally as edited on the card. */
  saveRecordingDraft(draftId: string, edited?: { name: string; description: string; body: string } | null): Promise<RecordingSaveResult>;
  discardRecordingDraft(draftId: string): Promise<RecordingDraft | null>;
  /** Answer the draft's questions; the draft is rewritten with them. */
  answerRecordingDraft(draftId: string, answers: { question: string; answer: string }[]): Promise<RecordingDraft | null>;
  /** "Update the skill from this run": rewrite the draft from its practice run in the chat. */
  updateDraftFromPractice(draftId: string): Promise<RecordingDraft | null>;
  /** What went wrong when the person took over a practice run (both optional). */
  notePracticeTakeover(draftId: string, why: 'stuck' | 'unwanted' | 'other' | null, note: string | null): Promise<RecordingDraft | null>;
  /** A draft changed (written, rewritten, saved, discarded). */
  onRecordingDraft(listener: (draft: RecordingDraft) => void): () => void;
  /** Whether THIS Mac lets its server drive its browser (client-owned). */
  browserHostState(): Promise<BrowserHostLocalState>;
  /** Flip the local browser-control consent switch (client-owned). */
  setBrowserHostEnabled(enabled: boolean): Promise<BrowserHostLocalState>;
  /** Pick the browser Stem drives on this Mac (BrowserInfo.id). */
  chooseBrowser(id: string): Promise<BrowserHostLocalState>;
  /** Name a browser profile ("Work"); an empty name drops it back to the default. */
  renameBrowser(id: string, name: string): Promise<BrowserHostLocalState>;
  /** Forget a browser profile that is not connected (its extension was removed). */
  forgetBrowser(id: string): Promise<BrowserHostLocalState>;
  /** Copy the extension and register it with the installed browsers; answers with the new state. */
  setUpBrowserControl(): Promise<BrowserHostLocalState>;
  /** Open a browser's extensions page (or Finder at the extension folder when that fails). */
  openBrowserExtensionsPage(browserId?: string): Promise<void>;

  getMemorySettings(): Promise<MemorySettings>;
  setMemoryEnabled(enabled: boolean): Promise<MemorySettings>;
  readMemory(): Promise<MemoryContents>;
  /** Durable facts injected on `threadId`'s last turn, or null if none recorded. */
  getActiveFacts(threadId: string | null): Promise<ActiveFacts | null>;
  /** Facts that WOULD be injected for `text` right now (draft preview; no side effects). */
  previewFacts(text: string): Promise<ActiveFacts>;
  /** Save a composer quick note as a durable explicit fact — instant, no chat turn.
   *  A background pass canonicalizes + reconciles it when the model is reachable.
   *  Image attachments are stored with the fact and described into its text by
   *  that same pass; `text` may be empty when an image is attached. */
  addMemoryNote(text: string, attachments?: TurnAttachment[]): Promise<MemoryNoteResult>;
  /** Delete one durable fact; returns the refreshed memory list. */
  forgetMemory(id: number): Promise<MemoryContents>;
  setFactPinned(id: number, pinned: boolean): Promise<MemoryContents>;
  confirmFact(id: number): Promise<MemoryContents>;
  getFactDetails(id: number): Promise<FactDetails | null>;
  resolveMemoryConflict(id: number, resolution: ManualConflictResolution): Promise<MemoryContents>;
  restoreSupersededFact(id: number): Promise<MemoryContents>;
  getMemoryConflicts(): Promise<MemoryConflict[]>;
  /** Conflicts the background adjudicator resolved, newest first. */
  getAutoResolvedConflicts(): Promise<AutoResolvedConflict[]>;
  getMemoryRebuildStatus(): Promise<MemoryRebuildStatus>;
  startMemoryRebuild(): Promise<MemoryRebuildStatus>;
  pauseMemoryRebuild(): Promise<MemoryRebuildStatus>;
  resumeMemoryRebuild(): Promise<MemoryRebuildStatus>;
  /** Fired after each rebuild step persists progress — the panel never polls. */
  onMemoryRebuildStatus(listener: (status: MemoryRebuildStatus) => void): () => void;
  /** Wipe durable facts (Level 1); keeps episodic + toggle. Returns the empty fact list. */
  resetFactsMemory(): Promise<MemoryContents>;
  /** Wipe the episodic store (Level 2); keeps facts + toggle. Returns refreshed stats. */
  resetEpisodicMemory(): Promise<EpisodicStats>;
  /** Run a consolidation pass now (merge/correct/drop duplicates + stale facts). */
  consolidateMemory(): Promise<MemoryConsolidateResult>;
  getUserProfile(): Promise<UserProfile>;
  /** Save the user's own wording; empty clears it and the next pass writes a fresh one. */
  saveUserProfile(text: string): Promise<UserProfile>;
  setUserProfileEnabled(enabled: boolean): Promise<UserProfile>;
  /** Start over from the facts and recent messages (drops hand edits). */
  rewriteUserProfile(): Promise<UserProfileRewriteResult>;
  /** Fired when the background pass rewrites the summary. */
  onUserProfileChanged(listener: () => void): () => void;
  /** Start the deep check of every chat fact; its findings arrive as a mail. */
  startMemoryCheck(): Promise<MemoryCheckJob>;
  memoryCheckJob(): Promise<MemoryCheckJob>;
  /** Live status of a memory check's changes (the FactChange cards). */
  memoryCheckState(checkId: string): Promise<MemoryCheckChangeState[]>;
  actOnMemoryCheckChange(checkId: string, changeId: string, action: MemoryCheckAction): Promise<MemoryCheckChangeState[]>;
  onMemoryCheckChanged(listener: (checkId: string) => void): () => void;
  /** Episodic-store metadata for the Memory → Recall sub-tab (count + size only). */
  getEpisodicStats(): Promise<EpisodicStats>;
  /** Rolling thread summaries (Level 1.5) for the Memory → Recall sub-tab. */
  getThreadSummaries(): Promise<ThreadSummary[]>;
  /** Delete one thread summary; returns the refreshed list. */
  deleteThreadSummary(id: number): Promise<ThreadSummary[]>;
  /** Set the episodic-store size cap (bytes; 0 = unlimited); returns refreshed settings. */
  setEpisodicLimit(bytes: number): Promise<MemorySettings>;
  /** Set the auto-tidy-up fact threshold (0 = manual only); returns refreshed settings. */
  setTidyThreshold(n: number): Promise<MemorySettings>;
  /** Cap on relevance-ranked facts injected per turn (pinned facts are extra). */
  setMaxRelevantFacts(n: number): Promise<MemorySettings>;

  // Chats + folders. Folder mutations return the fresh list (like addMcpServer);
  // chat rename/delete return void and the renderer re-fetches.
  listChats(): Promise<ChatListResult>;
  /** Same-language (no-LLM) full-text search — instant; shown first by the renderer. */
  searchChatsFast(query: string): Promise<ChatSearchHit[]>;
  /** Cross-language (Slovak/English) search — expands the query, then matches. */
  searchChats(query: string): Promise<ChatSearchHit[]>;
  openChat(threadId: string): Promise<ChatHistory>;
  /** Refresh a transcript without opening/prewarming its backend session. */
  readChatHistory(threadId: string): Promise<ChatHistory>;
  /**
   * This machine's cached copy of a transcript (remote installs only), flagged
   * `offline`, or null. Answered locally without touching the network, so a
   * chat opens at once and the server's answer replaces it when it lands.
   */
  cachedChat?(threadId: string): Promise<ChatHistory | null>;
  /** One image a thread holds (see GeneratedImageRef), as a data URL; null when gone. */
  getChatImage(threadId: string, imageId: string): Promise<{ dataUrl: string; mime: string } | null>;
  /** One sound a thread holds (see ChatAudioRef), as a data URL; null when gone. */
  getChatAudio(threadId: string, audioId: string): Promise<{ dataUrl: string; mime: string } | null>;
  /** Desktop only: write an image (data URL) straight into Downloads; answers the path. */
  saveImageToDownloads(dataUrl: string, name: string): Promise<string>;
  /** Desktop only: write a sound (data URL) straight into Downloads; answers the path. */
  saveAudioToDownloads(dataUrl: string, name: string): Promise<string>;
  /** Desktop only: put an image (data URL) on the clipboard. */
  copyImage(dataUrl: string): Promise<void>;
  /** Drop the given turn and every later turn from the thread (retry/edit re-run). */
  rollbackToTurn(threadId: string, turnId: string): Promise<void>;
  /** Branch the thread into a new chat, trimmed to end at the given turn. */
  forkThread(threadId: string, turnId: string): Promise<{ threadId: string }>;
  compactChat(threadId: string, instructions?: string): Promise<CompactChatResult>;
  /** The chat's pinboard, in board order. Each mutator answers with the fresh list. */
  /** Voice chat: answer this WebRTC offer with OpenAI's (server/ipc/voice.ts). Throws with the refusal. */
  voiceConnect(offerSdp: string): Promise<{ sdp: string }>;
  /** Voice chat: is a call still allowed (switch, sign-in, plan usage left)? Polled during a call. */
  voiceCheck(): Promise<VoiceAllowance>;
  /** The ChatGPT subscription's 5-hour and weekly usage windows (Settings → Models). */
  chatgptPlanUsage(): Promise<PlanUsage>;
  listPins(threadId: string): Promise<ChatPin[]>;
  addPin(threadId: string, input: ChatPinInput): Promise<ChatPin[]>;
  updatePin(threadId: string, pinId: string, patch: ChatPinPatch): Promise<ChatPin[]>;
  removePin(threadId: string, pinId: string): Promise<ChatPin[]>;
  /** Put the chat's pins in this order (every id of the chat, once). */
  reorderPins(threadId: string, pinIds: string[]): Promise<ChatPin[]>;
  /** Public share links (docs/public-share-design.md). */
  shareStatus(): Promise<ShareStatus>;
  /** The snapshot exactly as it would be published, for the dialog's preview. */
  previewShare(source: ShareSource, opts?: ShareOptions): Promise<SharePreview>;
  createShare(source: ShareSource, opts?: ShareOptions): Promise<SharedLink>;
  listShares(): Promise<SharedLink[]>;
  /** Take a link down; answers the remaining links. */
  revokeShare(id: string): Promise<SharedLink[]>;
  /** A chat's pins changed — on another client, or a label just written. Refetch that chat. */
  onPinsChanged(listener: (payload: { threadId: string }) => void): () => void;
  renameChat(threadId: string, name: string): Promise<void>;
  deleteChat(threadId: string): Promise<void>;
  /** `settings` (name aside) is the folder settings dialog's answer; absent = a plain folder. */
  createFolder(name: string, parentId: string | null, settings?: Omit<FolderSettings, 'name'>): Promise<ChatListResult>;
  renameFolder(folderId: string, name: string): Promise<ChatListResult>;
  updateFolder(folderId: string, settings: FolderSettings): Promise<ChatListResult>;
  /**
   * Let an auto-filing folder take older chats too: every chat at root that has
   * sat idle for a day is looked at once more, in the background.
   */
  includeOldChats(folderId: string): Promise<ChatListResult>;
  deleteFolder(folderId: string): Promise<ChatListResult>;
  moveFolder(folderId: string, parentId: string | null): Promise<ChatListResult>;
  setChatFolder(threadId: string, folderId: string | null): Promise<ChatListResult>;
  /** Switch an existing chat between MDX and plain Markdown; its next turn runs on a worker of that kind. */
  setChatFormat(threadId: string, format: ChatFormat): Promise<ChatListResult>;
  /** Mark every listed chat plain Markdown: the one-time carry-over of a pre-0.6.0 Markdown setting. */
  adoptPlainFormat(): Promise<ChatListResult>;
  /** A cited site's favicon as a data URL (fetched by the server), or null. */
  sourceFavicon(host: string): Promise<string | null>;
  /**
   * A web picture a reply in the thread links to, as a data URL fetched by the
   * server, or null (refused: only URLs that reached the chat from a tool's
   * output or the user, never ones a model wrote; or the fetch failed).
   */
  getRemoteImage(threadId: string, url: string): Promise<string | null>;

  // Inbox: read/archive/snooze state for the Chats panel's Inbox mode. Every
  // mutator takes a list of thread ids so a bulk selection is the same call as a
  // single row, and returns the fresh list the way the folder mutators do.
  setInboxArchived(threadIds: string[], archived: boolean): Promise<ChatListResult>;
  /** Snooze until an epoch-ms instant, or pass null to wake the threads now. */
  snoozeChats(threadIds: string[], until: number | null): Promise<ChatListResult>;
  setInboxRead(threadIds: string[], read: boolean): Promise<ChatListResult>;
  markInboxAllRead(): Promise<ChatListResult>;
  /**
   * Write (or rewrite) one thread's subject from its first message, right now —
   * the "Write a subject" row action. New threads get one on their own; this is
   * how a chat that predates the setting, or one whose subject missed the point,
   * gets a fresh one. Resolves once the model has answered and the list is settled.
   */
  writeChatSubject(threadId: string): Promise<ChatListResult>;
  /**
   * The chat list changed underneath the renderer — today, a subject that a
   * background model call has just finished writing. Payload-free on purpose:
   * the answer is always "call listChats again".
   */
  onChatsChanged(listener: () => void): () => void;
  /**
   * A read that was answered from the offline cache (stale-while-revalidate on
   * a remote install — see proxy.ts) has its wire answer now, and it differs
   * from what was served. Carries the fresh answer so the renderer can adopt it
   * without another round trip. `channel` is the RPC channel the stale answer
   * went out on (`chats:list` | `settings:get`).
   */
  onCacheFresh(listener: (payload: { channel: string; result: unknown }) => void): () => void;
  /**
   * The event stream came back after a gap the server could no longer replay, so
   * nothing this window is showing can be assumed current. Payload-free for the
   * same reason as onChatsChanged: the answer is always "ask again".
   */
  onResync(listener: () => void): () => void;
  /**
   * Which turns the server has running, as of the moment the event stream
   * connected. The whole truth, not an addition to it — a thread that is not in
   * the list finished while this window was not listening, and the only way to
   * learn that is to be told.
   */
  onLiveTurns(listener: (turns: LiveTurn[]) => void): () => void;
  /**
   * Whether the server is answering, right now. Asked on mount because the first
   * answer can predate this window; see {@link onConnectionChanged}.
   */
  connectionState(): Promise<ConnectionState>;
  /**
   * The server started or stopped answering. Together with the initial
   * {@link connectionState} this is what raises the offline banner, disables the
   * composer, and turns the memory / skills / search empty states into
   * "unavailable".
   */
  onConnectionChanged(listener: (reachable: boolean) => void): () => void;

  // Application menu.
  /** A command picked from the menu bar (or its key, when nothing on the page took it). */
  onMenuCommand(listener: (command: MenuCommand) => void): () => void;
  /**
   * The chats the Window menu lists under ⌘1–9, as parallel id/title arrays, top
   * row first. Empty whenever the numbers are not live on screen.
   */
  setMenuChats(threadIds: string[], titles: string[]): Promise<void>;

  // App settings + Quick Chat overlay.
  getSettings(): Promise<AppSettings>;
  updateQuickChat(patch: Partial<QuickChatSettings>): Promise<AppSettings>;
  /** Is the configured summon key actually live? (See QuickChatShortcutStatus.) */
  getQuickChatShortcutStatus(): Promise<QuickChatShortcutStatus>;
  /** Enable/disable web search per context, or repoint its backend. */
  updateWebSearch(patch: Partial<WebSearchSettings>): Promise<AppSettings>;
  /** Set the main-composer Escape-to-retract behavior. */
  updateEscapeAction(action: EscapeAction): Promise<AppSettings>;
  /**
   * Release notes for this build, plus which sections the user hasn't seen. Has
   * side effects in main (see releaseNotesSnapshot) — call it once on startup and
   * when the About block mounts, not on a timer.
   */
  getReleaseNotes(): Promise<ReleaseNotesSnapshot>;
  /** Record this build's notes as read (called when the popup is dismissed). */
  markReleaseNotesSeen(): Promise<void>;
  /** Turn the after-update popup on or off. */
  updateReleaseNotesSettings(patch: Partial<ReleaseNotesSettings>): Promise<AppSettings>;
  /** Where the updater stands right now — asked on mount, then pushed. */
  getUpdateStatus(): Promise<UpdateStatus>;
  /** Look for a new release now. Resolves with where things stand afterwards. */
  checkForUpdates(): Promise<UpdateStatus>;
  /**
   * Act on a found update: restart into the downloaded build (`auto`), or open
   * the release page to get it (`manual`). A no-op unless one is waiting.
   */
  installUpdate(): Promise<void>;
  /** Turn the automatic check on or off. */
  updateUpdatesSettings(patch: Partial<UpdatesSettings>): Promise<AppSettings>;
  /** The updater moved — checking, found something, finished a download, failed. */
  onUpdateStatus(listener: (status: UpdateStatus) => void): () => void;

  // Theme: which look this machine renders with. All client-owned — the choice
  // and the theme files both live on this machine (see desktop/themes.ts).
  /** The stored choice plus the custom theme it names — asked once on boot. */
  getThemeState(): Promise<ThemeState>;
  /** Every theme: the ones shipped with the app, then this machine's themes folder, re-read from disk. */
  listThemes(): Promise<CustomTheme[]>;
  /** Pick a theme. An empty patch re-reads the selected theme's file and re-pushes. */
  updateThemeSettings(patch: Partial<ThemeSettings>): Promise<AppSettings>;
  /** Open the themes folder in the file manager, creating it (and an example) first. */
  revealThemesFolder(): Promise<void>;
  /**
   * The theme changed — pushed to every window so all three repaint together.
   * Also fires when a file in the themes folder is added, edited or removed, so
   * a picker re-lists on it.
   */
  onThemeChanged(listener: (state: ThemeState) => void): () => void;
  // Devices: which clients may reach the server, and how a new one is admitted.
  /** Every registered device plus any pairing code still outstanding. */
  listDevices(): Promise<DevicesSnapshot>;
  serverUpgradeStatus(): Promise<ServerUpgradeStatus>;
  startServerUpgrade(): Promise<ServerUpgradeStatus>;
  setServerAutoUpgrade(auto: boolean): Promise<ServerUpgradeStatus>;
  onServerUpgradeChanged(listener: (status: ServerUpgradeStatus) => void): () => void;
  /** Remove a device's credential and cut any event stream it has open. */
  revokeDevice(id: string): Promise<DevicesSnapshot>;
  /** Mint a one-shot pairing code for a device that will be called `label`. */
  createPairingCode(label: string): Promise<PairingCodeInfo>;
  /** This client's own identity and connection — answered without the wire. */
  clientInfo(): Promise<ClientInfo>;
  /**
   * Point this client at `url`, spending `code` to get a credential for it.
   * Takes effect on the next launch: the event stream, the bound channel list and
   * every cached surface hang off the connection made at startup, so there is
   * nothing honest to do with a new address until Stem restarts.
   */
  pairWithServer(url: string, code: string): Promise<ClientInfo>;
  /** Forget the configured server (and its credential) and go back to the built-in one. */
  useBuiltInServer(): Promise<ClientInfo>;
  /**
   * Write this Stem — chats, memory, skills, settings, connected tools — to one
   * archive, with saved tool credentials re-wrapped so `passphrase` opens them
   * wherever it lands. Opens a save dialog; resolves null if that is cancelled.
   * Refuses when the server is somewhere else, because then its state is too.
   */
  exportState(passphrase: string): Promise<StateExportReport | null>;

  /** Set the model used for memory distillation/tidy-up ({ model: null } = default). */
  updateMemorySettings(patch: Partial<MemoryModelSettings>): Promise<AppSettings>;
  updateSkillsSettings(patch: Partial<SkillsSettings>): Promise<AppSettings>;
  /** Patch the Chats panel settings (subject mode/model, Inbox preview lines). */
  updateChatsSettings(patch: Partial<ChatsSettings>): Promise<AppSettings>;
  /** Patch the scheduled-task settings (how loudly a run's notify_user arrives). */
  updateTasksSettings(patch: Partial<TasksSettings>): Promise<AppSettings>;
  /** Patch the mail settings (the inter-persona exchange cap). */
  updateMailSettings(patch: Partial<MailSettings>): Promise<AppSettings>;
  /** The model you chat with, and the fallback every background role inherits. */
  updateDefaults(patch: Partial<DefaultsSettings>): Promise<AppSettings>;
  /** Patch the standing custom instructions (e.g. { main } or { quickChat }). */
  updateCustomInstructions(patch: Partial<CustomInstructionsSettings>): Promise<AppSettings>;
  /** Assistant proposed a custom-instructions change; fired so the UI can show a card. */
  onInstructionsApproval(listener: (proposal: InstructionsProposal) => void): () => void;
  /** Fired when an instructions approval is answered or expires. */
  onInstructionsApprovalResolved(listener: (payload: ApprovalResolvedPayload) => void): () => void;
  /**
   * Apply/cancel an assistant-proposed custom-instructions change. On accept, main
   * writes `{ [surface]: text }` (the card's final full text) before releasing the tool.
   */
  respondInstructionsApproval(
    id: number | string,
    accept: boolean,
    surface: 'main' | 'quickChat',
    text: string
  ): Promise<void>;
  /** Stem wants to save a skill and the mode is `ask`; fired so the UI can show a card. */
  onSkillApproval(listener: (proposal: SkillProposal) => void): () => void;
  /** Fired when a skill approval is answered or expires. */
  onSkillApprovalResolved(listener: (payload: ApprovalResolvedPayload) => void): () => void;
  /**
   * Apply/cancel a proposed skill. On accept, main writes the card's final text
   * (the user may have edited it) through the same validator every other path
   * uses, then releases the tool.
   */
  respondSkillApproval(
    id: number | string,
    accept: boolean,
    skill: { name: string; description: string; body: string }
  ): Promise<void>;
  /** Patch the command-execution policy (enable switch, judge model, allowlist). */
  updateExecSettings(patch: Partial<ExecSettings>): Promise<AppSettings>;
  updateHarnessSettings(patch: Partial<HarnessSettings>): Promise<AppSettings>;
  /** Patch whether plain chats get coding agents / computer control, and where they run. */
  updateChatFeatureSettings(patch: Partial<ChatFeatureSettings>): Promise<AppSettings>;
  /**
   * The models the coding agent offers, probed live from the host that would
   * run it — an available paired computer that runs coding agents, else this
   * server. `host` forces a specific one ('server' or a device id/name); absent
   * auto-picks. Feeds the model picker in the persona editor.
   */
  listHarnessModels(input?: { agent?: string; host?: string }): Promise<HarnessModelsResult>;
  /** A command needs the user's decision; fired so the UI can show the exec approval card. */
  onExecApproval(listener: (request: ExecApprovalRequest) => void): () => void;
  /** Fired when an exec approval is answered or expires. */
  onExecApprovalResolved(listener: (payload: ApprovalResolvedPayload) => void): () => void;
  /** Fired when a queued exec approval reaches the head and its deadline is set. */
  onExecApprovalArmed(listener: (payload: ExecApprovalArmed) => void): () => void;
  /**
   * Answer a pending exec approval ("Allow once" / "Always allow prefix" / "Deny").
   * False means the answer arrived too late — the card had already expired and the
   * tool call was released without it, which the user has to be told rather than
   * left to assume their click landed.
   */
  respondExecApproval(id: string, decision: ExecDecision): Promise<boolean>;
  /** A coding agent escalated a tool call; fired so the UI can show the harness card. */
  onHarnessApproval(listener: (request: HarnessApprovalRequest) => void): () => void;
  /** Fired when a harness approval is answered or expires. */
  onHarnessApprovalResolved(listener: (payload: ApprovalResolvedPayload) => void): () => void;
  /** Fired when a queued harness approval reaches the head and its deadline is set. */
  onHarnessApprovalArmed(listener: (payload: HarnessApprovalArmed) => void): () => void;
  /**
   * Answer a pending harness card with one of ITS options. Same lateness
   * contract as {@link respondExecApproval}: false means the card was already
   * gone and the harness turn moved on without this answer.
   */
  respondHarnessApproval(id: string, optionId: string): Promise<boolean>;
  /** Live detail updates for running coding_agent calls (the in-thread row). */
  onHarnessProgress(listener: (update: HarnessProgress) => void): () => void;
  /**
   * What the machine that RUNS commands is: its OS, and (on Windows) the Git
   * Bash it found. Answered by the server, which may be another computer —
   * `window.stem.platform` is this client's OS and says nothing about it.
   */
  execHostShellInfo(): Promise<ExecHostShellInfo>;
  /**
   * Copy model weights into the cache from a folder on the SERVER's disk (the
   * machine that runs the models). Returns what was imported, or why not.
   */
  importModels(dir: string): Promise<ImportModelResult>;
  /**
   * Copy in a model Stem has no catalog entry for, from `dir` on the server's
   * disk, and record the description the import dialog assembled. Does not
   * switch the active model — the new entry simply joins the list.
   */
  importCustomModel(
    dir: string,
    stage: 'embed' | 'rerank',
    model: CustomEmbedModel | CustomRerankModel
  ): Promise<CustomModelResult>;
  /** Save edits to an imported model's description (its files are already in place). */
  saveCustomModel(
    stage: 'embed' | 'rerank',
    model: CustomEmbedModel | CustomRerankModel
  ): Promise<CustomModelResult>;
  /** Drop an imported model's entry. Refuses while it is the selected model; its files stay on disk. */
  removeCustomModel(stage: 'embed' | 'rerank', id: string): Promise<CustomModelResult>;
  /** What each chat's shell commands have left on disk, biggest first. */
  getScratchUsage(): Promise<ScratchUsageRow[]>;
  /** Empty one chat's scratch folder (or the unfiled pile); the chat itself stays. */
  clearScratch(key: string): Promise<void>;
  /** Update the embeddings/reranker retrieval endpoints (deep-merged per stage). */
  updateRetrievalSettings(patch: PartialRetrievalSettings): Promise<AppSettings>;
  /** Live-probe a retrieval stage's model with the current settings (Settings "Test" button). */
  testRetrievalEndpoint(stage: RetrievalStage): Promise<RetrievalTestResult>;
  /** Everything the toolbar activity indicator shows: in-flight runs plus recent history. */
  getActivity(): Promise<ActivitySnapshot>;
  /** Fired whenever a background pass starts, progresses or finishes. */
  onActivity(listener: (snapshot: ActivitySnapshot) => void): () => void;
  /** Panel opened — clear the sticky "something failed" marker on the icon. */
  markActivitySeen(): Promise<void>;
  /** Current local embedding worker state (download/load/ready) for the Manage panel. */
  getLocalEmbedStatus(): Promise<LocalEmbedStatus>;
  /** Fired whenever the local embedding worker's status changes (incl. download progress). */
  onLocalEmbedStatus(listener: (status: LocalEmbedStatus) => void): () => void;
  /** Current local reranker model state (download/load/ready) for the Manage panel. */
  getLocalRerankStatus(): Promise<LocalRerankStatus>;
  /** Fired whenever the local reranker model's status changes (incl. download progress). */
  onLocalRerankStatus(listener: (status: LocalRerankStatus) => void): () => void;
  getFactRerankStatus(): Promise<FactRerankStatus>;
  onFactRerankStatus(listener: (status: FactRerankStatus) => void): () => void;
  /** Overlay → main: run a prompt in the overlay's own thread (main hides the
   *  overlay + raises the HUD, pre-creating a thread for a fresh session). */
  runQuickChat(prompt: QuickChatPrompt): Promise<StartTurnResult>;
  /** Overlay → main: forget the current overlay thread so the next prompt is fresh. */
  /** Forget the panel's thread. A window panel answers with a fresh capture of its window (`window: null`
   *  once it has closed); null when there is nothing new to say, and the panel keeps the window it has. */
  newQuickChatThread(): Promise<{ window: QuickChatWindow | null } | null>;
  /** Overlay → main: hand the conversation off to the main window. */
  handoffQuickChat(payload: QuickChatHandoff): Promise<void>;
  /** Overlay: main requests an atomic snapshot before changing event ownership. */
  onQuickChatHandoffRequest(listener: (request: QuickChatHandoffRequest) => void): () => void;
  /** Overlay → main: answer an atomic implicit-handoff snapshot request. */
  respondQuickChatHandoffRequest(id: string, payload: QuickChatHandoff): void;
  /** Re-summon the overlay (same path as the global shortcut); used by the HUD. */
  revealQuickChat(): Promise<void>;
  /** Raise the main window; used by the follow-me HUD pill (reveal === 'main'). */
  revealMain(): Promise<void>;
  /** Hide the overlay (Escape from within it). */
  hideQuickChat(): Promise<void>;
  /** Overlay: open System Settings at the Privacy pane the window chip is missing. */
  openQuickChatPrivacy(which: 'screen' | 'accessibility'): Promise<void>;
  /** The window chip's Connect / Set up: put Quick Chat away and open the main window's panel there. */
  openManageFromQuickChat(tab: ManageTabId, intent?: ManageIntent): Promise<void>;
  /** Shrink the visible overlay to the compact bar (its session just emptied). */
  /** `chip`: the bar is showing an "Ask about this window" chip. */
  compactQuickChat(chip?: boolean): Promise<void>;
  /** Window panel: a new tab with a fresh capture of the same window. */
  newQuickChatTab(): Promise<void>;
  /** Window panel: bring another of this window's tabs forward. */
  switchQuickChatTab(id: string): Promise<void>;
  /** Window panel: close a tab. The tab itself stops its answer first (see onQuickChatCloseTab). */
  closeQuickChatTab(id: string): Promise<void>;
  /** Window panel: the tab list changed. */
  onQuickChatTabs(listener: (tabs: QuickChatTabs) => void): () => void;
  /** Window panel: shrink to a small pill beside its window (⌘M). */
  minimizeQuickChat(): Promise<void>;
  /** Window panel: grow the pill back to the full panel. */
  expandQuickChat(): Promise<void>;
  /** Window panel: it became a pill (with what the pill shows), or the full panel again (null). */
  onQuickChatMini(listener: (mini: QuickChatMini | null) => void): () => void;
  /** Window panel: this tab is being closed; stop its answer, then call closeQuickChatTab(own id). */
  onQuickChatCloseTab(listener: (request: { id: string }) => void): () => void;
  /** Overlay: fired each time the overlay is summoned; `reset` => fresh session. */
  onQuickChatFocus(listener: (focus: QuickChatFocus) => void): () => void;
  /** HUD: fired with the current one-line status while the overlay is hidden. */
  onQuickChatStatus(listener: (status: QuickChatStatus) => void): () => void;
  /** Main window: fired when the overlay hands a conversation off to adopt it. */
  onQuickChatAdopt(listener: (payload: QuickChatAdopt) => void): () => void;
  /** Main window: fired when a quickchat thread is created (optimistic sidebar row). */
  onQuickChatSessionStarted(listener: (payload: QuickChatSessionStarted) => void): () => void;
  /** HUD window only: play the bundled finish chime (used where there's no system sound to spawn). */
  onHudPlayChime(listener: () => void): () => void;
}

/** One change a memory check made or proposes: applied, undone, proposed, or kept as is (dismissed). */
/** 'removed': the fact is gone (its folder was disconnected, or it was deleted); read-only. 'ended': retired as no longer current. */
export type MemoryCheckChangeStatus = 'applied' | 'undone' | 'proposed' | 'dismissed' | 'removed' | 'ended';
/** 'end': retire a proposal because it was true and stopped (the card then reads Ended). */
export type MemoryCheckAction = 'undo' | 'redo' | 'apply' | 'dismiss' | 'reopen' | 'end';
export interface MemoryCheckChangeState {
  id: string;
  status: MemoryCheckChangeStatus;
}
/** The deep check's run, as the Memory tab shows it. */
export interface MemoryCheckJob {
  running: boolean;
  startedAt?: number;
  finishedAt?: number;
  /** Groups of facts read so far, of total. */
  done?: number;
  total?: number;
  /** The mail thread the finished check wrote to. */
  conversationId?: string;
  error?: string;
  /**
   * The newest finished check, read back from the store — so the Memory tab can
   * say what it found after a restart, and how much of it still waits on you.
   */
  last?: MemoryCheckSummary;
}

export interface MemoryCheckSummary {
  startedAt: number;
  conversationId?: string;
  factCount: number;
  /** Changes applied by the check itself (each has Undo in the mail). */
  fixed: number;
  /** Proposals still waiting for Retire / Keep. */
  openProposals: number;
  questions: number;
  openQuestions: number;
}

/**
 * Where a server's own upgrade stands, as Settings → Server shows it. The
 * server knows its version; clients report theirs (serverUpgrade:status), and
 * the newest one is the target. The upgrade itself is done by the updater
 * sidecar in docker-compose.yml — see src/server/upgrade.ts.
 */
export interface ServerUpgradeStatus {
  serverVersion: string;
  /** Newest version any client has reported since this server started, or null. */
  newestClient: string | null;
  /**
   * absent: no updater beside this server (desktop, or a compose file without
   *   the sidecar) — upgrading is the operator's job.
   * source: the image was built from source, not pulled from a release; the
   *   updater stays out of the way so a pull never replaces local work.
   * ready / working / failed: the updater is there and is idle, busy, or failed
   *   last time.
   */
  updater: 'absent' | 'source' | 'ready' | 'working' | 'failed';
  /** The version being installed (working) or that failed (failed). */
  target: string | null;
  /** What the updater is doing, or why it failed, in its own words. */
  detail: string | null;
  /** Whether the server upgrades itself when a newer client shows up. */
  auto: boolean;
}
