import type { HistoricalWorkRun } from '../mail/work-history';
import type { EventEmitter } from 'node:events';
import type {
  BrowserAction,
  ComputerAction,
  DeviceBrowserResult,
  DeviceComputerResult,
  ChatMessage,
  ChatSummary,
  CompactChatResult,
  GeneratedImageRef,
  McpAdminProposal,
  McpLoginResult,
  ModelSummary,
  RuntimeStatus,
  ScheduleTaskRequest,
  UpdateTaskRequest,
  ScheduledTask,
  StartTurnInput,
  ChatFormat,
  StartTurnResult,
} from '../../shared/types';
import type { SkillBridge } from '../skills/bridge';
import type { JudgeContext } from '../exec/judge-context';

/**
 * The seam the backend uses to reach the scheduled-tasks subsystem (which lives in
 * main, not the backend). The assistant's `schedule_task` / `notify_user` tools run
 * inside the pi process; PiRuntime intercepts them and routes here, supplying the
 * authoritative current threadId. A backend with no scheduler can leave it unset.
 */
/**
 * Opaque token identifying a held approval round-trip (emitted with the
 * approval-request event, passed back on resolve). Backends choose the
 * representation — an id is only ever compared, never interpreted.
 */
export type ApprovalId = number | string;

/** One run_command request as it leaves the backend for the main-process ExecService. */
export interface ExecRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /**
   * The paired computer the command should run on — a device label or id, as
   * the assistant heard it. Absent = the machine Stem runs on. Resolution,
   * policy and routing all happen in the ExecService; the tool passes the name
   * through verbatim.
   */
  device?: string;
  /**
   * The paired computer id this turn may drive with the `computer` tool — its
   * persona's computer pin, or a plain chat's fixed Mac from Settings →
   * Features (null/absent = none). A GUI-scripting command aimed at a computer
   * that SOME persona is pinned to, from a turn that may not drive it, is
   * refused with a hand-off — the pinned persona owns that computer's GUI.
   */
  personaComputerDevice?: string | null;
  /** A plain chat whose computer control lets the model name any Mac: no hand-off. */
  computerAnyDevice?: boolean;
  /** The originating conversation (null when no turn is live — shouldn't happen in practice). */
  threadId: string | null;
  /** The live turn: a short reply earns one early approval card per turn (ExecService). */
  turnId?: string;
  /** True for autonomous scheduled runs — manual approvals are rejected there. */
  isScheduled: boolean;
  /**
   * The user message that started the current turn. Context for the safety judge,
   * which classifies the command relative to what the user actually asked for.
   */
  userText?: string;
  /**
   * The user's own words and the agent's earlier commands in this chat or mail
   * conversation (exec/judge-context.ts): what the judge reads besides the
   * command. Never agent prose — see judge-context.ts for why.
   */
  judgeContext?: JudgeContext;
  /**
   * The live chat's `provider/model` id when known. It is what the safety judge
   * runs on when neither it nor the shared background model is pinned — a
   * provider this chat is demonstrably signed in to.
   */
  currentModel?: string | null;
}

/** What the ExecService answers a run_command round-trip with. */
export type ExecBridgeResult =
  | {
      ok: true;
      text: string;
      /**
       * The agent's last message alone, verbatim — only when its turn ended
       * normally. A code persona's mail turn ends on it (see coding_agent).
       */
      reply?: string;
    }
  | {
      ok: false;
      error: string;
      /** Stem's safety check refused it (not a failure to run): counts toward escalation. */
      blocked?: true;
      /**
       * An unattended run reached the escalation point: the runtime ends the turn
       * and the mail router or scheduler parks it for the user's Allow/Deny.
       */
      park?: ParkRequest;
    };

/** What a parked run asks the user to approve. */
export interface ParkRequest {
  kind: 'exec' | 'harness';
  command: string;
  cwd?: string;
  deviceId?: string;
  deviceLabel?: string;
  /** Why the safety check would not run it, in its own words. */
  reason?: string;
}

/**
 * The seam the backend uses to reach the command executor (which lives in main,
 * not the backend). The assistant's `run_command` tool runs inside the pi
 * process; PiRuntime intercepts its round-trip and routes here, supplying the
 * authoritative threadId + scheduled flag. A backend without exec leaves it unset.
 */
export interface ExecBridge {
  /** Run the full policy (allowlist → judge → approval) and, if approved, the command. */
  handleExecRequest(req: ExecRequest): Promise<ExecBridgeResult>;
  /** Abort running commands + pending approvals for one thread (turn interrupted). */
  abortThread(threadId: string): void;
  /** Abort everything (the backend process died/restarted). */
  settleAll(): void;
}

/** What the assistant's coding_agent tool sends over its round-trip. */
export interface HarnessRequest {
  agent: string;
  prompt: string;
  cwd?: string;
  device?: string;
  /**
   * Model the agent runs, injected by PiRuntime from the driving persona's
   * pin (never from the tool payload — the assistant does not pick models).
   * Absent = the agent's own default on the host.
   */
  model?: string;
  /**
   * The persona's Auto opt-in, injected the same way and never from the tool
   * payload: an assistant cannot talk its agent out of Stem's approval cards.
   */
  autoMode?: true;
  /** The delegating turn runs without the user's memory: no background facts for the agent. */
  noRecall?: true;
  freshSession?: boolean;
  /**
   * The tool call's own id in the turn strip, passed through so live progress
   * can target that row. Advisory and UI-only — nothing trusts it.
   */
  itemId?: string;
  /** Injected by PiRuntime from the live turn, never trusted from the payload. */
  threadId: string;
  isScheduled?: boolean;
  /**
   * Injected like `isScheduled`: the turn is a mail delivery. Mail runs carry
   * `isScheduled` for the exec semantics, but coding_agent is allowed — the
   * assisted approval tiers answer its cards, and a refusal reaches a persona
   * that can mail the user about it — where a plain scheduled run refuses.
   */
  isMail?: boolean;
  /** The parent turn's user words and commands: what the judge reads for the agent's asks. */
  judgeContext?: JudgeContext;
}

/** What the assistant's `computer` tool sends over its round-trip, after PiRuntime fills in the turn. */
export interface ComputerRequest {
  /**
   * The Mac, injected from the turn's computer grant (a persona pin or a chat's
   * fixed Settings target), or resolved by resolveNamedMac in a model-chooses chat.
   */
  device: string;
  action: ComputerAction;
  /** Injected from the live turn. */
  threadId: string;
  /** False: answer without a picture (a step in the middle of a batch). */
  shot?: false;
}

/**
 * The seam the backend uses to reach the computer-device router (which lives
 * in main). PiRuntime intercepts the `computer` tool's round-trip, resolves
 * the device from the persona pin, and routes here. One call is one screen
 * action; the answer carries the screenshot the tool hands the model.
 */
export interface ComputerBridge {
  handleComputerRequest(req: ComputerRequest): Promise<DeviceComputerResult>;
  /**
   * A model-chooses chat named a Mac: resolve it to a paired Mac that lets Stem
   * drive it and is connected, or say why not.
   */
  resolveNamedMac(name: string): Promise<{ ok: true; deviceId: string } | { ok: false; error: string }>;
  /** The turn is over, however it ended: fail what is in flight, drop the Mac's banner. */
  endThread(threadId: string, reason?: string): void;
  /** Everything (the backend restarted). */
  settleAll(reason?: string): void;
}

/**
 * A browser action as the assistant's `browser` tool sends it: the device's
 * vocabulary, except that an upload names files the way the model knows them
 * (`files/…`, a scratch or connected-folder path, an `img_…` id) — the bridge
 * turns those into outbox entries the Mac can fetch.
 */
export type BrowserToolAction =
  | Exclude<BrowserAction, { kind: 'upload' }>
  | { kind: 'upload'; tab?: number; ref: string; files: string[] };

/** What the `browser` tool sends over its round-trip, after PiRuntime fills in the turn. */
export interface BrowserRequest {
  /** The Mac, from the turn's browser grant or resolveNamedMac in a model-chooses chat. */
  device: string;
  action: BrowserToolAction;
  /** The browser profile the model named ("Work"); the Mac resolves it. */
  profile?: string;
  /** The profiles the turn's grant allows (BrowserInfo.id); absent = every profile. */
  allowed?: string[];
  /** Injected from the live turn. */
  threadId: string;
}

/**
 * The seam the backend uses to reach the browser-device router. Same contract
 * as ComputerBridge. Downloads in the device's answer arrive here already
 * filed into the thread's scratch folder and named in `text`.
 */
export interface BrowserBridge {
  handleBrowserRequest(req: BrowserRequest): Promise<DeviceBrowserResult>;
  resolveNamedMac(name: string): Promise<{ ok: true; deviceId: string } | { ok: false; error: string }>;
  endThread(threadId: string, reason?: string): void;
  settleAll(reason?: string): void;
}

/** What the HarnessService answers a coding_agent round-trip with. */
export type HarnessBridgeResult =
  | { ok: true; text: string }
  | {
      ok: false;
      error: string;
      /** The agent's ask reached the escalation point in an unattended run: park it. */
      park?: ParkRequest;
    };

/**
 * The seam the backend uses to reach the coding-harness service (which lives
 * in main, not the backend). The assistant's `coding_agent` tool runs inside
 * the pi process; PiRuntime intercepts its round-trip and routes here,
 * supplying the authoritative threadId + scheduled flag. The call BLOCKS for
 * the whole harness turn — minutes to hours — and pi holds the elicitation
 * open the entire time (tests/unit/pi-elicitation-hold.test.ts is the proof).
 */
export interface HarnessBridge {
  /** Run one full harness turn (gate → session → turn → result text). */
  handleHarnessRequest(req: HarnessRequest): Promise<HarnessBridgeResult>;
  /**
   * Cancel live harness turns + pending cards for one thread. `reason` says
   * who or what stopped it when it was NOT the user (a scheduler timeout, a
   * deleted chat, a dead worker) — the run's result text repeats it, so the
   * assistant and the run row never claim a cancellation the user did not make.
   * Absent means the user pressed Stop.
   */
  abortThread(threadId: string, reason?: string): void;
  /** Cancel everything (the backend process died/restarted). */
  settleAll(reason?: string): void;
}

/**
 * Who is calling the mail bridge, resolved by PiRuntime from the worker's live
 * turn — never from the tool payload. `personaId` is the sender of anything the
 * op appends; `turnId` lets the router mark the turn as having sent mail (which
 * suppresses its implicit reply).
 */
export interface MailBridgeContext {
  conversationId: string;
  participants: string[];
  personaId: string;
  turnId: string;
}

/** What a mail-bridge op answers the tool with. */
export type MailBridgeResult = { ok: true; text: string } | { ok: false; error: string };

/** spawn_agent's payload: which persona to start as an agent, its name, and its brief. */
export interface SpawnAgentRequest {
  /** Persona id or name — the agent's role. */
  role?: string;
  /** Short name, unique in the conversation (slugged by the router). */
  name?: string;
  /** The agent's first mail: its piece of the job. */
  brief?: string;
  /** Judge blind: no recall, and its mails never name the sender. */
  blind?: boolean;
  /** A model id for a role without a model of its own. */
  model?: string;
}

/**
 * The seam the backend uses to reach the mail router from inside a mail
 * delivery turn: send_mail (persona→persona hops and mid-chain mail to the
 * user) and spawn_agent (starting a named agent from an existing persona,
 * gated by the caller's canSpawn), plus the persona's own notebook.
 */
export interface MailBridge {
  send(req: { to: string[]; body: string }, ctx: MailBridgeContext): Promise<MailBridgeResult>;
  spawnAgent(req: SpawnAgentRequest, ctx: MailBridgeContext): Promise<MailBridgeResult>;
  /**
   * remember_note: the calling persona saves one lesson into its own memory
   * store (workspace/persona-memory.ts). Refused for agents and personas
   * without a store. The store written is always the CALLER's — the
   * payload carries no persona id to write elsewhere.
   */
  rememberNote(req: { title?: string; body?: string }, ctx: MailBridgeContext): Promise<MailBridgeResult>;
  /** read_notes: fetch full bodies from the calling persona's own store by note id. */
  readNotes(ids: string[], ctx: MailBridgeContext): Promise<MailBridgeResult>;
}

/**
 * Which tasks a task-tool call reaches. `thread` is the caller's; `anyThread`
 * only for a chat the user is typing in — an unattended run or mail delivery
 * reads unvetted content, so it keeps to its own thread's tasks.
 */
export interface TaskScope {
  thread: string;
  anyThread: boolean;
}

export interface TaskBridge {
  /** Create a task bound to `threadId` from the assistant's schedule_task tool. */
  schedule(
    req: ScheduleTaskRequest,
    threadId: string
  ): Promise<{ ok: true; task: ScheduledTask } | { ok: false; error: string }>;
  /** Tasks bound to `threadId` (so the assistant can list/cancel its own). */
  listForThread(threadId: string): Promise<ScheduledTask[]>;
  /**
   * The tasks `scope` may reach: its own thread's, plus — when `anyThread` —
   * every other task except those from a private chat or private mail.
   */
  listReachable(scope: TaskScope): Promise<ScheduledTask[]>;
  /** Cancel a task `scope` can reach. */
  cancel(taskId: string, scope: TaskScope): Promise<{ ok: boolean; error?: string }>;
  /** Edit the prompt, schedule or paused state of a task `scope` can reach. */
  update(
    taskId: string,
    patch: UpdateTaskRequest,
    scope: TaskScope
  ): Promise<{ ok: true; task: ScheduledTask } | { ok: false; error: string }>;
  /** Surface a prominent in-app alert (the agent decided this run is worth showing). */
  notify(payload: { title?: string; message: string }, threadId: string): Promise<void>;
  /**
   * The chat or hidden mail thread a task was scheduled from — where the
   * user's own words about it live. A run's prompt was written by the agent,
   * so the safety judge reads the user there instead.
   */
  originThread(taskId: string): string | null;
}

/**
 * The single seam between Stem and whatever hosts the agent loop. PiRuntime
 * (pi.dev, RPC mode) is the only implementation today. The renderer, the IPC
 * layer, the HUD, and Stem Recall all talk only to this surface plus the
 * normalized `'event'` stream — they never know which backend is live.
 *
 * Two load-bearing contracts every backend must honor:
 *
 *  1. It extends EventEmitter and emits `'event'` with a `BackendEventEnvelope`
 *     ({ method, params, receivedAt }). The set of `method` strings the UI
 *     consumes is Stem's canonical internal protocol:
 *     `item/agentMessage/delta`, `item/started`, `item/completed`,
 *     `turn/completed`, `turn/failed`, `turn/aborted`, `process/exit`
 *     (attributed: its params carry `threadId`, the thread of the turn the
 *     dying worker process held, null when it sat idle — consumers scope
 *     their reaction to it and treat a missing key as a whole-backend death),
 *     plus the side channels `mcp/login/url`, `mcp/changed`, `mcp/status`,
 *     `mcp/admin/approvalRequest`, `skills/changed`. Deltas and the completed item for one turn
 *     share a `turnId` (the renderer keys bubbles `assistant-${turnId}`).
 *  2. A new backend that lacks a feature in the method surface below should
 *     degrade gracefully (e.g. emit nothing) rather than change these shapes.
 */
/** What prefetchTurn runs on: the client's draft, with its persona resolved to whether recall applies. */
export interface DraftPrefetch {
  threadId?: string;
  text: string;
  private?: boolean;
  /** False when the chat's persona has recall off. */
  recall?: boolean;
}

export interface ChatBackend extends EventEmitter {
  // lifecycle / auth
  status(): Promise<RuntimeStatus>;
  /** Run a turn's retrieval for a draft ahead of Send (pi runtime only). */
  prefetchTurn?(input: DraftPrefetch): void;
  login(): Promise<RuntimeStatus>;
  restart(): Promise<void>;
  /** Whether a turn is streaming — a config change that needs a respawn waits. */
  isTurnRunning(): boolean;
  /** Re-check the local model servers now, restarting when their list changed. Absent = nothing to check. */
  refreshLocalModels?(): Promise<void>;
  /** Apply a changed built-in model catalog (newly discovered ChatGPT models). Absent = nothing to apply. */
  refreshModelCatalog?(): Promise<void>;
  shutdown(timeoutMs?: number): Promise<void>;
  newConversation(): Promise<void>;
  /** Eagerly spawn the backend process and connect MCP servers so the first turn
   *  doesn't pay cold-start. Idempotent; safe to call repeatedly. */
  prewarm(): Promise<void>;

  // turns
  /** `format` picks the kind of worker the pre-created session is bound to (see StartTurnInput.format). */
  createThread(model?: string, format?: ChatFormat): Promise<string>;
  startTurn(input: StartTurnInput): Promise<StartTurnResult>;
  /**
   * Stop a turn. `reason` names a non-user cause (the scheduler's timeout, a
   * chat deletion) so anything the abort reaches — a coding-agent run above
   * all — reports that instead of "cancelled by the user". Absent = the user.
   */
  interruptTurn(turnId: string, reason?: string): Promise<void>;
  /** Stop whatever turn this thread is streaming (a practice run taken over); false when none is. */
  interruptThread(threadId: string, reason?: string): boolean;
  /**
   * Hand a live turn a message mid-run: the model reads it after a tool call,
   * before its next step, and the same turn carries on with it. Resolves to an
   * id to check with steerConsumed once the turn settles, or null when the
   * turn is not live (nothing was sent; deliver the message the ordinary way).
   * Absent = not supported.
   */
  steerTurn?(turnId: string, message: string): Promise<string | null>;
  /**
   * Whether a steered message reached the model before its turn ended. Read
   * once, after the turn settles: false means the caller still owes the
   * message an ordinary delivery.
   */
  steerConsumed?(steerId: string): boolean;
  /**
   * Stop a run pi started on this thread on its own after its turn settled
   * (an extension continuation; see `thread/lateRun`). False when no such run
   * is going there. Absent = the backend has no late runs.
   */
  abortLateRun?(threadId: string): boolean;
  listModels(): Promise<ModelSummary[]>;

  // recall seam (one-shot completion used by Stem Recall distillation).
  // `opts.model` is a `provider/model` id (null/undefined => the backend default).
  // `opts.effort` is a reasoning level (null/undefined => whatever the model
  // defaults to, which is what every background job did before the setting
  // existed — nobody chose it).
  // `opts.priority` jumps ahead of non-priority waiters when the complete() slot
  // queue is busy (used by the exec safety judge so distill does not starve it).
  complete(
    prompt: string,
    opts?: {
      model?: string | null;
      effort?: string | null;
      timeoutMs?: number;
      priority?: boolean;
      /** Images sent with the prompt (pi's `prompt.images`). */
      images?: Array<{ data: string; mimeType: string }>;
    }
  ): Promise<string>;
  isInternalThread(threadId: string): boolean;
  /** True when the active turn read a memorize:false connected folder → skip Recall capture. */
  isCaptureSuppressed(threadId: string): boolean;
  /** True when the active turn used web tools → captured messages are flagged `web` (untrusted content). */
  isWebTainted(threadId: string): boolean;
  /**
   * Capture the live turn's held-back user message (deferred until the turn's
   * memorize:false verdict is knowable). Called by main just before capturing
   * assistant material for the thread; no-op when nothing is pending.
   */
  flushPendingUserCapture(threadId: string): void;

  // thread CRUD
  listThreads(): Promise<ChatSummary[]>;
  readThread(threadId: string): Promise<{ title: string; messages: ChatMessage[]; complete?: boolean }>;
  /** One image a thread's session holds, by id (generate_image output or an attachment). */
  findThreadImage(threadId: string, imageId: string): Promise<{ mimeType: string; data: string } | null>;
  /**
   * Whether `url` first reached the thread from outside a model (the user's own
   * words or a tool's output) rather than from something a model wrote. Gates
   * fetching pictures a reply links to (chats/remote-image.ts).
   */
  urlCameFromInput(threadId: string, url: string): Promise<boolean>;
  /** Generated images a thread made since the last take (mail replies, scheduled results). */
  takeGeneratedImages(threadId: string): GeneratedImageRef[];
  /** Raw persisted action history for Mail; excludes private reasoning. */
  readWorkHistory?(threadId: string): Promise<HistoricalWorkRun[]>;
  resumeThread(threadId: string): Promise<void>;
  renameThread(threadId: string, name: string): Promise<void>;
  /**
   * Ask a small model to name the thread from its conversation and apply the name
   * per Settings → App → Subjects (see server/chats/subject.ts). Always resolves; a
   * thread that gets no subject just keeps the name it already has. `force` = the
   * explicit "Write a subject" action, which ignores the mode, reads the whole
   * thread and may replace a hand-typed name. The automatic naming schedule runs
   * inside the backend, off each settled turn. Emits `chats:changed` when a
   * subject actually lands.
   */
  writeThreadSubject(threadId: string, force?: boolean): Promise<string | null>;
  deleteThread(threadId: string): Promise<void>;
  rollbackToTurn(threadId: string, turnId: string): Promise<void>;
  forkThread(threadId: string, turnId: string): Promise<{ threadId: string }>;
  /** `/compact`: condense the chat's history now. Refused while it is replying. */
  compactChat(threadId: string, instructions?: string): Promise<CompactChatResult>;

  // MCP
  mcpLogin(name: string): Promise<McpLoginResult>;
  getMcpStatus(): Record<string, { status: string; error: string | null }>;
  /**
   * Release an assistant-proposed MCP mutation. Main performs the accepted
   * mutation through its serialized config writer before the held tool call is
   * allowed to continue.
   */
  resolveAdminApproval(
    id: ApprovalId,
    accept: boolean,
    beforeAccept?: (proposal: McpAdminProposal) => Promise<void>
  ): Promise<boolean>;
  /** Release a held custom-instructions approval (main has already written settings). */
  resolveInstructionsApproval(
    id: ApprovalId,
    accept: boolean,
    beforeAccept?: () => Promise<void>
  ): Promise<boolean>;

  // Skills: apply out-of-band skill changes (the background curator) by reloading
  // the backend, deferring to turn end if a turn is in flight.
  requestSkillReload(): Promise<void>;
  /**
   * Answer a pending skill approval card. `skill` is the card's final text, which
   * the user may have edited; main re-validates it before writing. False when the
   * card had already expired or been answered.
   */
  resolveSkillApproval(id: ApprovalId, accept: boolean, skill?: { name: string; description: string; body: string }): boolean;
  // Skills: wire the bridge the assistant's manage_skill tool routes through.
  // Pass null to detach. No-op on a backend without skills.
  setSkillBridge(bridge: SkillBridge | null): void;

  // Scheduled tasks: wire the bridge the assistant's schedule_task/notify_user
  // tools route through. Pass null to detach. No-op on a backend without scheduling.
  setTaskBridge(bridge: TaskBridge | null): void;

  // Mail: wire the bridge the assistant's send_mail/spawn_agent tools route
  // through. Pass null to detach. No-op on a backend without mail.
  setMailBridge(bridge: MailBridge | null): void;

  // Command execution: wire the bridge the assistant's run_command tool routes
  // through. Pass null to detach. No-op on a backend without exec.
  setExecBridge(bridge: ExecBridge | null): void;

  // Coding agents: wire the bridge the assistant's coding_agent tool routes
  // through. Pass null to detach. No-op on a backend without harness support.
  setHarnessBridge(bridge: HarnessBridge | null): void;

  // Computer control: wire the bridge the assistant's `computer` tool routes
  // through. Pass null to detach. No-op on a backend without it.
  setComputerBridge(bridge: ComputerBridge | null): void;

  // Browser control: wire the bridge the assistant's `browser` tool routes
  // through. Pass null to detach. No-op on a backend without it.
  setBrowserBridge(bridge: BrowserBridge | null): void;
}
