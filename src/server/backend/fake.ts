import { EventEmitter } from 'node:events';
import { deflateSync } from 'node:zlib';
import { writeFile } from 'node:fs/promises';
import { storeChatAudio } from '../files/chat-audio';
import type {
  ApprovalId,
  ChatBackend,
  BrowserBridge,
  ComputerBridge,
  ExecBridge,
  HarnessBridge,
  MailBridge,
  TaskBridge
} from './types';
import type {
  ActivityItem,
  ChatMessage,
  ChatSummary,
  CompactChatResult,
  GeneratedImageRef,
  ChatAudioRef,
  McpAdminProposal,
  McpLoginResult,
  ModelSummary,
  RuntimeStatus,
  SourceRef,
  StartTurnInput,
  ChatFormat,
  StartTurnResult
} from '../../shared/types';
import { plainLine, previewText } from '../../shared/plain-text';
import { autoTitle, KEEP, nameThread, nameThreadIfDue as nameIfDue, type SubjectDeps } from '../chats/subject';
import { setNaming } from '../workspace/chats';
import { browserDeviceRouter } from '../browser-device/router';
import { computerDeviceRouter } from '../computer-device/router';
import { turnFailureMessage } from '../../shared/chatState';

const E2E_IMAGE_ID = 'img_e2e0000001';

/** A 16-bit mono WAV: a tone whose loudness swells and fades, so the waveform has a shape. */
function testToneWav(seconds: number): Buffer {
  const rate = 8000;
  const n = Math.floor(rate * seconds);
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + n * 2, 4);
  out.write('WAVEfmt ', 8, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const level = 0.15 + 0.85 * Math.abs(Math.sin(t * 2.3) * Math.sin(t * 0.7 + 1));
    out.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * t) * level * 12000), 44 + i * 2);
  }
  return out;
}

/** A small RGB gradient PNG, built by hand so the fake needs no image fixture. */
function testPatternPng(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      rows[o + 1 + x * 3] = Math.round((x / width) * 255);
      rows[o + 2 + x * 3] = Math.round((y / height) * 255);
      rows[o + 3 + x * 3] = 160;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/**
 * The canned model behind the fake's naming pass: "About <the first three words
 * of the conversation's opening message>", so an e2e row still matches the text
 * the thread was started with. A re-check answers KEEP — the fake has no
 * judgement about drift, and a row that holds still is what a spec can assert on.
 */
function cannedSubject(prompt: string): string {
  if (prompt.includes(`the single word ${KEEP}`)) return KEEP;
  const opening = prompt.split('\n').find((l) => l.startsWith('User: '))?.slice('User: '.length) ?? '';
  return `About ${opening.trim().split(/\s+/).slice(0, 3).join(' ')}`;
}

// Hermetic ChatBackend for STEM_E2E runs: the full turn lifecycle — send →
// streamed deltas → completed/failed/aborted, thread CRUD, retry/edit/fork —
// without a pi process, auth, or network. Everything downstream of the seam
// (IPC, event routing, both renderers, Recall capture, chat search indexing,
// the scheduler) runs for real against deterministic scripted turns.
//
// Turn scripting via markers in the prompt text:
//   [e2e:hang] — stream one delta, then stay running until interrupted
//   [e2e:fail] — fail the turn after one delta
//   [e2e:exec] — call run_command mid-turn, through the real ExecService
//   [e2e:browser] <url> — open the URL with the `browser` tool and read the page
//                 back, through the real router, desktop host, native host and
//                 extension, on the first device that lets Stem drive its browser
//   [e2e:computer] <app> — list the windows, select <app>'s with the `computer`
//                 tool and snapshot its controls, through the real router,
//                 desktop host and helper, on the first device that lets Stem
//                 control it (needs a real desktop session)
//   [e2e:sources] — the reply cites two web sources (the Sources list)
//   [e2e:tools] — two tool rows (a command, then a file read) around an empty
//                 text block, the shape a model gives when it calls a tool first
//   [e2e:burst] — stream BURST_DELTAS deltas back to back, with no pacing
//   [e2e:slow]  — the same script, paced slowly enough that a test can take the
//                 network away underneath it and put it back
//   [e2e:slowstart] — the start itself takes SLOW_START_MS before any thread
//                 exists, the way a big attachment's upload holds a real one up
//   [e2e:startfail] — the same wait, then the start rejects (no thread, no turn)
//   otherwise  — stream "Echo: <text>" in a few deltas, then complete
//
// STEM_E2E_ONBOARDING starts the fake UNAUTHENTICATED; login() (wired to the
// scripted auth:providerLogin/auth:setApiKey handlers) flips it, mimicking a
// real sign-in.

const MODEL: ModelSummary = {
  id: 'e2e/stem-e2e-model',
  displayName: 'Stem E2E model',
  description: 'e2e',
  provider: 'e2e',
  providerName: 'E2E',
  supportedEfforts: ['low', 'medium', 'high'],
  defaultEffort: 'medium',
  serviceTiers: [],
  isDefault: true
};

/** Interval between scripted stream events — long enough for Playwright to observe streaming. */
const STEP_MS = 15;

/**
 * `[e2e:slow]`: the same script at walking pace. A turn that is over in 75ms
 * cannot have a network failure staged in the middle of it — by the time a test
 * has cut the connection the answer has already arrived — and the middle of a
 * turn is exactly where the replay buffer earns its keep.
 */
const SLOW_STEP_MS = 700;
/** `[e2e:slowstart]` / `[e2e:startfail]`: long enough to open another chat meanwhile. */
const SLOW_START_MS = 2_500;

/**
 * `[e2e:burst]`: how many deltas, and how big. Roughly a long reply's worth of
 * tokens — enough that a per-delta cost is measurable above the noise of one
 * turn, and small enough that the whole thing is over in well under a second.
 */
const BURST_DELTAS = 400;
const BURST_CHUNK = ' token';

interface FakeThread {
  title: string;
  messages: ChatMessage[];
  createdAt: number; // unix seconds, ChatSummary convention
  updatedAt: number;
  /**
   * pi threads join listThreads only once a turn has persisted a session file
   * (createThread/forkThread alone don't). Mirrored here so sidebar-count
   * expectations hold across both backends.
   */
  listed: boolean;
}

interface ActiveTurn {
  turnId: string;
  threadId: string;
  text: string;
  timer: NodeJS.Timeout | null;
  hang: boolean;
  /** Gap between scripted events; longer for `[e2e:slow]`. */
  stepMs: number;
  /** Pictures an `[e2e:image]` turn made, recorded with its reply. */
  images?: GeneratedImageRef[];
  /** Sounds an `[e2e:audio]` turn shared, recorded with its reply. */
  audio?: ChatAudioRef[];
  /** Web sources an `[e2e:sources]` turn cites, recorded with its reply. */
  sources?: SourceRef[];
  /** Settled tool rows of an `[e2e:tools]` turn, recorded with its reply. */
  activity?: ActivityItem[];
}

export interface FakeBackendOptions {
  piHome: string;
  workspaceRoot: string;
  /** false = the onboarding sub-seam: unauthenticated until login(). */
  startAuthenticated: boolean;
}

export class FakeBackend extends EventEmitter implements ChatBackend {
  private authed: boolean;
  private threads = new Map<string, FakeThread>();
  private seq = 0;
  private activeTurn: ActiveTurn | null = null;
  private execBridge: ExecBridge | null = null;
  private browserBridge: BrowserBridge | null = null;
  private computerBridge: ComputerBridge | null = null;

  constructor(private readonly options: FakeBackendOptions) {
    super();
    this.authed = options.startAuthenticated;
  }

  // ---- lifecycle / auth ----

  async status(): Promise<RuntimeStatus> {
    const base = {
      backendPath: null,
      backendHome: this.options.piHome,
      workspaceRoot: this.options.workspaceRoot
    };
    return this.authed
      ? {
          ...base,
          ok: true,
          authenticated: true,
          // A spec can claim sign-ins the fake has, for UI that only shows
          // with one (the voice-chat button needs openai-codex).
          ...(process.env.STEM_E2E_PROVIDERS ? { providers: process.env.STEM_E2E_PROVIDERS.split(',') } : {})
        }
      : { ...base, ok: false, authenticated: false, providers: [], error: 'Stem is not signed in yet.' };
  }

  async login(): Promise<RuntimeStatus> {
    this.authed = true;
    return this.status();
  }

  async restart(): Promise<void> {}

  isTurnRunning(): boolean {
    return !!this.activeTurn;
  }

  async shutdown(): Promise<void> {
    this.clearActiveTimer();
  }

  async newConversation(): Promise<void> {}

  async prewarm(): Promise<void> {}

  // ---- turns ----

  async createThread(_model?: string, _format?: ChatFormat): Promise<string> {
    const threadId = `e2e-thread-${++this.seq}`;
    this.ensureThread(threadId);
    return threadId;
  }

  async startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    if (input.input.includes('[e2e:slowstart]') || input.input.includes('[e2e:startfail]')) {
      await new Promise((r) => setTimeout(r, SLOW_START_MS));
      if (input.input.includes('[e2e:startfail]')) throw new Error('E2E scripted start failure');
    }
    const threadId = input.threadId ?? (await this.createThread(input.model));
    // Adopt the client-minted id like the pi runtime does, so Stop-by-id works
    // in e2e the same way it does for real turns.
    const turnId = input.turnId ?? `e2e-turn-${++this.seq}`;
    const thread = this.ensureThread(threadId);
    const text = input.input;
    const isNewThread = !thread.title;
    // The same first-line title the pi runtime gives a new session — and the same
    // fingerprint the naming pass checks before it renames anything.
    if (isNewThread) thread.title = autoTitle(text);
    thread.listed = true;
    thread.updatedAt = Math.floor(Date.now() / 1000);
    thread.messages.push({
      id: `user-${turnId}`,
      role: 'user',
      content: text,
      turnId,
      // As pi's history does: the live bubble and the saved one are one message.
      runtimeTurnId: turnId,
      createdAt: new Date().toISOString(),
      ...(input.scheduled ? { scheduled: { at: input.scheduled.at } } : {})
    });

    // Mirrors the pi runtime: a brand-new thread starts at the top of the naming
    // schedule, so it is named once this turn settles rather than re-checked as
    // if it predated the schedule.
    // quiet: this backend exists only under STEM_E2E, and a naming schedule that
    // did not persist costs the fake its rename — which the test that cares about
    // renaming asserts on directly.
    if (isNewThread) void setNaming(threadId, { step: 0, since: 0 }).catch(() => undefined);

    const turn: ActiveTurn = {
      turnId,
      threadId,
      text,
      timer: null,
      hang: text.includes('[e2e:hang]'),
      stepMs: text.includes('[e2e:slow]') ? SLOW_STEP_MS : STEP_MS
    };
    this.activeTurn = turn;
    this.runScript(turn);
    return { threadId, turnId };
  }

  async interruptTurn(turnId: string, _reason?: string): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || turn.turnId !== turnId) return;
    this.clearActiveTimer();
    this.activeTurn = null;
    this.settle(turn, 'aborted');
  }

  /** Steers the model read, by id (steerConsumed reads each once). */
  private steersRead = new Set<string>();

  /**
   * The pi runtime's steer, scripted: the "model" reads the message half a
   * second later if the turn is still running — long enough for a test to see
   * the queued row turn to "steering", short enough for a slow turn.
   */
  async steerTurn(turnId: string, message: string): Promise<string | null> {
    const turn = this.activeTurn;
    if (!turn || turn.turnId !== turnId) return null;
    const steerId = `e2e-steer-${++this.seq}`;
    setTimeout(() => {
      if (this.activeTurn !== turn) return;
      this.steersRead.add(steerId);
      this.ensureThread(turn.threadId).messages.push({
        id: `user-${steerId}`,
        role: 'user',
        content: message,
        turnId: steerId,
        steered: true,
        createdAt: new Date().toISOString()
      });
      this.emitEvent('turn/steered', { threadId: turn.threadId, turnId, steerId, text: message });
    }, 500);
    return steerId;
  }

  steerConsumed(steerId: string): boolean {
    const read = this.steersRead.has(steerId);
    this.steersRead.delete(steerId);
    return read;
  }

  interruptThread(threadId: string, reason?: string): boolean {
    const turn = this.activeTurn;
    if (!turn || turn.threadId !== threadId) return false;
    void this.interruptTurn(turn.turnId, reason);
    return true;
  }

  async listModels(): Promise<ModelSummary[]> {
    return [MODEL];
  }

  async complete(prompt?: string): Promise<string> {
    // [e2e:status] in a mid-work mail: the mail status check answers it on the spot.
    if (prompt?.includes("## The user's new mail") && prompt.includes('[e2e:status]')) {
      return JSON.stringify({ route: 'status', reply: 'Status: still on the first step, nothing has failed.' });
    }
    return '';
  }

  isInternalThread(): boolean {
    return false;
  }

  isCaptureSuppressed(): boolean {
    return false;
  }

  isWebTainted(): boolean {
    return false;
  }

  flushPendingUserCapture(): void {
    // The fake backend captures nothing.
  }

  // ---- thread CRUD ----

  async listThreads(): Promise<ChatSummary[]> {
    const rows: ChatSummary[] = [...this.threads.entries()]
      .filter(([, t]) => t.listed)
      .map(([threadId, t]) => {
        // Same rule as the pi runtime, through the same stripper: the newest
        // thing said in the thread, as plain text, so Inbox previews render
        // under the E2E seam too.
        const preview = previewText(t.messages[t.messages.length - 1]?.content ?? '');
        return {
          threadId,
          title: plainLine(t.title) || 'New chat',
          ...(preview ? { preview } : {}),
          folderId: null,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt
        };
      });
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  takeGeneratedImages(): GeneratedImageRef[] {
    return [];
  }

  async findThreadImage(threadId: string, imageId: string): Promise<{ mimeType: string; data: string } | null> {
    // Like the session file: the picture exists from the moment the tool
    // returned, before the reply that carries it is saved.
    const has =
      this.threads.get(threadId)?.messages.some((m) => m.images?.some((i) => i.id === imageId)) ||
      (this.activeTurn?.threadId === threadId && this.activeTurn.images?.some((i) => i.id === imageId));
    return has ? { mimeType: 'image/png', data: testPatternPng(96, 64).toString('base64') } : null;
  }

  async urlCameFromInput(threadId: string, url: string): Promise<boolean> {
    // The fake's tools have no output, so the user's own messages stand in for it.
    return !!this.threads.get(threadId)?.messages.some((m) => m.role === 'user' && m.content.includes(url));
  }

  async readThread(threadId: string): Promise<{ title: string; messages: ChatMessage[] }> {
    const thread = this.threads.get(threadId);
    return { title: thread?.title ?? '', messages: [...(thread?.messages ?? [])] };
  }

  async resumeThread(_threadId: string): Promise<void> {}

  async renameThread(threadId: string, name: string): Promise<void> {
    this.ensureThread(threadId).title = name;
  }

  /**
   * The real subject policy — the settings gate, the hand-renamed-thread guard,
   * the sanitizer, the store write, the rename — with only the model stubbed out
   * for a canned reply, so a spec can watch a row rename itself without a
   * network call or a nondeterministic answer.
   */
  async writeThreadSubject(threadId: string, force = true): Promise<string | null> {
    const subject = await nameThread(this.subjectDeps(), threadId, { force });
    if (subject) this.emit('chats:changed', threadId);
    return subject;
  }

  /** The naming schedule, run off a settled turn exactly as the pi runtime runs it. */
  private async nameThreadIfDue(threadId: string): Promise<void> {
    const subject = await nameIfDue(this.subjectDeps(), threadId);
    if (subject) this.emit('chats:changed', threadId);
  }

  private subjectDeps(): SubjectDeps {
    return {
      complete: async (prompt) => cannedSubject(prompt),
      currentTitle: async (id) => this.threads.get(id)?.title ?? null,
      rename: (id, name) => this.renameThread(id, name),
      readMessages: async (id) => [...(this.threads.get(id)?.messages ?? [])]
    };
  }

  async deleteThread(threadId: string): Promise<void> {
    this.threads.delete(threadId);
  }

  async rollbackToTurn(threadId: string, turnId: string): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    const at = thread.messages.findIndex((m) => m.turnId === turnId);
    if (at !== -1) thread.messages = thread.messages.slice(0, at);
  }

  async compactChat(threadId: string): Promise<CompactChatResult> {
    if (!this.threads.has(threadId)) throw new Error(`No such thread: ${threadId}`);
    return { tokensBefore: null, tokensAfter: null };
  }

  async forkThread(threadId: string, turnId: string): Promise<{ threadId: string }> {
    const source = this.threads.get(threadId);
    if (!source) throw new Error(`No such thread: ${threadId}`);
    const last = source.messages.map((m) => m.turnId).lastIndexOf(turnId);
    if (last === -1) throw new Error(`No such turn in thread: ${turnId}`);
    const forkId = `e2e-thread-${++this.seq}`;
    const now = Math.floor(Date.now() / 1000);
    this.threads.set(forkId, {
      title: source.title,
      messages: source.messages.slice(0, last + 1).map((m) => ({ ...m })),
      createdAt: now,
      updatedAt: now,
      listed: false
    });
    return { threadId: forkId };
  }

  // ---- MCP / skills / tasks (inert) ----

  async mcpLogin(_name: string): Promise<McpLoginResult> {
    return { ok: false, error: 'MCP login is not available in the e2e fake backend.' };
  }

  getMcpStatus(): Record<string, { status: string; error: string | null }> {
    return {};
  }

  async resolveAdminApproval(
    _id: ApprovalId,
    _accept: boolean,
    _beforeAccept?: (proposal: McpAdminProposal) => Promise<void>
  ): Promise<boolean> {
    return false;
  }

  async resolveInstructionsApproval(): Promise<boolean> {
    return false;
  }

  async requestSkillReload(): Promise<void> {}

  resolveSkillApproval(): boolean {
    return false;
  }

  setSkillBridge(): void {}

  setTaskBridge(_bridge: TaskBridge | null): void {}

  setMailBridge(_bridge: MailBridge | null): void {}

  /**
   * Held rather than dropped, so `[e2e:exec]` can drive the REAL ExecService —
   * its policy tiers, its approval card, its spawn. The approval path is the one
   * place where a server-owned decision has to reach a window and come back, and
   * with `approvalMode: 'manual'` seeded it does so without an LLM judge in the
   * way, which is what makes it usable as a hermetic test.
   */
  setExecBridge(bridge: ExecBridge | null): void {
    this.execBridge = bridge;
  }

  /** Accepted and ignored: no scripted turn calls coding_agent (yet). */
  setHarnessBridge(_bridge: HarnessBridge | null): void {}

  /** Accepted and ignored: no scripted turn calls `computer`. */
  /** Held so `[e2e:computer]` can drive a real helper through the whole chain. */
  setComputerBridge(bridge: ComputerBridge | null): void {
    this.computerBridge = bridge;
  }

  /** Held so `[e2e:browser]` can drive a real browser through the whole chain. */
  setBrowserBridge(bridge: BrowserBridge | null): void {
    this.browserBridge = bridge;
  }

  // ---- scripted turn execution ----

  /** Emit the turn's event script step by step on a timer chain. */
  private runScript(turn: ActiveTurn): void {
    const { threadId, turnId, text } = turn;
    const fail = text.includes('[e2e:fail]');
    const reply = `Echo: ${text.replace(/\[e2e:[a-z]+\]/g, '').trim()}`;
    // A third each, split on word boundaries, so streaming is observable.
    const words = reply.split(' ');
    const third = Math.max(1, Math.ceil(words.length / 3));
    const chunks = [
      words.slice(0, third).join(' '),
      words.slice(third).length ? ' ' + words.slice(third, 2 * third).join(' ') : '',
      words.slice(2 * third).length ? ' ' + words.slice(2 * third).join(' ') : ''
    ].filter(Boolean);

    const steps: Array<() => void | Promise<void>> = [];
    steps.push(() =>
      this.emitEvent('item/started', { item: { type: 'reasoning', id: turnId }, threadId, turnId })
    );
    let streamed = '';
    // [e2e:image]: a generate_image call — the running row (the "Creating
    // image…" card), then the finished ref, before the words. The bytes come
    // back through findThreadImage like the real session file's.
    if (!fail && !turn.hang && text.includes('[e2e:image]')) {
      const callId = `e2e-image-${turnId}`;
      steps.push(() =>
        this.emitEvent('item/started', {
          item: { type: 'imageGeneration', id: callId, name: 'generate_image', detail: 'a test pattern', startedAt: Date.now() },
          threadId,
          turnId
        })
      );
      steps.push(() => {
        const image = { id: E2E_IMAGE_ID, threadId, mime: 'image/png', width: 96, height: 64, prompt: 'a test pattern' };
        turn.images = [...(turn.images ?? []), image];
        this.emitEvent('item/completed', {
          item: { type: 'imageGeneration', id: callId, name: 'generate_image', detail: 'a test pattern', status: 'ok', image },
          threadId,
          turnId
        });
      });
    }
    // [e2e:audio]: a share_audio call — a tone written to the real audio store,
    // so chats:audio serves it exactly as it serves a clip the model cut.
    if (!fail && !turn.hang && text.includes('[e2e:audio]')) {
      const callId = `e2e-audio-${turnId}`;
      steps.push(() =>
        this.emitEvent('item/started', {
          item: { type: 'mcpToolCall', id: callId, name: 'share_audio', startedAt: Date.now() },
          threadId,
          turnId
        })
      );
      steps.push(async () => {
        const wav = testToneWav(6);
        const audio = await storeChatAudio(threadId, 'audio/wav', wav.length, 'Test tone · 00:00–00:06', (dest) => writeFile(dest, wav));
        turn.audio = [...(turn.audio ?? []), audio];
        this.emitEvent('item/completed', {
          item: { type: 'mcpToolCall', id: callId, name: 'share_audio', status: 'ok', audio },
          threadId,
          turnId
        });
      });
    }
    // [e2e:sources]: web sources, sent at turn end like the runtime's tee.
    if (!fail && !turn.hang && text.includes('[e2e:sources]')) {
      steps.push(() => {
        turn.sources = [
          { url: 'https://en.wikipedia.org/wiki/James_Bond', title: 'James Bond - Wikipedia' },
          { url: 'https://www.example.com/casting', title: 'Who will be the next Bond?' }
        ];
        this.emitEvent('turn/sources', { threadId, turnId, sources: turn.sources });
      });
    }
    // [e2e:tools]: a command row, an empty text block settling while it runs
    // (which creates the turn's bubble before any words), then a file read.
    if (!fail && !turn.hang && text.includes('[e2e:tools]')) {
      const cmd = { type: 'commandExecution', id: `e2e-cmd-${turnId}`, name: 'run_command', detail: 'for i in $(seq 1 10); do sleep 2; done' };
      const read = { type: 'commandExecution', id: `e2e-read-${turnId}`, name: 'read', detail: 'notes.md' };
      steps.push(() => this.emitEvent('item/started', { item: cmd, threadId, turnId }));
      steps.push(() =>
        this.emitEvent('item/completed', { item: { type: 'agentMessage', id: turnId, text: '' }, threadId, turnId })
      );
      steps.push(() => this.emitEvent('item/completed', { item: { ...cmd, status: 'ok' }, threadId, turnId }));
      steps.push(() => this.emitEvent('item/started', { item: read, threadId, turnId }));
      steps.push(() => {
        this.emitEvent('item/completed', { item: { ...read, status: 'ok' }, threadId, turnId });
        turn.activity = [cmd, read].map((item) => ({ ...item, kind: 'tool' as const, status: 'ok' as const }));
      });
    }
    // What run_command answered, appended to the reply so a test can assert on
    // the rendered turn rather than on the card alone. Empty for every turn that
    // does not ask for a command.
    let execTail = '';
    if (!fail && !turn.hang && text.includes('[e2e:burst]')) {
      // [e2e:burst]: every delta at once, with no pacing between them. The other
      // scripts space their deltas out on STEP_MS so streaming is observable,
      // which means they measure the timer and not the wire. This one exists so
      // a test can put a number on what the transport costs per delta — the SSE
      // hop added a JSON serialize/parse in front of the token render loop, and
      // that is the one performance question the split raised.
      steps.push(() => {
        for (let i = 0; i < BURST_DELTAS; i++) {
          streamed += BURST_CHUNK;
          this.emitEvent('item/agentMessage/delta', { threadId, turnId, itemId: turnId, delta: BURST_CHUNK });
        }
      });
    } else {
      const deltasToEmit = turn.hang || fail ? chunks.slice(0, 1) : chunks;
      for (const chunk of deltasToEmit) {
        steps.push(() => {
          streamed += chunk;
          this.emitEvent('item/agentMessage/delta', { threadId, turnId, itemId: turnId, delta: chunk });
        });
      }
    }
    // [e2e:exec]: a run_command round-trip mid-turn, exactly as pi's tool would
    // make it. Everything past the seam is real — the policy tiers, the approval
    // card that has to reach a window and come back, the spawn. The command is a
    // harmless echo that no allowlist covers, so it lands on the approval tier.
    if (!fail && !turn.hang && text.includes('[e2e:exec]')) {
      steps.push(async () => {
        const bridge = this.execBridge;
        if (!bridge) {
          execTail = '\n\n[exec unavailable]';
          return;
        }
        const result = await bridge.handleExecRequest({
          command: 'echo stem-e2e-approved',
          threadId,
          isScheduled: false,
          userText: text
        });
        execTail = result.ok ? `\n\n[exec ok] ${result.text.trim()}` : `\n\n[exec refused] ${result.error}`;
        this.emitEvent('item/agentMessage/delta', { threadId, turnId, itemId: turnId, delta: execTail });
      });
    }

    // [e2e:browser] <url>: the `browser` tool's round-trip, as pi's tool makes
    // it. Past the seam it is all real, down to the extension in a browser, so
    // a test can prove the native host and the platform glue on a machine.
    if (!fail && !turn.hang && text.includes('[e2e:browser]')) {
      steps.push(async () => {
        const bridge = this.browserBridge;
        const url = /\[e2e:browser\]\s+(\S+)/.exec(text)?.[1];
        if (!bridge || !url) {
          execTail = '\n\n[browser unavailable]';
          return;
        }
        const hosts = await browserDeviceRouter().hosts();
        const device = Object.values(hosts).find((h) => h.enabled)?.deviceId;
        if (!device) {
          execTail = '\n\n[browser refused] no device lets Stem drive its browser';
        } else {
          const opened = await bridge.handleBrowserRequest({ device, threadId, action: { kind: 'open', url } });
          const page = opened.ok
            ? await bridge.handleBrowserRequest({ device, threadId, action: { kind: 'snapshot' } })
            : opened;
          execTail = page.ok ? `\n\n[browser ok] ${page.text ?? ''}` : `\n\n[browser refused] ${page.error}`;
          bridge.endThread(threadId);
        }
        this.emitEvent('item/agentMessage/delta', { threadId, turnId, itemId: turnId, delta: execTail });
      });
    }

    // [e2e:computer] <app>: the `computer` tool's window-mode opening moves.
    if (!fail && !turn.hang && text.includes('[e2e:computer]')) {
      steps.push(async () => {
        const bridge = this.computerBridge;
        const app = /\[e2e:computer\]\s+(\S+)/.exec(text)?.[1];
        const hosts = bridge ? await computerDeviceRouter().hosts() : {};
        const device = Object.values(hosts).find((h) => h.enabled)?.deviceId;
        if (!bridge || !app || !device) {
          execTail = '\n\n[computer refused] no device lets Stem control it';
        } else {
          const ask = (action: Parameters<ComputerBridge['handleComputerRequest']>[0]['action']) =>
            bridge.handleComputerRequest({ device, threadId, action });
          const listed = await ask({ kind: 'list_windows' });
          const selected = listed.ok ? await ask({ kind: 'select_window', app }) : listed;
          const tree = selected.ok ? await ask({ kind: 'snapshot' }) : selected;
          execTail = tree.ok
            ? `\n\n[computer ok] ${selected.ok && selected.target ? selected.target.app : '?'} · ${(tree.text ?? '').split('\n').slice(0, 12).join(' | ')}`
            : `\n\n[computer refused] ${tree.error}`;
          bridge.endThread(threadId, 'turn-ended');
        }
        this.emitEvent('item/agentMessage/delta', { threadId, turnId, itemId: turnId, delta: execTail });
      });
    }

    if (fail) {
      steps.push(() => {
        if (this.activeTurn?.turnId === turnId) this.activeTurn = null;
        this.recordAssistant(turn, streamed);
        // pi persists the failed assistant entry with its error, and readThread
        // rebuilds the failure notice from it — the settle-time history refresh
        // relies on that, so the fake has to leave the same notice on "disk".
        this.recordFailure(turn, 'E2E scripted failure');
        this.emitEvent('turn/failed', {
          threadId,
          turn: { id: turnId, status: 'failed' },
          error: 'E2E scripted failure'
        });
        void this.nameThreadIfDue(threadId);
      });
    } else if (!turn.hang) {
      steps.push(() => {
        if (this.activeTurn?.turnId === turnId) this.activeTurn = null;
        const final = reply + execTail;
        this.recordAssistant(turn, final);
        this.emitEvent('item/completed', {
          item: { type: 'agentMessage', id: turnId, text: final },
          threadId,
          turnId
        });
        this.emitEvent('turn/usage', {
          threadId,
          turnId,
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: null
        });
        this.emitEvent('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
        // The naming schedule runs off a settled turn here too, so an e2e row
        // renames itself through the same path the app uses.
        void this.nameThreadIfDue(threadId);
      });
    }
    // [e2e:hang]: no terminal step — the turn stays running until interruptTurn.

    const step = async (i: number): Promise<void> => {
      if (this.activeTurn?.turnId !== turnId) return; // interrupted/superseded
      await steps[i]();
      // Re-checked after the await: the exec step can sit on an approval card for
      // as long as the user takes, and Stop during that window must not resume
      // the script afterwards.
      if (this.activeTurn?.turnId !== turnId) return;
      if (i + 1 < steps.length) {
        turn.timer = setTimeout(() => void step(i + 1), turn.stepMs);
      }
    };
    turn.timer = setTimeout(() => void step(0), turn.stepMs);
  }

  /** Emit the terminal event for an interrupt, persisting nothing extra. */
  private settle(turn: ActiveTurn, status: 'aborted'): void {
    this.emitEvent('turn/aborted', {
      threadId: turn.threadId,
      turn: { id: turn.turnId, status }
    });
    void this.nameThreadIfDue(turn.threadId);
  }

  private recordAssistant(turn: ActiveTurn, text: string): void {
    const thread = this.ensureThread(turn.threadId);
    thread.updatedAt = Math.floor(Date.now() / 1000);
    thread.messages.push({
      id: `assistant-${turn.turnId}`,
      role: 'assistant',
      content: text,
      turnId: turn.turnId,
      createdAt: new Date().toISOString(),
      ...(turn.images?.length ? { images: turn.images } : {}),
      ...(turn.audio?.length ? { audio: turn.audio } : {}),
      ...(turn.sources?.length ? { sources: turn.sources } : {}),
      ...(turn.activity?.length ? { activity: turn.activity } : {})
    });
  }

  private recordFailure(turn: ActiveTurn, error: string): void {
    this.ensureThread(turn.threadId).messages.push({
      id: `system-${turn.turnId}`,
      role: 'system',
      content: turnFailureMessage(error),
      turnId: turn.turnId
    });
  }

  private ensureThread(threadId: string): FakeThread {
    let thread = this.threads.get(threadId);
    if (!thread) {
      const now = Math.floor(Date.now() / 1000);
      thread = { title: '', messages: [], createdAt: now, updatedAt: now, listed: false };
      this.threads.set(threadId, thread);
    }
    return thread;
  }

  private clearActiveTimer(): void {
    if (this.activeTurn?.timer) clearTimeout(this.activeTurn.timer);
  }

  private emitEvent(method: string, params?: unknown): void {
    this.emit('event', { method, params, receivedAt: new Date().toISOString() });
  }
}
