import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { promisify } from 'node:util';
import { createGunzip, gzip } from 'node:zlib';
import { log } from '../server/log';
import {
  BROWSER_END_FRAME,
  BROWSER_REQUEST_FRAME,
  COMPUTER_END_FRAME,
  COMPUTER_REQUEST_FRAME,
  EXEC_REQUEST_FRAME,
  EXEC_SAVE_FRAME,
  HARNESS_CANCEL_FRAME,
  HARNESS_REQUEST_FRAME,
  LLM_CANCEL_FRAME,
  LLM_REQUEST_FRAME,
  MCP_ASSIGNMENTS_FRAME,
  MCP_REQUEST_FRAME,
  MIRROR_FOLDERS_FRAME,
  type AuthUiEvent,
  type BackendEventEnvelope,
  type DeviceBrowserRequest,
  type DeviceComputerRequest,
  type DeviceExecRequest,
  type DeviceSaveRequest,
  type DeviceHarnessCancel,
  type DeviceHarnessRequest,
  type DeviceLlmRequest,
  type DeviceMcpRequest,
  type ExecApprovalRequest,
  type HarnessApprovalRequest,
  type MailComposeInput,
  type RecordingExample,
  type QuickChatSettings,
  type StartTurnInput,
  type StartTurnResult,
  type LiveTurnInfo,
  type TurnAttachment
} from '../shared/types';
import { convertHeicAttachment, convertHeicAttachments } from '../server/pi/heic';
import { isUploadHandle } from '../server/files/staging';
import type { ServerCredentials } from './server-endpoint';
import { uploadBytes, uploadFile } from './file-transfer';
import { MAIL_DELTA_HEADER, MAIL_DELTA_VALUE } from '../shared/mail-delta';
import { RPC_FEATURE_GZIP_BODY } from '../shared/rpc-features';
import { createOfflineCache } from './offline-cache';
import type { OAuthCourier } from './oauth-courier';
import { updateClientQuickChat, withClientSettings } from './settings';

// The desktop's half of the wire. Everything the renderer asks for that this
// machine cannot answer itself leaves through here as `POST /rpc`, and everything
// the server pushes arrives here on one SSE stream and is fanned out to the three
// windows.
//
// Embedded or remote, it is the same socket. The server usually runs in this very
// process (started at boot unless STEM_SERVER_URL points elsewhere), and there is
// deliberately NO short-circuit for that case: a turn typed at the desk is
// serialized, written to a loopback socket, read back and parsed, exactly as it
// would be from a VPS. A fast path only the embedded deployment takes is a path
// the remote deployment never gets tested on.
//
// ---------------------------------------------------------------------------
//
// Which side answers a channel. Three buckets, and the middle one is the reason
// this file exists rather than a switch somewhere:
//
// CLIENT-OWNED — never registered on the server, never on the wire. They act on
// THIS machine, so a server that might be elsewhere cannot answer them:
//
//   client:info                                  this client's device id and where
//                                                it is connected — the server has
//                                                no notion of who is calling
//   client:pair, client:useBuiltIn               changing which server this client
//                                                talks to. Answered here for the
//                                                obvious reason: the server being
//                                                replaced cannot broker it
//   releaseNotes:get, releaseNotes:markSeen,     the "what's new" popup, decided
//   settings:updateReleaseNotes                  from the version installed HERE
//                                                and the notes shipped beside it
//   updates:get, updates:check,                  whether a newer release exists
//   updates:install, settings:updateUpdates      and what to do about it — a fact
//                                                about the build installed HERE
//                                                (see desktop/updates.ts)
//   dialog:openFiles, dialog:openDirectory       native pickers
//   cfolders:sampleLocal                         a look inside a folder on THIS
//                                                disk, for "Suggest settings"
//   link:open                                    a chat link, opened on THIS
//                                                machine (desktop/open-link.ts)
//   files:reveal, files:preview, files:previewData
//                                                shell.showItemInFolder; preview
//                                                reads an image path (or pasted
//                                                bytes) that, by construction, is
//                                                on the client's own disk (the
//                                                `att.path` / dataBase64 branches
//                                                of renderer/attachments.ts)
//   files:download                               GET /files/<rel>, saved into this
//                                                machine's Downloads folder and
//                                                shown there. Not an RPC: the file
//                                                streams, and where it lands is a
//                                                fact about this desk
//   cfolders:reveal, cfolders:revealWorkspace    shell.showItemInFolder. The PATH
//                                                comes from the server, so these
//                                                only mean anything when both
//                                                halves share a disk — and refuse
//                                                when they don't (desktop/local)
//   quickchat:*, main:reveal                     the overlay/HUD windows
//   quickchat:handoffSnapshot, renderer:ready    ipcMain.on, not invoke
//   getPathForFile                               webUtils, not a channel at all
//   pushes: quickchat:focus/adopt/sessionStarted/status/handoffRequest,
//           hud:playChime
//
//   They live in desktop/local/, desktop/quickchat/ and desktop/ipc-bridge.ts.
//
// WRAPPED — client behavior AND a server call, in a fixed order. They are
// declared as data below rather than special-cased at the call site on purpose:
// an ad-hoc `if (channel === …)` in the invoke path is how the next one appears
// without anybody deciding to add it.
//
//   chats:open                 the sidebar opening the overlay's live thread is an
//                              implicit hand-off. It runs HERE and FIRST — capture
//                              the snapshot, flip ownership through the barrier,
//                              hide the overlay, replay the buffered events — and
//                              only then is the open forwarded. Refusing it throws
//                              before anything is sent, which is how its two error
//                              strings still reach the renderer unchanged.
//   every settings:* channel   they all answer with the WHOLE settings document,
//   + auth:completeOnboarding  and part of that document lives on this machine
//                              (see ./settings.ts). So every one of them is
//                              merged on the way back — not just settings:get,
//                              or the next unrelated toggle would hand the
//                              renderer a document with the hotkey reset.
//   settings:updateQuickChat   the same merge, plus the two things that are not
//                              settings once they leave the file: the global
//                              accelerator (a grab on an OS) and the overlay's
//                              cached preferences. The machine's half of the
//                              patch is stored only after the server's half has
//                              landed, so a failed call changes neither side.
//   auth:providerLogin,        a sign-in ends in a browser, and the browser is
//   mcp:login                  HERE. Both do nothing but tell the OAuth courier
//                              that the authorization URL about to arrive on the
//                              push stream is one this machine asked for — the
//                              stream is a broadcast, and every other device
//                              paired to the same server sees it too.
//   backend:startTurn,         both carry paths to files on THIS disk, which is
//   files:add                  only a thing the server can read when it is on
//                              this disk too. When it isn't, the bytes are
//                              streamed up first and the paths are replaced with
//                              handles to them — and HEIC is decoded to JPEG on
//                              this machine (macOS sips / a PATH tool) before it
//                              goes up, so a remote Linux server never has to.
//                              See attachmentsForServer(). The REMOTE case only:
//                              a local install keeps handing over paths (its
//                              embedded server decodes HEIC itself), because
//                              copying every pasted screenshot through loopback
//                              to prove a point would be a cost with nothing on
//                              the other side of it.
//
// SERVER-OWNED — everything else (~110 channels). The server's registry IS the
// surface; this client asks for it at connect time (GET /channels) rather than
// keeping a copy, which is what lets one build talk to an embedded server and a
// standalone one.
//
// ---------------------------------------------------------------------------
//
// One more thing passes through here, and this is the only file that sees
// enough to do it: the offline cache (./offline-cache.ts). Every chats:list and
// chats:open answer is written through on its way to the renderer, and read back
// — only in the branch below where fetch itself threw — when the server cannot
// be reached at all. Remote installs only; an embedded server cannot be absent
// from the process it is running in.
//
// The two questions this file must not confuse: `deps.remote` is whether the
// server is somebody else's machine, decided once at startup and never again;
// `reachable` below is whether it is answering right now. Remote decides whether
// there is a cache; reachable decides whether it is read.

/** Origin of an external server to use instead of starting one in-process. */
export const EXTERNAL_SERVER_URL = process.env.STEM_SERVER_URL?.trim() || null;

/**
 * Deliberately generous. An RPC is not a request to a web service — it is a
 * handler that may be waiting on pi to accept a prompt, on an OAuth callback, or
 * on a model download. The timeout exists so a wedged server cannot wedge the
 * renderer forever, not to bound normal work, so it is set well past anything
 * that legitimately happens.
 */
const RPC_TIMEOUT_MS = 10 * 60_000;

/**
 * How long the reachability probe waits. A call that failed is not proof the
 * server is gone: a ten-minute RPC that ran out its deadline on a slow uplink,
 * or a socket reset mid-upload, says nothing about whether a small request gets
 * through. The banner goes up only when this probe also gets no answer.
 */
const PROBE_TIMEOUT_MS = 20_000;

/** /rpc bodies at least this big go up gzipped, to a server that reads them. */
const GZIP_BODY_MIN_BYTES = 64 * 1024;

const gzipAsync = promisify(gzip);

/** Reconnect backoff for the event stream. */
const RECONNECT_BASE_MS = 250;
const RECONNECT_MAX_MS = 10_000;

/** Backend events that mean a turn is over, however it ended. */
const SETTLED_TURN_METHODS = new Set(['turn/completed', 'turn/failed', 'turn/aborted']);

/**
 * A channel with behavior on both sides of the wire. `before` runs on this
 * machine and can refuse the call by throwing; anything it RETURNS replaces the
 * arguments that go on the wire. `after` runs once the server has answered, with
 * what it answered, and anything it returns replaces that answer on the way to
 * the renderer. Either may return nothing to leave its side alone.
 */
export interface WrappedChannel {
  before?: (args: unknown[]) => Promise<unknown[] | void> | unknown[] | void;
  after?: (args: unknown[], result: unknown) => unknown;
}

const mergeSettingsAnswer: WrappedChannel = { after: (_args, result) => withClientSettings(result) };

/**
 * Channels served stale-while-revalidate on a remote install: the cached copy
 * from the last answer is returned immediately, a fresh fetch runs behind it,
 * and the fresh answer — when it differs — reaches the main window as a
 * `cache:fresh` push (App.tsx applies it). What this buys on a slow link:
 * settings panes stop flashing their hardcoded defaults before the document
 * lands, and the sidebar paints without waiting a round trip.
 *
 * Only whole-document, argument-free reads belong here — a served answer must
 * mean the same thing regardless of caller, and a write must never be answered
 * from a cache (see offline-cache.ts).
 */
const SWR_CHANNELS = new Set(['settings:get', 'chats:list']);

/**
 * Channels whose answer is the entire settings document, and which therefore all
 * need this machine's half merged back into it. `settings:updateQuickChat` is
 * absent because it has more to do than merge, and gets its own entry below.
 */
const SETTINGS_CHANNELS = [
  'settings:get',
  'auth:completeOnboarding',
  'settings:updateWebSearch',
  'settings:updateEscapeAction',
  'settings:updateMemory',
  'settings:updateSkills',
  'settings:updateChats',
  'settings:updateTasks',
  'settings:updateDefaults',
  'settings:updateExec',
  'settings:updateHarness',
  'settings:updateChatFeatures',
  'settings:updateCustomInstructions',
  'settings:updateRetrieval'
];

/**
 * This machine's MCP host: whatever runs the servers pinned to this device
 * (docs/mcp-device-pinning.md). A dependency rather than a call into a module
 * because there is nothing to run yet — index.ts wires a stub that refuses, and
 * step 3 replaces it with the real one without this file learning anything about
 * stdio processes or HTTP clients.
 *
 * Answering is the host's job, not this file's: the reply goes back as an
 * ordinary `mcpHost:result` RPC whenever it is ready, which may be two minutes
 * from now. Nothing here waits.
 */
export interface DeviceMcpHostBinding {
  onRequest(request: DeviceMcpRequest): void;
  /**
   * What this machine is asked to host changed on the server. Carries nothing —
   * the host asks for the new list itself — so there is no payload here to be
   * wrong about.
   */
  onAssignmentsChanged(): void;
}

/**
 * This machine's exec host: whatever runs the commands the server addresses to
 * this device (run_command's `device` target). Same seam, same reasons as
 * DeviceMcpHostBinding above — the reply goes back as an ordinary
 * `execHost:result` RPC whenever it is ready, and nothing here waits.
 */
export interface DeviceExecHostBinding {
  onRequest(request: DeviceExecRequest): void;
  /** A file to fetch and write (save_file). Optional: a binding without it drops the frame. */
  onSave?(request: DeviceSaveRequest): void;
}

/**
 * Same seam for the coding agents this device runs (coding_agent's `device`
 * target). Results, events and permission asks all go back as ordinary RPCs
 * whenever they are ready; nothing here waits.
 */
export interface DeviceHarnessHostBinding {
  onRequest(request: DeviceHarnessRequest): void;
  onCancel(cancel: DeviceHarnessCancel): void;
}

/**
 * Same seam for the screen actions this Mac performs (the `computer` tool of a
 * persona pinned here). The screenshot goes back as an ordinary
 * `computerHost:result` RPC; nothing here waits.
 */
export interface DeviceComputerHostBinding {
  onRequest(request: DeviceComputerRequest): void;
  onEnd(end: { threadId: string }): void;
}

/** And for the browser actions this Mac hands to its Stem extension (the `browser` tool). */
export interface DeviceBrowserHostBinding {
  onRequest(request: DeviceBrowserRequest): void;
  onEnd(end: { threadId: string }): void;
}

export interface ProxyDeps {
  /** HUD lifecycle is separate from HTTP reachability and renderer replay. */
  hudDisconnected?(): void;
  hudSnapshot?(deviceId: string, turns: LiveTurnInfo[]): void;
  turnSubmitted?(input: StartTurnInput): void;
  turnAccepted?(turnId: string): void;
  turnAbandoned?(turnId: string): void;
  /** Origin of the server, e.g. `http://127.0.0.1:52413`. */
  url: string;
  /** This device's bearer token (the `desktop` role). */
  token: string;
  /**
   * False when the server runs in this very process, and therefore reads this
   * machine's disk. The one place that distinction changes what goes on the wire
   * (see the WRAPPED table above); everything else here is identical either way.
   */
  remote: boolean;
  /** Push to the main window through its ready-queue (see RendererPushQueue). */
  sendToMain(channel: string, payload: unknown): void;
  /** Push to the Quick Chat overlay window. */
  sendToOverlay(channel: string, payload: unknown): void;
  /** Bring the overlay back when it owns `threadId` (approval cards). */
  revealIfOwns(threadId: string | null | undefined): void;
  /** Hand a backend thread event to the overlay / HUD / main-window routing. */
  routeBackendEvent(event: BackendEventEnvelope): void;
  /** Raise + focus the main window (notify_user prominence). */
  revealMainWindow(): void;
  /** OS-level attention nudge (dock bounce / taskbar flash). */
  requestAttention(): void;
  /** A system notification for another person's mail (inter-Stem). */
  notifyPersonMail?(mail: { conversationId: string; from: string; name?: string; subject?: string; joined?: boolean }): void;
  /** The implicit Quick Chat hand-off, run before a thread is opened. */
  threadOpened(threadId: string): Promise<void>;
  /**
   * The stream came back with a gap too old to replay: everything this client
   * believes about the open thread and the chat list may be stale, and only a
   * refetch can settle it.
   */
  resync(): void;
  /**
   * Which threads the server says are still running, as of the instant this
   * stream opened. Authoritative in both directions — a thread absent from the
   * list is settled — which is what stops a turn that finished while the client
   * was away from spinning forever.
   */
  liveTurns(turns: { threadId: string; turnId: string | null }[]): void;
  /**
   * The server started or stopped answering. Fired on transitions only, and
   * decided by the transport rather than by anything in an answer: a 500 is a
   * server that is up and unhappy, which is not the same fact and must not raise
   * the same banner. Drives the offline banner, the disabled composer, and the
   * "needs the server" states in memory / skills / search.
   */
  connection(reachable: boolean): void;
  /** Catches OAuth callbacks for a server that is not on this machine. */
  oauthCourier: OAuthCourier;
  /** Runs the MCP servers pinned to this device. See DeviceMcpHostBinding. */
  mcpHost: DeviceMcpHostBinding;
  /** Runs the commands addressed to this device. See DeviceExecHostBinding. */
  execHost: DeviceExecHostBinding;
  /** Runs the coding agents addressed to this device. See DeviceHarnessHostBinding. */
  harnessHost: DeviceHarnessHostBinding;
  /** Performs the screen actions addressed to this device. See DeviceComputerHostBinding. */
  computerHost: DeviceComputerHostBinding;
  /** Hands the browser actions addressed to this device to the extension. Optional so older test fakes stand. */
  browserHost?: DeviceBrowserHostBinding;
  /** Makes the model-server requests relayed to this device. Optional so older test fakes stand. */
  llmHost?: { onRequest(request: DeviceLlmRequest): void; onCancel(cancel: { requestId: string }): void };
  /** A folder this device mirrors changed mode or was disconnected elsewhere: re-read the registry. */
  mirrorFoldersChanged?(): void;
  /** Quick Chat settings were persisted: apply the parts that are not settings. */
  applyQuickChatSettings(patch: Partial<QuickChatSettings>, next: QuickChatSettings): void;
}

export interface ServerProxy {
  /** Ask what we may call and open the event stream. Resolves once both are up. */
  start(): Promise<string[]>;
  /** Call a server channel: wrapped client behavior, then POST /rpc. */
  invoke(channel: string, args: unknown[]): Promise<unknown>;
  /**
   * The offline cache's copy of one transcript, flagged `offline`, without a
   * call on the wire — what lets the sidebar open a chat at once on a slow
   * link (the renderer still asks the server and merges its answer over it).
   * Undefined on an embedded install, which keeps no cache.
   */
  cachedThread(threadId: string): unknown;
  /** Drop the stream and stop reconnecting (quit; tests). */
  close(): void;
}

/**
 * `node:http` and `node:https` are separate modules that refuse each other's
 * URLs outright — `request()` throws ERR_INVALID_PROTOCOL rather than following
 * the scheme. `fetch` hides that, which is why only the hand-rolled event-stream
 * reader below has to care: everything else here goes through `fetch`. Same
 * dispatch as file-transfer.ts, for the same reason.
 */
/** Upload name for a decoded HEIC: the staged file holds JPEG bytes, so say so. */
function jpegName(name: string): string {
  return name.replace(/\.(heic|heif|hif)$/i, '') + '.jpg';
}

/**
 * POST a JSON body and read the whole answer, over node:http(s) rather than
 * fetch. Node's fetch drops any response whose headers take longer than five
 * minutes (undici's headersTimeout), whatever signal the caller passes, and an
 * RPC may legitimately wait that long: a sign-in waits on the person in the
 * browser. A slow ChatGPT login was cut off that way, and onboarding sat on
 * "Setting things up…" while the server finished the sign-in nobody was
 * waiting for any more. node:http has no such default; `signal` is the bound.
 */
function postJson(
  url: string,
  headers: Record<string, string>,
  body: string | Buffer,
  signal: AbortSignal
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = openStream(
      url,
      {
        method: 'POST',
        // The server gzips big answers for a caller that asks (transport/server.ts
        // sendJsonCompressed). mail:list is the whole mail store, 1.6 MB by
        // November, and every mutator answers with it: uncompressed, a send
        // waited tens of seconds on the user's uplink.
        headers: { ...headers, 'accept-encoding': 'gzip', 'content-length': String(Buffer.byteLength(body)) },
        signal
      },
      (res) => {
        const chunks: Buffer[] = [];
        const zipped = /\bgzip\b/i.test(String(res.headers['content-encoding'] ?? ''));
        const stream = zipped ? res.pipe(createGunzip()) : res;
        if (zipped) res.on('error', reject);
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        stream.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function openStream(url: string, options: Parameters<typeof httpRequest>[1], onRes: Parameters<typeof httpRequest>[2]) {
  return (url.startsWith('https:') ? httpsRequest : httpRequest)(url, options, onRes);
}

/**
 * Put one attachment on a remote server NOW and answer the attachment that
 * stands for it there (`path` = an upload handle). The mail composer calls this
 * the moment a file is attached, so pressing Send carries only handles and the
 * text: the upload happened while the user was still writing.
 *
 * Unlike attachmentsForServer, pasted bytes go up too — a screenshot paste is
 * the common case, and the whole point is that nothing heavy rides with Send.
 * HEIC is decoded first, as at send time. Throws with the file's name, so a
 * failure can be shown on its chip and tried again when the mail is sent.
 */
export async function stageAttachment(creds: ServerCredentials, att: TurnAttachment): Promise<TurnAttachment> {
  if (att.path && isUploadHandle(att.path)) return att;
  const ready = await convertHeicAttachment(att);
  if (ready.dataBase64) {
    const bytes = Buffer.from(ready.dataBase64, 'base64');
    const started = Date.now();
    log('uploads', 'staging an attachment ahead of send', { name: att.name, bytes: bytes.length });
    const handle = await uploadBytes(creds, ready !== att ? jpegName(att.name) : att.name, bytes);
    log('uploads', 'staged an attachment ahead of send', { name: att.name, ms: Date.now() - started });
    return { name: att.name, ...(ready.mime ? { mime: ready.mime } : {}), path: handle };
  }
  if (!ready.path) return att;
  return { ...ready, path: await uploadFile(creds, ready.path) };
}

export function createServerProxy(deps: ProxyDeps): ServerProxy {
  const base = deps.url.replace(/\/$/, '');
  const auth = `Bearer ${deps.token}`;

  // Only a client whose server is elsewhere can be without one. See the note
  // above, and the longer argument in offline-cache.ts.
  const cache = createOfflineCache({ enabled: deps.remote });

  /**
   * Whether the server is answering. Starts optimistic — nothing has failed yet
   * — and only ever changes on evidence from the transport: a fetch or a socket
   * that threw, or one that did not.
   */
  let reachable = true;
  /** The server reads gzipped /rpc bodies (learned from GET /channels). */
  let gzipBodies = false;
  let probing: Promise<void> | null = null;

  function learnFeatures(body: { features?: unknown } | null): void {
    gzipBodies = Array.isArray(body?.features) && body.features.includes(RPC_FEATURE_GZIP_BODY);
  }

  /**
   * Something failed on the wire; find out whether the server is actually gone
   * before telling the windows so. One small GET, one at a time: any status
   * line means it is there. Without this a single mirror upload that ran out
   * its deadline on a hospital uplink put the "can't reach its server" banner
   * up every ten minutes while everything else was answering.
   */
  function checkReachable(): void {
    if (closed || probing) return;
    probing = (async () => {
      try {
        const res = await fetch(`${base}/channels`, {
          headers: { authorization: auth },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
        });
        learnFeatures((await res.json().catch(() => null)) as { features?: unknown } | null);
        setReachable(true);
      } catch (e) {
        log('proxy', 'the reachability check got no answer', { error: String((e as Error)?.message ?? e) });
        setReachable(false);
      } finally {
        probing = null;
      }
    })();
  }

  function setReachable(next: boolean): void {
    // Tearing the stream down on quit produces exactly the error a lost server
    // does. Nobody needs to be told the connection went away as the app closes.
    if (closed || reachable === next) return;
    reachable = next;
    log('proxy', next ? 'the server is answering again' : 'the server has stopped answering');
    deps.connection(next);
    // Coming back is the moment to find out what was missed. Bounded to the
    // twenty-five most recent threads that actually changed, and debounced, so a
    // link that flaps does not turn into twenty-five fetches per flap.
    if (next) cache.schedulePrefetch(serverCall);
  }

  const signInStarted: WrappedChannel = { before: () => deps.oauthCourier.expectSignIn() };

  /**
   * Decode HEIC to JPEG on THIS machine (sips / PATH tool) so a Mac client
   * talking to a Linux server still works — the server never has to ship HEVC.
   * Then replace on-disk paths with upload handles. Remote only, like the rest
   * of the upload rewrite: an embedded server reads `att.path` itself and does
   * its own HEIC decode in resolveAttachments, so converting here would only
   * copy megabytes through loopback (the argument in file-transfer.ts).
   *
   * A decoded photo is multi-megabyte JPEG bytes, and the RPC envelope is a
   * JSON body capped at MAX_BODY_BYTES and held whole in memory on both sides —
   * two 48-megapixel photos as base64 would fail the send. So converted HEIC
   * goes up on POST /upload like any other file, and only the handle rides in
   * the envelope. Small pasted images (screenshot PNGs) stay in the envelope,
   * where they already are.
   *
   * A failure to *upload* is deliberately fatal to the call. The alternative is
   * sending the message with the attachment quietly missing, which reads to the
   * user as the assistant ignoring the thing they attached; throwing instead
   * leaves the message in the composer, with the reason on screen, ready to send
   * again. A HEIC that will not decode is left unchanged so the server can skip
   * it with a named note rather than failing the whole send.
   */
  async function attachmentsForServer(atts: TurnAttachment[]): Promise<TurnAttachment[]> {
    const converted = await convertHeicAttachments(atts);
    return Promise.all(
      converted.map(async (att, i) => {
        // Already on the server: the mail composer stages a file the moment it
        // is attached (stageAttachment below), so the send carries the handle.
        if (att.path && isUploadHandle(att.path)) return att;
        // convertHeicAttachments returns a new object only for a decoded HEIC;
        // everything else comes back as the same reference.
        if (att !== atts[i] && att.dataBase64) {
          const bytes = Buffer.from(att.dataBase64, 'base64');
          const handle = await uploadBytes({ url: base, token: deps.token }, jpegName(att.name), bytes);
          return { name: att.name, mime: att.mime, path: handle };
        }
        if (!att.path) return att;
        return { ...att, path: await uploadFile({ url: base, token: deps.token }, att.path) };
      })
    );
  }

  /** The remote half of `backend:startTurn` and `files:add`; absent when local. */
  const uploadPaths: Record<string, WrappedChannel> = {
    'backend:startTurn': {
      before: async ([input]) => {
        const turn = input as StartTurnInput;
        if (!turn?.attachments?.length) return;
        return [{ ...turn, attachments: await attachmentsForServer(turn.attachments) }];
      }
    },
    // A message queued while a reply runs is the same send, made later.
    'chats:enqueue': {
      before: async ([input]) => {
        const turn = input as StartTurnInput;
        if (!turn?.attachments?.length) return;
        return [{ ...turn, attachments: await attachmentsForServer(turn.attachments) }];
      }
    },
    'files:add': {
      before: async ([paths, subdir]) => {
        const list = paths as string[];
        if (!Array.isArray(list) || list.length === 0) return;
        const creds = { url: base, token: deps.token };
        return [await Promise.all(list.map((path) => uploadFile(creds, path))), subdir];
      }
    },
    'mail:compose': {
      before: async ([input]) => {
        const mail = input as MailComposeInput;
        if (!mail?.attachments?.length) return;
        return [{ ...mail, attachments: await attachmentsForServer(mail.attachments) }];
      }
    },
    'memory:addNote': {
      before: async ([text, attachments]) => {
        const list = attachments as TurnAttachment[] | undefined;
        if (!list?.length) return;
        return [text, await attachmentsForServer(list)];
      }
    },
    // A recording's pictures (dialogs' settings, values no text explains) are files
    // in this Mac's recordings folder; a remote server gets handles instead.
    'skills:record': {
      before: async ([threadId, example, draftId]) => {
        const ex = example as RecordingExample;
        if (!ex?.unmatched?.some((u) => u.shots.length > 0) && !ex?.steps?.some((s) => s.shot)) return;
        const creds = { url: base, token: deps.token };
        const unmatched = await Promise.all(
          ex.unmatched.map(async (u) => ({ ...u, shots: await Promise.all(u.shots.map((path) => uploadFile(creds, path))) }))
        );
        const steps = await Promise.all(ex.steps.map(async (s) => (s.shot ? { ...s, shot: await uploadFile(creds, s.shot) } : s)));
        return [threadId, { ...ex, steps, unmatched }, draftId];
      }
    },
    'mail:composeExternal': {
      before: async ([input]) => {
        const mail = input as { attachments?: TurnAttachment[] };
        if (!mail?.attachments?.length) return;
        return [{ ...mail, attachments: await attachmentsForServer(mail.attachments) }];
      }
    },
    'mail:reply': {
      before: async ([conversationId, body, attachments]) => {
        const list = attachments as TurnAttachment[] | undefined;
        if (!list?.length) return;
        return [conversationId, body, await attachmentsForServer(list)];
      }
    }
  };

  const wrapped: Readonly<Record<string, WrappedChannel>> = {
    'chats:open': {
      before: ([threadId]) => deps.threadOpened(threadId as string)
    },
    'auth:providerLogin': signInStarted,
    'mcp:login': signInStarted,
    ...(deps.remote ? uploadPaths : {}),
    ...Object.fromEntries(SETTINGS_CHANNELS.map((c) => [c, mergeSettingsAnswer])),
    'settings:updateQuickChat': {
      after: async ([patch], result) => {
        const p = patch as Partial<QuickChatSettings>;
        await updateClientQuickChat(p);
        const next = await withClientSettings(result);
        deps.applyQuickChatSettings(p, next.quickChat);
        return next;
      }
    }
  };

  // ---- POST /rpc ----

  async function post(channel: string, args: unknown[], signal?: AbortSignal): Promise<unknown> {
    let res: { status: number; text: string };
    const json = JSON.stringify({ channel, args });
    // A big body (a mirrored folder's manifest, a long pasted document) goes up
    // gzipped when the server reads that: JSON this repetitive shrinks ~13x,
    // which on a ~20 KB/s uplink is the difference between seconds and never.
    const zip = gzipBodies && Buffer.byteLength(json) >= GZIP_BODY_MIN_BYTES;
    try {
      res = await postJson(
        `${base}/rpc`,
        // Mail answers as deltas: the renderer merges them (useMail.ts).
        {
          'content-type': 'application/json',
          authorization: auth,
          [MAIL_DELTA_HEADER]: MAIL_DELTA_VALUE,
          ...(zip ? { 'content-encoding': 'gzip' } : {})
        },
        zip ? await gzipAsync(json) : json,
        // A caller's own signal (a cancellable prefetch) on top of the timeout
        // every call gets. Either one aborting aborts the request.
        signal ? AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT_MS)]) : AbortSignal.timeout(RPC_TIMEOUT_MS)
      );
    } catch (e) {
      // Nothing on the other end answered — as opposed to answering badly. This
      // is the ONLY place the cache is allowed to speak, and the reason is the
      // whole design: a server that replies with an error is a server that is
      // up, and its answer is the truth however unwelcome.
      if (signal?.aborted) throw e;
      checkReachable();
      const cached = cache.replay(channel, args);
      if (cached !== undefined) return cached;
      // Distinct from a call the server answered, and the only error shape here
      // the renderer could not have seen before the split.
      throw new Error(`Stem's server is unreachable: ${String((e as Error)?.message ?? e)}`, { cause: e });
    }
    type RpcReply = { ok?: boolean; result?: unknown; error?: string } | null;
    let body: RpcReply;
    try {
      body = JSON.parse(res.text) as RpcReply;
    } catch {
      // Not JSON: the status line below says what happened.
      body = null;
    }
    // Anything with a status line came from the server, including a 401 and a
    // 500. It is up.
    setReachable(true);
    if (res.status >= 200 && res.status < 300 && body?.ok) {
      // The server answered, so it is up. That does not make the stream healthy —
      // a dead stream means missed events — so re-open it now rather than waiting
      // out the backoff.
      if (!streamOpen) retryNow();
      cache.record(channel, args, body.result);
      return body.result;
    }
    // The server's own message, verbatim, so the renderer's error handling cannot
    // tell which side of the wire answered. The guard's `Rejected local call to X:
    // …` wording arrives here intact and is rethrown unchanged.
    throw new Error(body?.error ?? `${channel} failed (HTTP ${res.status})`);
  }

  /** post() as the cache's catch-up run wants it: cancellable, nothing wrapped. */
  const serverCall = (channel: string, args: unknown[], signal: AbortSignal): Promise<unknown> =>
    post(channel, args, signal);

  /** Run a channel's `after` hook over an answer (cached or fresh). */
  async function applyAfter(hooks: WrappedChannel | undefined, args: unknown[], result: unknown): Promise<unknown> {
    if (!hooks?.after) return result;
    const replacement = await hooks.after(args, result);
    return replacement === undefined ? result : replacement;
  }

  /**
   * Channels with a revalidating fetch already on the wire. Serving stale is
   * what makes four settings panes mounting at once cheap; this is what makes
   * them one request instead of four.
   */
  const revalidating = new Set<string>();
  /**
   * Channels asked to revalidate again while their fetch was on the wire. That
   * fetch may have been answered before whatever prompted the second ask (a
   * `chats:changed` push for a read stamp the phone just wrote), so dropping the
   * ask would leave the window on the older answer — the chat read on the phone
   * stays bold here. One more fetch after the current one covers every ask.
   */
  const revalidateAgain = new Set<string>();

  /** The background half of stale-while-revalidate: fetch, push if different. */
  function revalidate(channel: string, args: unknown[], hooks: WrappedChannel | undefined, served: unknown): void {
    if (revalidating.has(channel)) {
      revalidateAgain.add(channel);
      return;
    }
    revalidating.add(channel);
    void post(channel, args)
      .then(async (fresh) => {
        // post() fell back to replay() because the server went away mid-flight:
        // that answer IS the served copy (the flag marks it), and pushing it
        // would launder a cache read as news from the wire.
        if ((fresh as { offline?: boolean } | null)?.offline) return;
        if (JSON.stringify(fresh) === JSON.stringify(served)) return;
        deps.sendToMain('cache:fresh', { channel, result: await applyAfter(hooks, args, fresh) });
      })
      .catch(() => undefined) // post() already flipped the connection state
      .finally(() => {
        revalidating.delete(channel);
        if (!revalidateAgain.delete(channel) || !reachable) return;
        // Compared against the copy the window now holds: the answer just
        // recorded (and pushed, if it was news).
        const current = cache.peek(channel, args);
        if (current !== undefined) revalidate(channel, args, hooks, current);
      });
  }

  async function invoke(channel: string, args: unknown[]): Promise<unknown> {
    if (channel !== 'backend:startTurn' || !deps.turnSubmitted) return invokeChannel(channel, args);
    const input = { ...(args[0] as StartTurnInput), turnId: (args[0] as StartTurnInput)?.turnId || randomUUID() };
    deps.turnSubmitted?.(input);
    try {
      const result = await invokeChannel(channel, [input]) as StartTurnResult;
      if (result.handled || !result.turnId) deps.turnAbandoned?.(input.turnId);
      else deps.turnAccepted?.(input.turnId);
      return result;
    } catch (error) {
      deps.turnAbandoned?.(input.turnId);
      throw error;
    }
  }

  async function invokeChannel(channel: string, args: unknown[]): Promise<unknown> {
    const hooks = wrapped[channel];
    // A throw from `before` never reaches the wire — that is what lets a refused
    // Quick Chat hand-off cancel the open it was called for, and what makes a
    // failed upload a failed send rather than a send without its attachment.
    let outgoing = args;
    if (hooks?.before) {
      const replaced = await hooks.before(args);
      if (Array.isArray(replaced)) outgoing = replaced;
    }
    // Stale-while-revalidate: on a remote install with a warm cache, answer the
    // two whole-document reads immediately and let the wire's answer catch up
    // as a `cache:fresh` push. Only while the server is believed up — once the
    // transport has said otherwise, the offline replay path in post() owns the
    // job, with the flag that tells the renderer where the answer came from.
    if (reachable && SWR_CHANNELS.has(channel)) {
      const stale = cache.peek(channel, outgoing);
      if (stale !== undefined) {
        revalidate(channel, outgoing, hooks, stale);
        return applyAfter(hooks, args, stale);
      }
    }
    const result = await post(channel, outgoing);
    return applyAfter(hooks, args, result);
  }

  // ---- GET /events ----

  let stream: ReturnType<typeof httpRequest> | null = null;
  let streamOpen = false;
  let retryTimer: NodeJS.Timeout | null = null;
  let attempt = 0;
  let closed = false;
  /**
   * The last frame id this client has actually seen, sent back as Last-Event-ID
   * so the server can replay what was missed. A browser's EventSource keeps this
   * bookmark by itself; this reader is hand-rolled (SSE over node:http, so the
   * bearer token can ride in a header — EventSource has no way to set one), so
   * the bookkeeping is ours.
   *
   * In memory only, on purpose: a restarted client re-reads everything anyway,
   * and a bookmark that outlived the process it belongs to would ask for a replay
   * of a stream nobody is watching any more.
   */
  let lastEventId: string | null = null;

  function deliver(raw: string): void {
    let frame: { channel?: unknown; payload?: unknown };
    try {
      frame = JSON.parse(raw) as typeof frame;
    } catch {
      return; // a truncated frame is not worth taking the app down for
    }
    if (typeof frame.channel !== 'string') return;
    fanOut(frame.channel, frame.payload);
  }

  /**
   * A frame about the stream rather than about anything that happened. They are
   * told apart by SSE's own `event:` field, which a push never carries — so
   * neither can ever be mistaken for the other, however odd the payload.
   */
  function control(name: string, raw: string): void {
    let data: { head?: unknown; liveTurns?: unknown; execApprovals?: unknown; harnessApprovals?: unknown } = {};
    try {
      data = JSON.parse(raw) as typeof data;
    } catch {
      return;
    }
    // A call for the MCP servers that run on THIS machine. It arrives as a
    // control frame for two reasons that are really one: it was addressed to
    // this device, so it carries no `id:` and must not move the bookmark — the
    // next reconnect has to resume from the last real frame, not from a request
    // that was never a position in the stream — and it is not on the replay ring
    // for the same reason, so there is nothing to resume to anyway.
    if (name === MCP_REQUEST_FRAME) {
      const request = asMcpRequest(data);
      // A frame we cannot read is dropped in silence: without a requestId there
      // is nothing to answer, and the server's own timeout is what covers it.
      if (request) deps.mcpHost.onRequest(request);
      return;
    }
    // mcp.json changed in a way that changes what THIS machine runs — and it was
    // changed somewhere else: another window, a phone, the assistant. Addressed
    // and off the ring for the same reason a request is; nothing to parse,
    // because the host goes and asks.
    if (name === MCP_ASSIGNMENTS_FRAME) {
      deps.mcpHost.onAssignmentsChanged();
      return;
    }
    // A folder this machine mirrors was switched read-only ↔ writable (or
    // disconnected) somewhere — this window, a phone, another desktop. Same
    // shape as the assignments frame: nothing to parse, the host asks.
    if (name === MIRROR_FOLDERS_FRAME) {
      deps.mirrorFoldersChanged?.();
      return;
    }
    // A command for THIS machine. Addressed and off the ring exactly as an MCP
    // request is; a frame we cannot read is dropped in silence for the same
    // reason — without a requestId there is nothing to answer, and the server's
    // own timeout covers it.
    if (name === EXEC_REQUEST_FRAME) {
      const request = asExecRequest(data);
      if (request) deps.execHost.onRequest(request);
      return;
    }
    if (name === EXEC_SAVE_FRAME) {
      const request = asSaveRequest(data);
      if (request) deps.execHost.onSave?.(request);
      return;
    }
    // A coding-agent ensure/run for THIS machine, and the graceful cancel of
    // one. Addressed and off the ring like the frames above; an unreadable
    // frame is dropped silently for the same reason — without a requestId
    // there is nothing to answer, and the server's own timeouts cover it.
    if (name === HARNESS_REQUEST_FRAME) {
      const request = asHarnessRequest(data);
      if (request) deps.harnessHost.onRequest(request);
      return;
    }
    // A request for a model server reached through THIS machine, and the
    // hang-up of one. Same rules as the frames around it.
    if (name === LLM_REQUEST_FRAME) {
      const request = asLlmRequest(data);
      if (request) deps.llmHost?.onRequest(request);
      return;
    }
    if (name === LLM_CANCEL_FRAME) {
      const requestId = (data as { requestId?: unknown } | null)?.requestId;
      if (typeof requestId === 'string' && requestId) deps.llmHost?.onCancel({ requestId });
      return;
    }
    if (name === HARNESS_CANCEL_FRAME) {
      const turnId = (data as { turnId?: unknown } | null)?.turnId;
      if (typeof turnId === 'string' && turnId) deps.harnessHost.onCancel({ turnId });
      return;
    }
    // A screen action for THIS Mac, and the end of a run. Addressed and off
    // the ring like the frames above; an unreadable frame is dropped silently.
    if (name === COMPUTER_REQUEST_FRAME) {
      const request = asComputerRequest(data);
      if (request) deps.computerHost.onRequest(request);
      return;
    }
    if (name === COMPUTER_END_FRAME) {
      const threadId = (data as { threadId?: unknown } | null)?.threadId;
      if (typeof threadId === 'string' && threadId) deps.computerHost.onEnd({ threadId });
      return;
    }
    // A browser action for THIS Mac, and the end of a browser run. Same rules.
    if (name === BROWSER_REQUEST_FRAME) {
      const request = asBrowserRequest(data);
      if (request) deps.browserHost?.onRequest(request);
      return;
    }
    if (name === BROWSER_END_FRAME) {
      const threadId = (data as { threadId?: unknown } | null)?.threadId;
      if (typeof threadId === 'string' && threadId) deps.browserHost?.onEnd({ threadId });
      return;
    }
    if (name === 'hudSnapshot') {
      const snapshot = data as { deviceId?: unknown; state?: { liveTurns?: unknown } };
      if (typeof snapshot.deviceId === 'string' && Array.isArray(snapshot.state?.liveTurns)) {
        deps.hudSnapshot?.(snapshot.deviceId, snapshot.state.liveTurns as LiveTurnInfo[]);
      }
      return;
    }
    if (name === 'snapshot') {
      const turns = data.liveTurns;
      // Absent (a server with nothing to say) leaves the client's own view alone;
      // present — even empty — is the whole truth about what is running.
      if (Array.isArray(turns)) {
        deps.liveTurns(turns as { threadId: string; turnId: string | null }[]);
      }
      // Approval cards raised while this client was away, or during a gap in the
      // stream. Replayed as ordinary request frames — the card queues dedupe by
      // id, so a card we already have is not shown twice — because a request
      // frame is exactly what this is: the same question, still unanswered.
      const approvals = data.execApprovals;
      if (Array.isArray(approvals)) {
        for (const request of approvals as ExecApprovalRequest[]) {
          if (!request || typeof request.id !== 'string') continue;
          deps.sendToMain('exec:approvalRequest', request);
          deps.sendToOverlay('exec:approvalRequest', request);
        }
      }
      // Harness cards replay the same way, deduped by id in the card queues.
      const harnessApprovals = data.harnessApprovals;
      if (Array.isArray(harnessApprovals)) {
        for (const request of harnessApprovals as HarnessApprovalRequest[]) {
          if (!request || typeof request.id !== 'string') continue;
          deps.sendToMain('harness:approvalRequest', request);
          deps.sendToOverlay('harness:approvalRequest', request);
        }
      }
      return;
    }
    if (name === 'resync') {
      // Move the bookmark to where the server says we now stand BEFORE refetching:
      // the refetch is what closes the gap, and asking to replay across it again
      // on the next drop would only repeat work already done.
      if (typeof data.head === 'string') lastEventId = data.head;
      log('proxy', 'the server asked for a resync');
      deps.resync();
    }
  }

  /**
   * The frame as a request, or null when it is not one. Checked rather than
   * cast: everything else on this stream is state the client renders, and this
   * one ends in a process being spawned or a URL being opened on this machine,
   * so the shape is established before it is handed anywhere.
   */
  /** Same establish-the-shape-first rule for a harness frame. */
  function asComputerRequest(data: unknown): DeviceComputerRequest | null {
    const frame = data as Partial<DeviceComputerRequest> | null;
    if (!frame || typeof frame.requestId !== 'string' || !frame.requestId) return null;
    if (typeof frame.threadId !== 'string' || !frame.threadId) return null;
    const action = frame.action as { kind?: unknown } | undefined;
    if (!action || typeof action !== 'object' || typeof action.kind !== 'string') return null;
    // The action's fields are validated where they land (the helper refuses
    // what it cannot do); the shape here is only what the host keys off.
    return {
      requestId: frame.requestId,
      threadId: frame.threadId,
      action: frame.action!,
      ...(frame.shot === false ? { shot: false as const } : {})
    };
  }

  function asBrowserRequest(data: unknown): DeviceBrowserRequest | null {
    const frame = data as Partial<DeviceBrowserRequest> | null;
    if (!frame || typeof frame.requestId !== 'string' || !frame.requestId) return null;
    if (typeof frame.threadId !== 'string' || !frame.threadId) return null;
    const action = frame.action as { kind?: unknown } | undefined;
    if (!action || typeof action !== 'object' || typeof action.kind !== 'string') return null;
    // As with the screen: the extension refuses what it cannot do. The profile
    // and the allowed list ride along: dropped here, every action went to the
    // default profile and a persona's profile limit was never kept.
    const allowed = Array.isArray(frame.allowed)
      ? frame.allowed.filter((a): a is string => typeof a === 'string')
      : undefined;
    return {
      requestId: frame.requestId,
      threadId: frame.threadId,
      action: frame.action!,
      ...(typeof frame.profile === 'string' && frame.profile ? { profile: frame.profile } : {}),
      // A malformed list is still a limit: kept (empty), never widened to every profile.
      ...(frame.allowed !== undefined ? { allowed: allowed ?? [] } : {})
    };
  }

  function asLlmRequest(data: unknown): DeviceLlmRequest | null {
    const frame = data as Partial<DeviceLlmRequest> | null;
    if (!frame || typeof frame.requestId !== 'string' || !frame.requestId) return null;
    if (typeof frame.url !== 'string' || !frame.url) return null;
    if (frame.method !== 'GET' && frame.method !== 'POST' && frame.method !== 'OPTIONS') return null;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(frame.headers ?? {})) if (typeof v === 'string') headers[k] = v;
    return {
      requestId: frame.requestId,
      url: frame.url,
      method: frame.method,
      headers,
      ...(typeof frame.body === 'string' ? { body: frame.body } : {})
    };
  }

  function asHarnessRequest(data: unknown): DeviceHarnessRequest | null {
    const frame = data as Partial<DeviceHarnessRequest> | null;
    if (!frame || typeof frame.requestId !== 'string' || !frame.requestId) return null;
    if (typeof frame.agent !== 'string' || !frame.agent) return null;
    // The model probe names no folder: it reads the agent's advertised list
    // and spawns nothing that works in one.
    if (frame.op === 'models') return { requestId: frame.requestId, op: 'models', agent: frame.agent };
    const located = frame as Partial<Extract<DeviceHarnessRequest, { op: 'ensure' | 'run' }>>;
    if (typeof located.cwd !== 'string' || !located.cwd) return null;
    if (frame.op === 'ensure') {
      return {
        requestId: frame.requestId,
        op: 'ensure',
        agent: frame.agent,
        cwd: located.cwd,
        ...(typeof frame.sessionId === 'string' && frame.sessionId ? { sessionId: frame.sessionId } : {}),
        ...(typeof frame.model === 'string' && frame.model ? { model: frame.model } : {})
      };
    }
    if (frame.op === 'run') {
      const run = frame as Partial<Extract<DeviceHarnessRequest, { op: 'run' }>>;
      if (typeof run.sessionId !== 'string' || !run.sessionId) return null;
      if (typeof run.prompt !== 'string' || !run.prompt) return null;
      return {
        requestId: frame.requestId,
        op: 'run',
        agent: frame.agent,
        cwd: located.cwd,
        sessionId: run.sessionId,
        prompt: run.prompt,
        ...(typeof run.model === 'string' && run.model ? { model: run.model } : {}),
        ...(typeof run.maxTurnMs === 'number' && Number.isFinite(run.maxTurnMs) ? { maxTurnMs: run.maxTurnMs } : {})
      };
    }
    return null;
  }

  function asSaveRequest(data: unknown): DeviceSaveRequest | null {
    const frame = data as Partial<DeviceSaveRequest> | null;
    if (!frame || typeof frame.requestId !== 'string' || !frame.requestId) return null;
    if (typeof frame.outboxId !== 'string' || !/^[0-9a-f]{32}$/.test(frame.outboxId)) return null;
    if (typeof frame.path !== 'string' || !frame.path) return null;
    return {
      requestId: frame.requestId,
      threadId: typeof frame.threadId === 'string' ? frame.threadId : '',
      outboxId: frame.outboxId,
      path: frame.path
    };
  }

  function asExecRequest(data: unknown): DeviceExecRequest | null {
    const frame = data as Partial<DeviceExecRequest> | null;
    if (!frame || typeof frame.requestId !== 'string' || !frame.requestId) return null;
    if (typeof frame.command !== 'string' || !frame.command) return null;
    if (typeof frame.timeoutMs !== 'number' || !Number.isFinite(frame.timeoutMs)) return null;
    return {
      requestId: frame.requestId,
      threadId: typeof frame.threadId === 'string' ? frame.threadId : '',
      command: frame.command,
      timeoutMs: frame.timeoutMs,
      ...(typeof frame.cwd === 'string' && frame.cwd ? { cwd: frame.cwd } : {})
    };
  }

  /**
   * Every op the server may send, as a table rather than an `||` chain, because
   * the chain is what went wrong once: `describe` was added to the type and the
   * host, and this check — the only place a frame is read before the host sees
   * it — kept refusing it, silently, so every describe_tool on a device-hosted
   * server waited out the server's timeout for an answer that was never asked
   * for. A Record keyed on the union fails to compile the next time an op is
   * added here and forgotten there.
   */
  const MCP_REQUEST_OPS: Record<DeviceMcpRequest['op'], true> = { tools: true, call: true, describe: true };

  function asMcpRequest(data: unknown): DeviceMcpRequest | null {
    const frame = data as Partial<DeviceMcpRequest> | null;
    if (!frame || typeof frame.requestId !== 'string' || !frame.requestId) return null;
    if (typeof frame.server !== 'string' || !frame.server) return null;
    if (typeof frame.op !== 'string' || !(frame.op in MCP_REQUEST_OPS)) return null;
    // `describe` names a tool exactly as `call` does; only a listing has none.
    if (frame.op !== 'tools' && (typeof frame.tool !== 'string' || !frame.tool)) return null;
    return {
      requestId: frame.requestId,
      server: frame.server,
      op: frame.op,
      ...(frame.tool ? { tool: frame.tool } : {}),
      ...(frame.args === undefined ? {} : { args: frame.args })
    };
  }

  /**
   * Which of the desktop's three windows a push is for. This is the table that
   * used to sit behind a direct callback in index.ts; the routing decision and
   * its reasons are unchanged, it just reads from a socket now.
   */
  function fanOut(channel: string, payload: unknown): void {
    switch (channel) {
      // The backend's own event stream. The overlay may own the thread, a
      // hand-off may be buffering — all of that is client state, so the decision
      // is made here and not by the server (see quickchat/index.ts).
      case 'backend:event': {
        const event = payload as BackendEventEnvelope;
        // MCP's OAuth sign-in announces its URL down here rather than on
        // `auth:event` — a different flow, in a different file, with the same
        // loopback callback problem (see ./oauth-courier.ts).
        if (event?.method === 'mcp/login/url') {
          const url = (event.params as { url?: unknown } | undefined)?.url;
          if (typeof url === 'string') deps.oauthCourier.offer(url);
        }
        // A turn that has just ended is a thread whose transcript has changed,
        // and the cache's copy of it is now one answer short. Rather than
        // reassemble the reply from the deltas that went past — which is the
        // renderer's job, done properly, and would be a second implementation of
        // it living in the main process — ask again, debounced, so the thread you
        // were talking in a minute ago is the one that is readable on the train.
        if (SETTLED_TURN_METHODS.has(event?.method)) cache.schedulePrefetch(serverCall);
        deps.routeBackendEvent(event);
        return;
      }
      // Provider sign-in progress. The courier reads the one event that carries
      // an address a browser will be sent to; everything about the push is
      // otherwise unchanged, including that the window still gets it.
      case 'auth:event': {
        const event = payload as AuthUiEvent | undefined;
        if (event?.kind === 'auth-url') deps.oauthCourier.offer(event.url);
        deps.sendToMain(channel, payload);
        return;
      }
      // Things only a machine with a screen can do. They arrive as pushes rather
      // than as calls into this process because a server has no window to raise.
      case 'client:revealMainWindow':
        deps.revealMainWindow();
        return;
      case 'client:requestAttention':
        deps.requestAttention();
        return;
      case 'interstem:mail':
        deps.notifyPersonMail?.(payload as Parameters<NonNullable<typeof deps.notifyPersonMail>>[0]);
        deps.sendToMain(channel, payload);
        return;
      // Approval cards: both surfaces mount them, and the overlay hides itself
      // while a turn runs — bring it back when the request belongs to its thread,
      // or mounting the card would not actually make the confirmation visible.
      case 'exec:approvalRequest':
      case 'harness:approvalRequest':
      case 'mcp:adminApproval':
      case 'instructions:approvalRequest':
      case 'skills:approvalRequest':
        deps.revealIfOwns((payload as { threadId?: string } | undefined)?.threadId);
        deps.sendToMain(channel, payload);
        deps.sendToOverlay(channel, payload);
        return;
      // Resolutions and catalog/status changes: rendered by both surfaces, and
      // harmlessly ignored by whichever one has no listener mounted.
      case 'exec:approvalArmed':
      case 'exec:approvalResolved':
      case 'harness:approvalArmed':
      case 'harness:approvalResolved':
      case 'harness:progress':
      case 'mcp:adminApprovalResolved':
      case 'instructions:approvalResolved':
      case 'skills:approvalResolved':
      case 'mcp:changed':
      case 'mcp:status':
      case 'skills:changed':
      // Both windows have a composer that shows the chat's queued messages.
      case 'chats:queueChanged':
        deps.sendToMain(channel, payload);
        deps.sendToOverlay(channel, payload);
        return;
      default:
        // Everything else is main-window furniture: sign-in progress, the task
        // feed and its alerts, background-activity and model-download status.
        deps.sendToMain(channel, payload);
    }
  }

  function clearRetry(): void {
    if (retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function scheduleReconnect(): void {
    if (closed) return;
    clearRetry();
    attempt += 1;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (attempt - 1));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  }

  /**
   * Open the stream. Every handler checks it is still the current request: a
   * replaced one can fire once more on its way out, and a stale error must not
   * tear down a healthy connection.
   */
  function connect(): void {
    if (closed) return;
    clearRetry();
    stream?.destroy();
    streamOpen = false;
    const req = openStream(
      `${base}/events`,
      {
        method: 'GET',
        headers: {
          authorization: auth,
          accept: 'text/event-stream',
          // The one header that turns a reconnect into a resumption. Omitted on a
          // first connect, which is how the server knows there is no gap to fill.
          ...(lastEventId ? { 'last-event-id': lastEventId } : {})
        }
      },
      (res) => {
        if (stream !== req) return;
        if (res.statusCode !== 200) {
          // Refused, but refused BY something — the server is up and saying no,
          // which is not the offline case.
          setReachable(true);
          // 401 means this device's token is not in the registry. There is no
          // pairing UX to fall back to on the desktop (unlike the phone, which
          // stops and asks), so this is logged and retried: a server that
          // re-read its registry can still recover the connection.
          log('proxy', 'event stream refused', { status: res.statusCode });
          res.resume();
          stream = null;
          scheduleReconnect();
          return;
        }
        attempt = 0;
        streamOpen = true;
        deps.hudDisconnected?.();
        setReachable(true);
        res.setEncoding('utf8');
        let buffer = '';
        res.on('data', (chunk: string) => {
          if (stream !== req) return;
          buffer += chunk;
          let split = buffer.indexOf('\n\n');
          while (split !== -1) {
            const block = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            // Comment lines (`: keepalive`) and the `retry:` preamble carry no
            // `data:` and fall out here on their own.
            const lines = block.split('\n');
            const data = lines
              .filter((line) => line.startsWith('data: '))
              .map((line) => line.slice(6))
              .join('\n');
            const name = lines.find((line) => line.startsWith('event: '))?.slice(7);
            const id = lines.find((line) => line.startsWith('id: '))?.slice(4);
            if (data && name) control(name, data);
            else if (data) {
              deliver(data);
              // Bookmark AFTER delivering, never before: a frame that is recorded
              // as seen and then lost on the way to a window is a frame the server
              // will never send again.
              if (id) lastEventId = id;
            }
            split = buffer.indexOf('\n\n');
          }
        });
        const dropped = (): void => {
          if (stream !== req) return;
          stream = null;
          streamOpen = false;
          deps.hudDisconnected?.();
          scheduleReconnect();
        };
        res.on('end', dropped);
        res.on('error', dropped);
        res.on('close', dropped);
      }
    );
    stream = req;
    req.on('error', () => {
      if (stream !== req) return;
      stream = null;
      streamOpen = false;
      deps.hudDisconnected?.();
      // A connect that could not even be made. Note this fires on the RECONNECT,
      // not on the drop that caused it: a stream ending is routine (a proxy
      // recycling a connection, a laptop's wifi handing over) and the honest
      // test of whether the server is gone is whether we can get back to it —
      // asked with a small request, since a saturated link can time out a
      // connect while the server is answering everything else.
      checkReachable();
      scheduleReconnect();
    });
    req.end();
  }

  function retryNow(): void {
    if (closed || streamOpen) return;
    attempt = 0;
    connect();
  }

  /**
   * What this client may call, asked once at connect time.
   *
   * This is also the first thing a launch does, which makes it the first thing
   * that fails when Stem is opened somewhere with no signal — and until Phase 2
   * it failed by taking the app down, which is a poor answer for a client whose
   * whole reason to keep a cache is to be useful in exactly that moment. So a
   * remote client that has connected before falls back to the list it was given
   * last time. Every one of those channels still goes over the wire and still
   * fails; the handful that can be answered from the cache are answered, and the
   * rest say the server is unreachable, which is the truth.
   */
  async function channels(): Promise<string[]> {
    let res: Response;
    try {
      res = await fetch(`${base}/channels`, {
        headers: { authorization: auth },
        signal: AbortSignal.timeout(30_000)
      });
    } catch (e) {
      // Nothing answered. The same distinction post() makes, for the same
      // reason: a server that refuses is a server that is there.
      const remembered = cache.cachedChannels();
      if (!remembered) throw e;
      log('proxy', 'starting offline against the last known channel list', {
        channels: remembered.length
      });
      setReachable(false);
      return remembered;
    }
    const body = (await res.json().catch(() => null)) as { ok?: boolean; result?: string[]; features?: unknown } | null;
    setReachable(true);
    learnFeatures(body);
    if (!res.ok || !body?.ok || !Array.isArray(body.result)) {
      throw new Error(`Stem's server would not list its channels (HTTP ${res.status})`);
    }
    cache.rememberChannels(body.result);
    return body.result;
  }

  return {
    async start() {
      const list = await channels();
      connect();
      // The catch-up run for an ordinary launch. setReachable only fires on
      // transitions, and a client that starts connected never has one.
      if (reachable) cache.schedulePrefetch(serverCall);
      return list;
    },
    invoke,
    // replay() and not peek(): the copy goes out flagged `offline`, which is
    // what keeps the renderer from treating it as a complete, current read.
    cachedThread: (threadId) => cache.replay('chats:open', [threadId]),
    close() {
      closed = true;
      clearRetry();
      stream?.destroy();
      stream = null;
      streamOpen = false;
      // Nothing in flight for a cache may outlive the app that wanted it.
      cache.close();
    }
  };
}
