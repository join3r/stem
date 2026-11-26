import { clipboard, ClipboardItem, dialog, nativeImage, shell, type BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';
import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setServerFileActions } from '../context-menu';
import { handleLocal, handleLocalFrom } from '../ipc-bridge';
import { quickChatPictures, setStagedPictureDiscard } from '../quickchat/staged-pictures';
import { log } from '../../server/log';
import { openFilesItem, openLink } from '../open-link';
import { filesPlaceRel, isSafeRel, SCRATCH_PREFIX } from '../../shared/files-links';
import { ensureFilesRoot, filePathWithin } from '../../server/files/store';
import { isUploadHandle } from '../../server/files/staging';
import { imagePreviewDataUrl, imagePreviewFromBytes } from '../../server/pi/attachments';
import { connectedFolderPath } from '../../server/workspace/connected-folders';
import { sampleFolder } from '../../server/connected-folders/sample';
import { workspaceRoot } from '../../server/workspace/paths';
import { exportState } from '../../server/workspace/state-transfer';
import { readClientIdentity, storedServerUrl } from '../client-store';
import { cancelDictation, dictationAudio, dictationLanguages, startDictation, stopDictation } from '../dictation';
import { discardUpload, downloadFile } from '../file-transfer';
import { stageAttachment } from '../proxy';
import { markReleaseNotesRead, releaseNotesSnapshot } from '../release-notes';
import { downloadsDir, saveAudioToDownloads, saveImageToDownloads } from '../save-image';
import { pairWithServer, useBuiltInServer, type ServerCredentials } from '../server-endpoint';
import { updateClientReleaseNotes, updateClientTheme, updateClientUpdates, withClientSettings } from '../settings';
import { currentThemeState, ensureThemesDir, listThemes } from '../themes';
import type { McpHost } from '../mcp-host';
import type { ExecHost, ExecHostLocalState } from '../exec-host';
import type { DesktopHarnessHost } from '../harness-host';
import type { ComputerHost, ComputerHostLocalState } from '../computer-host';
import type { BrowserHost } from '../browser-host';
import type { Recorder } from '../recorder';
import type { BrowserHostLocalState } from '../../shared/types';
import type { HarnessHostLocalState } from '../../shared/types';
import type { MirrorFolderLocalState, MirrorHost } from '../mirror-host';
import type { ClaudeExportHost } from '../claude-export';
import type { Updates } from '../updates';
import type {
  AppSettings,
  ClientInfo,
  McpHostLocalState,
  ReleaseNotesSettings,
  StateExportReport,
  ThemeSettings,
  ThemeState,
  TurnAttachment,
  UpdatesSettings
} from '../../shared/types';

// Handlers that act on THIS machine — a native picker, a file manager, a local
// image read — and so can never be answered by a server that might be somewhere
// else. They were `dialog`/`shell` calls sitting among the server's handlers in
// ipc/workspace.ts and files/store.ts; the split is what separated them.
//
// Phase 2 adds two more families for the same reason, neither of which touches a
// window. Which server this client talks to is not a question the server being
// replaced can be asked. And the "what's new" popup is decided entirely from the
// version installed HERE and the RELEASE_NOTES.md shipped beside it, so a server
// with two Macs on two builds has no single correct answer to give.
//
// Three of them reveal a path the SERVER knows: files:reveal, cfolders:reveal and
// cfolders:revealWorkspace. They resolve it by calling into the server's path
// helpers directly rather than over the transport, because the answer is only
// ever useful when both halves share a filesystem — which is exactly the case
// where the direct call is correct.
//
// When they do not share one, those three have no honest answer, and they say so
// rather than opening a folder. The path they would resolve exists on THIS
// machine too — an empty workspace this client never uses — so quietly revealing
// it would show the user a folder that looks like theirs and contains none of
// their files. The renderer hides the buttons entirely (see
// hooks/useRemoteServer.ts); this refusal is what stands behind that, so a stale
// window or a future call site cannot get the wrong folder either.
//
// files:download is the affordance that replaces them: the server streams the
// file down GET /files/<rel> and it lands in this machine's Downloads folder,
// which is a place that does exist here. It goes over the socket in both
// deployments rather than shortcutting a local copy — one path, tested by
// everybody who presses the button.
//
// The mcpHost:* family joins them for the sharpest version of the same reason.
// Whether a spec may spawn a process on this computer is a decision made on this
// computer and recorded here (src/desktop/mcp-host/approvals.ts); a channel that
// asked the server for it would be asking the machine holding the spec whether
// the spec is allowed, which is the question ④ exists to move. It also means the
// panel keeps working when the machine hosting a server is a phone or a build
// too old to know these channels: the answer for THIS machine never left it.

export interface LocalIpcDeps {
  /** Picker parent. Null only if the main window was closed mid-flight. */
  mainWindow(): BrowserWindow | null;
  /** Where this client is connected, and whether it started that server itself. */
  connection(): { serverUrl: string; remote: boolean; pinnedByEnv: boolean };
  /** Whether the server is answering right now (see desktop/proxy.ts). */
  reachable(): boolean;
  /** Address + bearer token, for the routes that are not `POST /rpc`. */
  credentials(): ServerCredentials;
  /** The settings document, for the handlers that need the server's half of it. */
  settings(): Promise<AppSettings>;
  /** The updater for the build installed HERE (see desktop/updates.ts). */
  updates: Updates;
  /** The MCP servers pinned to this machine (see desktop/mcp-host/). */
  mcpHost: McpHost;
  /** Whether this machine accepts commands from its server (see desktop/exec-host/). */
  execHost: ExecHost;
  /** Whether this machine runs coding agents for its server (see desktop/harness-host/). */
  harnessHost: DesktopHarnessHost;
  /** Whether this Mac lets its server drive the screen (see desktop/computer-host/). */
  computerHost: ComputerHost;
  /** Whether this Mac lets its server drive its browser (see desktop/browser-host/). */
  browserHost: BrowserHost;
  /** The skill recorder: the person's own clicks and typing on this Mac (see desktop/recorder/). */
  recorder: Recorder;
  /**
   * The folders THIS machine mirrors to its server (see desktop/mirror-host/).
   * Null when the server runs on this computer — a folder here is connected
   * directly then, and mirroring it to itself would be a copy with no purpose.
   */
  mirrorHost: MirrorHost | null;
  /** The "Claude Code" folder's converted copy on this machine (see desktop/claude-export/). */
  claudeExport: ClaudeExportHost;
  /** The theme changed: push the new state to all three windows at once. */
  themeChanged(state: ThemeState): void;
  /** The offline cache's copy of a transcript (see ServerProxy.cachedThread). */
  cachedThread(threadId: string): unknown;
  /** The channels the server listed at connect time (GET /channels). */
  serverChannels(): readonly string[];
}

export function registerLocalIpc(deps: LocalIpcDeps): void {
  /** Identity + connection, re-read each time so a fresh pairing shows at once. */
  async function clientInfo(): Promise<ClientInfo> {
    const [identity, configuredUrl] = await Promise.all([readClientIdentity(), storedServerUrl()]);
    return { deviceId: identity?.deviceId ?? null, configuredUrl, ...deps.connection() };
  }

  // Who this client is. Deliberately answered here and not by the server: what
  // the server knows about "the device asking" is one id it resolved from a
  // bearer token (see ipc/guard.ts), and every fact here — the configured URL,
  // whether we can reach it — is about this machine and not in that. It is
  // what lets Settings → Server → Devices point at your own row instead of offering to
  // revoke the credential you are holding.
  handleLocal('client:info', clientInfo);

  // Is the server answering? A window asks once on mount and is pushed every
  // change afterwards (`client:connectionChanged`). It has to be askable and not
  // only pushable, because the first answer can be settled before any window
  // exists: a launch with no network finds out while fetching the channel list,
  // which happens before the first BrowserWindow is created.
  //
  // Deliberately client-owned, and obviously so: a server cannot be asked
  // whether it can be reached.
  handleLocal('client:connection', () => ({ reachable: deps.reachable() }));

  // The offline cache's copy of one transcript, read off this disk. The sidebar
  // shows it the moment a chat is clicked while the server's own answer is on
  // its way — on a slow link, or one busy streaming two running chats, that
  // round trip is seconds the person used to stare at the previous chat for.
  handleLocal('chats:cached', (_e, threadId: string) => deps.cachedThread(threadId) ?? null);

  // What the server answers, for features a window must not offer to an older
  // server (a desktop updates itself; the server it talks to may not have). The
  // chat queue asks before turning Enter-while-running into chats:enqueue.
  handleLocal('client:serverChannels', () => [...deps.serverChannels()]);

  // Settings → Server. Pairing is the whole act: the address and the credential
  // are written together, because a token means nothing to a server that never
  // issued it. Nothing re-points at runtime — the event stream, the bound channel
  // list and every cached surface hang off the connection made at startup — so
  // this deliberately only changes what the NEXT launch will do, and the pane
  // says so rather than pretending otherwise.
  handleLocal('client:pair', async (_e, url: string, code: string): Promise<ClientInfo> => {
    await pairWithServer(url, code);
    return clientInfo();
  });
  handleLocal('client:useBuiltIn', async (): Promise<ClientInfo> => {
    await useBuiltInServer();
    return clientInfo();
  });

  // "What's new": the snapshot carries the whole decision (which sections are
  // unseen, and the silent marker advance when the popup is switched off), so the
  // renderer only has to render what it's handed. Onboarding is the one input
  // that isn't this machine's — the wizard is about the Stem account, not the
  // laptop — so it comes off the server's settings document.
  handleLocal('releaseNotes:get', async () =>
    releaseNotesSnapshot((await deps.settings()).onboarding.completed)
  );
  handleLocal('releaseNotes:markSeen', async () => {
    await markReleaseNotesRead();
  });
  handleLocal(
    'settings:updateReleaseNotes',
    async (_e, patch: Partial<ReleaseNotesSettings>): Promise<AppSettings> => {
      await updateClientReleaseNotes(patch);
      // The renderer is handed a whole settings document here as it is by every
      // other settings channel, which costs one round trip for the half this
      // machine doesn't own. Cheaper than a second shape for one toggle.
      return withClientSettings(await deps.settings());
    }
  );

  // Updates: client-owned for the reason the release notes are — the version a
  // new release would replace is the one installed HERE. The status is askable
  // (a window that just mounted) and pushed (`updates:status`, on every change).
  handleLocal('updates:get', () => deps.updates.status());
  handleLocal('updates:check', () => deps.updates.check());
  handleLocal('updates:install', () => deps.updates.install());
  handleLocal(
    'settings:updateUpdates',
    async (_e, patch: Partial<UpdatesSettings>): Promise<AppSettings> => {
      await updateClientUpdates(patch);
      return withClientSettings(await deps.settings());
    }
  );

  // The theme: client-owned end to end. The choice is in client.json and the
  // theme files are in this machine's themes folder — a look chosen for this
  // monitor is not a fact about the account (see desktop/themes.ts).
  handleLocal('theme:state', (): Promise<ThemeState> => currentThemeState());
  handleLocal('themes:list', () => listThemes());
  handleLocal('themes:reveal', async () => {
    const dir = await ensureThemesDir();
    // Opening a file manager is the one part a test run must not do — same flag
    // and reason as files:download above.
    if (!process.env.STEM_BACKGROUND) await shell.openPath(dir);
  });
  handleLocal(
    'settings:updateTheme',
    async (_e, patch: Partial<ThemeSettings>): Promise<AppSettings> => {
      await updateClientTheme(patch);
      // Re-read from disk even for an empty patch: "reload" after editing the
      // selected theme's file is this same channel with nothing in it.
      deps.themeChanged(await currentThemeState());
      return withClientSettings(await deps.settings());
    }
  );

  // The MCP servers pinned to this machine. All three of the acting channels
  // answer with the fresh state, so a window that approves something re-renders
  // from the reply instead of asking again — and the host pushes the same shape
  // on `mcpHost:changed` when a server settles on its own.
  handleLocal('mcpHost:localState', () => deps.mcpHost.localState());
  handleLocal(
    'mcpHost:approve',
    (_e, name: string, fingerprint: string): Promise<McpHostLocalState> =>
      deps.mcpHost.approve(name, fingerprint)
  );
  handleLocal('mcpHost:reject', (_e, name: string): Promise<McpHostLocalState> => deps.mcpHost.reject(name));
  handleLocal('mcpHost:test', (_e, name: string): Promise<McpHostLocalState> => deps.mcpHost.test(name));
  // Ask the server again which servers are ours. The panel calls this the moment
  // it moves one: the pin lives on the server, so a server moved ONTO this
  // machine would otherwise sit unstarted (and its approval card unshown) until
  // the next launch, and one moved OFF would keep its child running here.
  // Everything else that changes an assignment already re-asks by itself — a
  // launch, a reconnection — this is the case where the change was made here.
  handleLocal('mcpHost:refresh', async (): Promise<McpHostLocalState> => {
    await deps.mcpHost.refresh();
    return deps.mcpHost.localState();
  });

  // Whether THIS computer accepts commands from its Stem server. Client-owned
  // for the sharpest version of the mcpHost reason above: the switch is the
  // consent, so the channel that flips it must not exist anywhere but on the
  // machine consenting. The server only ever hears the announcement.
  handleLocal('execHost:localState', (): Promise<ExecHostLocalState> => deps.execHost.localState());
  handleLocal(
    'execHost:setEnabled',
    (_e, enabled: boolean): Promise<ExecHostLocalState> => deps.execHost.setEnabled(enabled)
  );

  // Whether THIS computer runs coding agents. Client-owned for exactly the
  // execHost reason above: the switch is the consent, so the channel that
  // flips it must not exist anywhere but on the machine consenting.
  handleLocal('harnessHost:localState', (): Promise<HarnessHostLocalState> => deps.harnessHost.localState());
  handleLocal(
    'harnessHost:setEnabled',
    (_e, enabled: boolean): Promise<HarnessHostLocalState> => deps.harnessHost.setEnabled(enabled)
  );

  // Whether THIS Mac lets Stem drive its screen. Client-owned for the same
  // reason: the switch is the consent, and so is the request for the macOS
  // grants, which prompt on this machine's own display.
  handleLocal('computerHost:localState', (): Promise<ComputerHostLocalState> => deps.computerHost.localState());
  handleLocal(
    'computerHost:setEnabled',
    (_e, enabled: boolean): Promise<ComputerHostLocalState> => deps.computerHost.setEnabled(enabled)
  );
  // The skill recorder: client-owned because what it records is this Mac's
  // screen; the server only ever sees the finished example (skills:record).
  handleLocal('recorder:state', () => deps.recorder.state());
  handleLocal('recorder:access', () => deps.recorder.access());
  handleLocal('recorder:start', (_e, threadId: string, draftId?: string | null) => deps.recorder.start(threadId, draftId ?? null));
  handleLocal('recorder:stop', () => deps.recorder.stop());
  handleLocal('recorder:pause', () => deps.recorder.togglePause());
  handleLocal('recorder:cancel', () => deps.recorder.cancel());
  // Dictation: client-owned because the microphone is this machine's; the
  // server only ever sees the text, once it is sent.
  handleLocal('dictation:languages', () => dictationLanguages());
  handleLocal('dictation:start', (_e, locale: string | null, model?: 'fast' | 'accurate') => startDictation(locale ?? null, model ?? 'fast'));
  handleLocal('dictation:audio', (_e, samples: unknown) => dictationAudio(samples));
  handleLocal('dictation:stop', () => stopDictation());
  handleLocal('dictation:cancel', () => cancelDictation());
  handleLocal('computerHost:requestAccess', (): Promise<ComputerHostLocalState> => deps.computerHost.requestAccess());

  // Whether THIS Mac lets Stem drive its browser, and which one. Client-owned
  // for the same reason: the switch is the consent, and Set up writes into this
  // machine's browsers.
  handleLocal('browserHost:localState', (): Promise<BrowserHostLocalState> => deps.browserHost.localState());
  handleLocal(
    'browserHost:setEnabled',
    (_e, enabled: boolean): Promise<BrowserHostLocalState> => deps.browserHost.setEnabled(enabled)
  );
  handleLocal('browserHost:choose', (_e, id: string): Promise<BrowserHostLocalState> => deps.browserHost.choose(id));
  handleLocal(
    'browserHost:rename',
    (_e, id: string, name: string): Promise<BrowserHostLocalState> => deps.browserHost.rename(id, name)
  );
  handleLocal('browserHost:forget', (_e, id: string): Promise<BrowserHostLocalState> => deps.browserHost.forget(id));
  handleLocal('browserHost:setUp', (): Promise<BrowserHostLocalState> => deps.browserHost.setUp());
  handleLocal('browserHost:openExtensions', (_e, id?: string | null): Promise<void> =>
    deps.browserHost.openExtensionsPage(id ?? undefined)
  );

  // Connect folders that live on THIS machine. Client-owned for the mcpHost
  // reason at its sharpest: the machine-local mirror list is the authority over
  // what this computer reads and uploads (see desktop/mirror-host/store.ts), so
  // the channel that appends to it must not exist anywhere but here. The picker
  // already ran (dialog:openDirectory); this takes its result.
  handleLocal('mirror:addLocal', async (_e, paths: string[]) => {
    if (!deps.mirrorHost) {
      throw new Error(
        'Stem is running on this computer — connect the folder directly instead of mirroring it to itself.'
      );
    }
    let folders: unknown = [];
    for (const path of paths) folders = await deps.mirrorHost.addFolder(path);
    return folders;
  });
  // "Suggest settings" for a folder on THIS computer that is not connected yet:
  // the server has no copy of it, so the look inside happens here and only the
  // summary (names, counts, a README excerpt) goes to the server's model call.
  handleLocal('cfolders:sampleLocal', (_e, path: string) =>
    sampleFolder(path).catch(() => {
      throw new Error('Stem could not read that folder.');
    })
  );
  // The "Claude Code" folder: no path to pick, because it is always this
  // machine's own Claude Code data. Fills the converted copy and answers where
  // it is; the wizard then connects that path the usual way (mirrored against
  // a remote server, directly on a single machine).
  handleLocal('claude:prepareLocal', async () => {
    await deps.claudeExport.prepare();
    return { path: deps.claudeExport.outDir, label: deps.claudeExport.label(!!deps.mirrorHost) };
  });
  handleLocal('mirror:localState', (): MirrorFolderLocalState[] => deps.mirrorHost?.localState() ?? []);

  // A link clicked in a chat message (file: ones cannot ride window.open — see
  // desktop/open-link.ts). Opens on THIS machine, wherever the server is.
  handleLocal('link:open', (_event, url: string) => openLink(shell, url));

  handleLocal('dialog:openFiles', () =>
    dialog
      .showOpenDialog(deps.mainWindow()!, { properties: ['openFile', 'multiSelections'] })
      .then((r) => (r.canceled ? [] : r.filePaths))
  );
  handleLocal('dialog:openDirectory', () =>
    dialog
      .showOpenDialog(deps.mainWindow()!, { properties: ['openDirectory', 'multiSelections'] })
      .then((r) => (r.canceled ? [] : r.filePaths))
  );

  /**
   * Refuse a reveal that would open the wrong machine's folder. The message is
   * written for a user because it can reach one: the renderer hides these
   * buttons when the server is elsewhere, so anybody who sees this got here
   * through a window that was open when the pairing changed.
   */
  function revealable(what: string): void {
    if (!deps.connection().remote) return;
    throw new Error(`${what} is on Stem's server, which is not this computer — there is nothing to open here.`);
  }

  /**
   * Open the Files folder in Finder/Explorer — or, given a path inside it, open
   * that subfolder, or show that file selected in its folder.
   */
  handleLocal('files:reveal', async (_e, rel?: string) => {
    revealable('Your Files folder');
    const root = await ensureFilesRoot();
    if (!rel) {
      await shell.openPath(root);
      return;
    }
    const abs = filePathWithin(rel);
    if (!abs) throw new Error('That path is not inside your Files folder.');
    const isDir = await stat(abs).then((s) => s.isDirectory(), () => false);
    if (isDir) await shell.openPath(abs);
    else shell.showItemInFolder(abs);
  });
  // Read-only, and reached from renderer/attachments.ts: a path for images the
  // user picked or dropped (on this disk), or pasted bytes for HEIC that
  // Chromium cannot paint until the OS decoder turns them into JPEG.
  handleLocal('files:preview', (_e, path: string) => imagePreviewDataUrl(path));
  // Pasted HEIC has no on-disk path; the renderer sends the bytes so Chromium
  // can show a JPEG thumbnail (it cannot paint image/heic).
  handleLocal(
    'files:previewData',
    (_e, dataBase64: string, mime?: string, name?: string) => imagePreviewFromBytes(dataBase64, mime, name)
  );

  /**
   * Fetch one file out of the server's Files folder and put it where downloads
   * go, then show it there — the two halves of what "Download" means on a desktop.
   * Answers with the path it landed at, so the renderer can name it if it wants.
   */
  handleLocal('files:download', (_e, rel: string): Promise<string> => downloadAndReveal(rel));
  // The mail composer's background upload: a file attached to a draft goes up
  // to a remote server at once, so Send carries only its handle. Against the
  // built-in server the server reads the path itself and nothing is copied.
  handleLocal('attachments:stage', (_e, att: TurnAttachment): Promise<TurnAttachment> | TurnAttachment =>
    deps.connection().remote ? stageAttachment(deps.credentials(), att) : att
  );
  // Quick Chat stages the window picture while the question is typed; a picture
  // retaken, removed or never sent is forgotten on the server at once rather
  // than left for the hour-long age sweep.
  async function discardStaged(att: TurnAttachment): Promise<void> {
    if (!deps.connection().remote || !att?.path || !isUploadHandle(att.path)) return;
    const removed = await discardUpload(deps.credentials(), att.path);
    log('uploads', 'discarded an unsent staged attachment', { name: att.name, removed });
  }
  handleLocal('attachments:discard', (_e, att: TurnAttachment): Promise<void> => {
    quickChatPictures.release(att);
    return discardStaged(att);
  });
  // Quick Chat's window picture, staged while the question is typed. Main holds
  // the handle for the calling panel: a panel closed unsent has no page left to
  // discard it, so main does (see quickchat/staged-pictures.ts).
  setStagedPictureDiscard(discardStaged);
  handleLocalFrom('quickchat:stagePicture', (sender, att: TurnAttachment): Promise<TurnAttachment> | TurnAttachment => {
    if (!deps.connection().remote) return att;
    const upload = (a: TurnAttachment) => stageAttachment(deps.credentials(), a);
    return sender ? quickChatPictures.stage(sender, att, upload) : upload(att);
  });
  async function downloadAndReveal(rel: string): Promise<string> {
    const saved = await downloadFile(deps.credentials(), rel, downloadsDir());
    // Opening a Finder window is the one part of this a test run must not do:
    // STEM_BACKGROUND is set for exactly the runs that are forbidden to take
    // activation (see BACKGROUND in desktop/index.ts, and the tray, which is
    // skipped under the same kind of flag for the same kind of reason).
    if (!process.env.STEM_BACKGROUND) shell.showItemInFolder(saved);
    return saved;
  }

  /**
   * A `files/…` link in a reply (shared/files-links.ts): fetch the file from the
   * server's Files folder into a fresh temporary folder, then treat it as a
   * clicked file: link, so a document opens and anything else is only shown.
   * A temporary folder, not Downloads: a link clicked twice must not leave two
   * copies where the user keeps their own files.
   */
  handleLocal('files:open', async (_e, rel: string): Promise<void> => {
    // The renderer checked it too; this side is the one that has to hold.
    const checked = filesPlaceRel(`files/${encodeURI(rel)}`);
    if (!checked || checked !== rel) throw new Error('That is not a file in your Files folder.');
    await fetchAndOpen(rel);
  });
  /** A `scratch/…` link: the same, from one chat's scratch folder (server/exec/scratch.ts scratchDownload). */
  handleLocal('scratch:open', async (_e, threadId: string, rel: string): Promise<void> => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId) || !isSafeRel(rel)) throw new Error('That is not a file in this chat.');
    await fetchAndOpen(`${SCRATCH_PREFIX}${threadId}/${rel}`);
  });
  async function fetchAndOpen(rel: string): Promise<void> {
    const saved = await downloadFile(deps.credentials(), rel, await mkdtemp(join(tmpdir(), 'stem-files-')));
    // Mark it as downloaded, as a browser would, so macOS applies its usual
    // checks to whatever opens it. quiet: without xattr the file still opens
    // under the document allowlist below.
    if (process.platform === 'darwin') {
      const flags = `0081;${Math.floor(Date.now() / 1000).toString(16)};Stem;`;
      await new Promise<void>((done) => execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', flags, saved], () => done()));
    }
    // Test runs must not open apps (see files:download).
    if (!process.env.STEM_BACKGROUND) openFilesItem(shell, saved);
  }

  // The right-click menu on a `files/…` or `scratch/…` link (desktop/context-menu.ts).
  setServerFileActions({
    open: fetchAndOpen,
    reveal: async (rel) => void (await downloadAndReveal(rel))
  });

  /** Save a chat image (the data URL the renderer is already showing) straight into Downloads. */
  handleLocal('image:saveToDownloads', (_e, dataUrl: string, name: string) => saveImageToDownloads(dataUrl, name));
  handleLocal('audio:saveToDownloads', (_e, dataUrl: string, name: string) => saveAudioToDownloads(dataUrl, name));

  handleLocal('image:copy', async (_e, dataUrl: string) => {
    const img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) throw new Error('Not an image.');
    // Electron 44 dropped clipboard.writeImage for the W3C-shaped write().
    // Re-encoded as PNG so a JPEG/WebP data URL lands as an image every app pastes.
    const png = new Blob([new Uint8Array(img.toPNG())], { type: 'image/png' });
    await clipboard.write([new ClipboardItem({ 'image/png': png })]);
  });

  /**
   * Write everything this Stem knows to one file: the move to another machine,
   * and the backup, which are the same act.
   *
   * Client-owned for the reason `files:reveal` is, and one more. The re-wrap at
   * the heart of it unwraps the data key through the platform's keychain, and a
   * keychain is a thing you have on the machine you are sitting at — a server in
   * a container has none, which is the whole reason the archive has to be
   * re-wrapped under a passphrase before it goes there.
   *
   * And, like the reveals, it reads the state root through the server's own path
   * helpers rather than over the transport. Which makes it correct only while
   * both halves share a disk: with the server elsewhere, those helpers resolve to
   * an empty state root on THIS machine, and the archive would be an export of
   * nothing at all wearing the name of your Stem. So it refuses, and says where
   * to run it instead.
   *
   * The passphrase arrives from the renderer and goes no further than the wrap.
   * It is not written into the archive, not logged, and not passed as an argument
   * to anything.
   */
  handleLocal(
    'stem:exportState',
    async (_e, options: { passphrase?: unknown }): Promise<StateExportReport | null> => {
      if (deps.connection().remote) {
        throw new Error(
          "This Stem's chats and memory are on its server, which is not this computer — there is nothing here to export. " +
            'Run `stem-server export` there, or back up the folder its state is mounted from.'
        );
      }
      const passphrase = typeof options?.passphrase === 'string' ? options.passphrase : '';
      // The dialog comes AFTER the passphrase check so a bad one is not found out
      // at the end of picking a place to save.
      const stamp = new Date().toISOString().slice(0, 10);
      const chosen = await dialog.showSaveDialog(deps.mainWindow()!, {
        title: 'Move or back up this Stem',
        defaultPath: join(downloadsDir(), `stem-${stamp}.tar`),
        buttonLabel: 'Export',
        filters: [{ name: 'Tar archive', extensions: ['tar'] }]
      });
      if (chosen.canceled || !chosen.filePath) return null;
      return exportState({ out: chosen.filePath, passphrase });
    }
  );

  handleLocal('cfolders:reveal', async (_e, id: string) => {
    // A folder THIS machine mirrors is the one case where the right disk is the
    // local one even against a remote server: the folder the user means is the
    // one they picked here, and this machine knows where that is.
    const mirrored = deps.mirrorHost?.localState().find((f) => f.folderId === id);
    if (mirrored) {
      await shell.openPath(mirrored.clientPath);
      return;
    }
    revealable('That folder');
    const path = await connectedFolderPath(id);
    if (path) await shell.openPath(path);
  });
  handleLocal('cfolders:revealWorkspace', () => {
    revealable("Stem's own folder");
    return shell.openPath(workspaceRoot());
  });
}
