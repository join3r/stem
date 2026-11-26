import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  session,
  shell
} from 'electron';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { IN_WINDOW_SHORTCUTS, installAppMenu, updateAppMenu } from './app-menu';
import { installContextMenu } from './context-menu';
import { openLink, setFileViewer } from './open-link';
import { openInViewer, registerViewerScheme } from './viewer';
import { imagePreviewDataUrl } from '../server/pi/attachments';
import { electronHost } from './host';
import { setHost } from '../server/host';
import { startServer, type ServerHandle } from '../server';
import { flushLogSync, log } from '../server/log';
import { logFilePath, resolveProfileOverride } from '../server/workspace/paths';
import { bindServerChannels, handleLocal } from './ipc-bridge';
import { registerLocalIpc } from './local';
import { createMcpHost, type McpHost } from './mcp-host';
import { createExecHost, type ExecHost } from './exec-host';
import { createDesktopHarnessHost, type DesktopHarnessHost } from './harness-host';
import { createLlmHost, type LlmHost } from './llm-host';
import { createComputerHost, type ComputerHost } from './computer-host';
import { createRecorder, type Recorder } from './recorder';
import { createComputerBanner } from './computer-host/banner';
import { createBrowserHost, type BrowserHost } from './browser-host';
import { downloadFile, uploadFile } from './file-transfer';
import { BROWSER_EXTENSION_DIR, BROWSER_NATIVE_HOST_SCRIPT } from './renderer-assets';
import { createMirrorHost, type MirrorHost } from './mirror-host';
import { readMirroredFolders } from './mirror-host/store';
import { createClaudeExportHost, type ClaudeExportHost } from './claude-export';
import { createOAuthCourier, type OAuthCourier } from './oauth-courier';
import { enableGlobalShortcutPortal, isLinux, isMac, mainWindowChromeOptions, requestAttention, timeLocaleArguments } from './platform';
import { createPresenceHeartbeat, type PresenceHeartbeat } from './presence';
import { createServerProxy, type ServerProxy } from './proxy';
import { clientCredentials, resolveServerUrl } from './server-endpoint';
import { readClientSettings, seedReleaseNotesMarker } from './settings';
import { applyZoom, installZoom } from './zoom';
import { currentThemeState, nativeThemeSource, resolveWindowBackground, watchThemes } from './themes';
import { createUpdates } from './updates';
import { createQuickChat } from './quickchat';
import { loadRenderer, PRELOAD_SCRIPT } from './renderer-assets';
import { initTray } from './tray';
import { RendererPushQueue } from './ui-lifecycle';
import type { AppSettings, ConnectedFolder, MenuCommand, ThemeState } from '../shared/types';

// The Electron main process: windows, tray, the global shortcut, and app
// lifecycle. It owns nothing about chats, memory, skills or settings — it starts
// a server (src/server) and then talks to it over HTTP/SSE like any other client,
// through src/desktop/proxy.ts.
//
// Unless STEM_SERVER_URL says otherwise, in which case it starts nothing and
// connects to whatever is already running there. That the two cases differ by one
// `if` is the whole point of the split; everything past this file is identical.
//
// The dependency runs one way only. This file imports the server; nothing under
// src/server imports anything here. That rule is what makes a headless
// `stem-server` process possible, and the point of the whole split.

// Brand the app rather than inheriting Electron's defaults. setName fixes the
// app/process name and userData path; appIcon drives the dock (and, off macOS,
// the window) icon. Note: in dev the macOS menu-bar title still reads
// "Electron" — that comes from the Electron.app bundle and only changes when
// the app is packaged.
app.setName('Stem');
// Windows ties notifications and the taskbar to the Start-menu shortcut by its
// AppUserModelID, which the installer sets to the appId (electron-builder.yml).
if (process.platform === 'win32') app.setAppUserModelId('com.join3r.stem');

// Background (E2E) mode: keep a test run out of the way of whoever is using the
// machine. On macOS a launching regular app makes itself frontmost, and when it
// quits AppKit hands activation back to the previously-active app — so a suite
// that launches and closes one instance per spec repeatedly drags the user's
// screen to the Space the run started on. The accessory policy makes the app
// non-activating (and dock-less), so it never takes or hands back activation.
// Windows still open, render, and drive over CDP; they just surface with
// orderFrontRegardless (showInactive) instead of makeKeyAndOrderFront, which
// AppKit refuses for an inactive app.
//
// macOS-only by construction, and set by launchApp() (tests/e2e/electron.ts)
// rather than derived from STEM_E2E: that flag is off in real-backend mode,
// which is exactly when runs are long enough for this to matter.
const BACKGROUND = isMac && !!process.env.STEM_BACKGROUND;
if (BACKGROUND) app.setActivationPolicy('accessory');

// Install the Electron half of the host shim before anything reads a
// userData-derived path, forks a worker, or touches a secret. Everything the
// server needs from its host now goes through this one seam (src/server/host);
// headless it falls back to plain-Node defaults.
setHost(electronHost());

// Alternate profiles: `--fresh` / `--profile=<name>` (or STEM_FRESH=1 / STEM_PROFILE=<name>)
// relocate ALL app state to an isolated userData dir under a sibling "Stem Profiles/"
// container, so the first-run onboarding can be walked as a brand-new user without touching
// the real signed-in profile. Must run before anything reads a userData-derived path (all of
// paths.ts is lazy and only fires after whenReady, so here is early enough). Resolved
// exactly once — `--fresh` mints a timestamped label, so a second call would
// disagree with the first.
const profileOverride = resolveProfileOverride();
const activeProfileLabel = profileOverride?.label ?? null;
if (profileOverride) {
  mkdirSync(profileOverride.userDataDir, { recursive: true });
  app.setPath('userData', profileOverride.userDataDir);
  console.log(
    `[stem] profile "${profileOverride.label}" → userData ${profileOverride.userDataDir}`
  );
}

// One Stem per profile. A second launch hands its argv to the running instance
// and exits: `stem --quick-chat` toggles the overlay (the summon path for
// Wayland, where Electron's globalShortcut never fires — users bind a DE
// shortcut to this command), `stem --ask-window` is "Ask about this window"
// the same way, a plain `stem` reveals the main window (the
// reopen path on Linux, where the app keeps running after the main window
// closes and stock GNOME hides the tray). Must run after the profile override
// so the lock keys off the final userData path (isolated E2E/profile runs
// never deflect each other).
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();
app.on('second-instance', (_event, argv) => {
  // Ignore launches racing the whenReady bootstrap (windows not created yet).
  if (!windowsReady) return;
  if (argv.includes('--quick-chat')) quickChat.toggle();
  else if (argv.includes('--ask-window')) quickChat.askAboutWindow();
  else revealMainWindow();
});

const appIcon = nativeImage.createFromPath(join(app.getAppPath(), 'build', 'icon.png'));

// In dev, expose a CDP port so tooling (agent-browser) can attach to the UI.
// 9222 is Chrome's own remote-debugging default — the chrome-cdp skill uses it
// on the user's local Chrome — so binding it here fails with EADDRINUSE and
// stderr-spams the terminal. Use 9224 instead: reserved for Stem's dev CDP,
// no collision with Chrome or Chromium-based tooling that camps 9222/9223.
// The port isn't functionally load-bearing; a stray collision only loses
// attach-for-tooling. Attach with --port=9224 or STEM_DEVTOOLS_PORT.
if (process.env.ELECTRON_RENDERER_URL) {
  const port = process.env.STEM_DEVTOOLS_PORT ?? '9224';
  app.commandLine.appendSwitch('remote-debugging-port', port);
}

// Global shortcuts through the XDG portal on Linux — the only path that works in
// a Wayland session. Must be set here: switches are read at Chromium startup.
enableGlobalShortcutPortal();

// Stem's file viewer serves its page on its own scheme (desktop/viewer.ts):
// privileges can be granted only before the app is ready.
registerViewerScheme();

// Test seam: when STEM_E2E is set the server swaps in the hermetic FakeBackend.
// On this side it only suppresses the tray, to keep the harness's window/process
// accounting deterministic.
const E2E = !!process.env.STEM_E2E;

// ---- navigation ----

function openExternalUrl(url: string): void {
  openLink(shell, url);
}

function isAppNavigation(win: BrowserWindow, url: string): boolean {
  const current = win.webContents.getURL();
  if (!current) return false;
  try {
    const next = new URL(url);
    const cur = new URL(current);
    if (next.href === cur.href) return true;
    if (cur.protocol === 'file:' && next.protocol === 'file:' && next.pathname === cur.pathname) return true;
    return !!process.env.ELECTRON_RENDERER_URL && next.origin === cur.origin;
  } catch {
    return false;
  }
}

function installNavigationGuards(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppNavigation(win, url)) return;
    event.preventDefault();
    openExternalUrl(url);
  });
  // Ride along with the guards: every window that gets one gets the other
  // (main, Quick Chat overlay, HUD).
  installContextMenu(win.webContents, openExternalUrl);
}

// ---- the main window ----

let mainWindow: BrowserWindow | null = null;
const mainPushQueue = new RendererPushQueue();
/**
 * The theme as last read/pushed, so a window created later paints the right
 * chrome color from its first frame. Seeded before the first window exists and
 * kept current by the settings:updateTheme handler's themeChanged callback.
 */
let themeState: ThemeState = {
  selected: 'system',
  appearance: 'system',
  chatLayout: 'rows',
  chatWidth: 'comfortable',
  translucent: false,
  custom: null
};
/** Native materials follow the chosen theme; assigning only on change keeps
 *  nativeTheme's 'updated' event from echoing back into themeChanged. */
function applyNativeTheme(state: ThemeState): void {
  const source = nativeThemeSource(state);
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
}
/** True once the persistent windows exist — see the second-instance handler. */
let windowsReady = false;

// True for the brief window around summoning the overlay. Showing the overlay
// activates the app, which fires `app.on('activate')`; without this guard that
// handler would recreate a previously-closed main window (and macOS would surface
// it), so summoning Quick Chat would "also open the main app."
let summoningOverlay = false;

/**
 * Create the main window. `hidden` is for a cold `stem --quick-chat` launch (the
 * DE-bound summon path): the window still loads — the backend prewarm and every
 * push destination hang off it — but the user only sees the overlay they asked
 * for. The tray's "Open Stem", a plain `stem`, or activation reveals it.
 */
const CLEAR = '#00000000';

/**
 * The translucent window style (Settings → Appearance) is a native property of
 * the main window: sidebar vibrancy behind a clear background, which the
 * renderer's see-through chrome then shows. macOS only; elsewhere a no-op.
 */
function applyWindowStyle(win: BrowserWindow | null, state: ThemeState): void {
  if (!isMac || !win || win.isDestroyed()) return;
  win.setVibrancy(state.translucent ? 'sidebar' : null);
  win.setBackgroundColor(state.translucent ? CLEAR : resolveWindowBackground(state, nativeTheme.shouldUseDarkColors));
}

function createWindow(hidden = false): void {
  mainPushQueue.reset();
  mainWindow = new BrowserWindow({
    // In BACKGROUND mode we surface it ourselves, without activating (below).
    show: !hidden && !BACKGROUND,
    width: 1200,
    height: 820,
    // Surfaces in the macOS Window menu / Mission Control when running an alternate profile.
    title: activeProfileLabel ? `Stem — ${activeProfileLabel}` : 'Stem',
    // Inset traffic lights on macOS; the native frame elsewhere.
    ...mainWindowChromeOptions(),
    icon: appIcon,
    // Match the toolbar/chrome color so first paint doesn't flash: the theme's
    // own chrome color when one is chosen, the system appearance otherwise
    // (the renderer adapts via prefers-color-scheme / renderer/theme.ts).
    backgroundColor: resolveWindowBackground(themeState, nativeTheme.shouldUseDarkColors),
    ...(isMac && themeState.translucent ? { vibrancy: 'sidebar' as const, backgroundColor: CLEAR } : {}),
    webPreferences: {
      preload: PRELOAD_SCRIPT,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: timeLocaleArguments()
    }
  });

  if (BACKGROUND && !hidden) mainWindow.showInactive();

  installNavigationGuards(mainWindow);
  installZoom(mainWindow, isMac);

  // The renderer's HTML <title>Stem</title> otherwise clobbers the window title on
  // load; when running an alternate profile, keep the label pinned so the demo
  // window stays distinguishable in the macOS Window menu / Mission Control.
  if (activeProfileLabel) {
    const titled = mainWindow;
    titled.webContents.on('page-title-updated', (e) => {
      e.preventDefault();
      titled.setTitle(`Stem — ${activeProfileLabel}`);
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    mainPushQueue.reset();
  });

  // Follow-me pill: surface a running main-window thread's progress when you leave
  // the main window (switch Spaces/apps), and dismiss it when you return.
  mainWindow.on('blur', () => quickChat.syncMainHud());
  mainWindow.on('focus', () => quickChat.hideMainHud());
  // Clear the taskbar/urgency flash raised by requestAttention (no-op on macOS,
  // where attention is a dock bounce that clears itself).
  if (!isMac) {
    const flashed = mainWindow;
    flashed.on('focus', () => {
      if (!flashed.isDestroyed()) flashed.flashFrame(false);
    });
  }

  loadRenderer(mainWindow);
}

/** Send to the main window, deferring until React has registered its IPC
 * subscriptions (a recreated BrowserWindow can finish loading before effects run). */
function sendToMain(channel: string, payload: unknown): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  for (const message of mainPushQueue.push({ channel, payload })) {
    win.webContents.send(message.channel, message.payload);
  }
}

/** The summon key to print beside Quick Chat in the menu — only one the OS granted. */
function liveQuickChatAccelerator(): string | null {
  const status = quickChat.shortcutStatus();
  return status.registered ? status.accelerator : null;
}

/**
 * Another person's mail arrived: a system notification naming them, unless
 * Stem is in front already (the Inbox shows it). Clicking opens it.
 */
function notifyPersonMail(mail: { conversationId: string; from: string; name?: string; subject?: string; joined?: boolean }): void {
  if (E2E || !Notification.isSupported()) return;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return;
  const who = mail.name ? `${mail.name} (${mail.from})` : mail.from;
  const n = mail.joined
    ? new Notification({ title: `${who} is on Stem now`, body: 'Your mail to them is ready to send.' })
    : new Notification({ title: who, body: mail.subject ? mail.subject : 'Wrote to you on Stem.' });
  n.on('click', () => {
    revealMainWindow();
    sendToMain('mail:openConversation', { conversationId: mail.conversationId });
  });
  n.show();
}

/** Bring the main window to the front (recreating it if it was closed). */
function revealMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  const win = mainWindow!;
  if (win.isMinimized()) win.restore();
  // Never activate in background mode — revealing is what the specs exercise;
  // stealing the user's Space is not.
  if (BACKGROUND) {
    win.showInactive();
    return;
  }
  win.show();
  win.focus();
}

// Whether a newer release exists and what this install can do about it — see
// desktop/updates.ts for the auto/manual/none split. Status changes ride the
// main window's push queue like any server event, so one arriving during
// bootstrap waits for React rather than falling on the floor.
const updates = createUpdates({
  send: (status) => sendToMain('updates:status', status),
  openExternal: openExternalUrl
});

/**
 * Run a menu pick in the main window. Commands about what is on screen (the
 * composer, the selection) only make sense while the main window is the one in
 * front; picked over the Quick Chat overlay they are dropped rather than reaching
 * into a window the user is not looking at. Everything else brings the main
 * window forward first, reopening it if it was closed.
 */
function runMenuCommand(command: MenuCommand): void {
  if (command.kind === 'shortcut' && IN_WINDOW_SHORTCUTS.has(command.id)) {
    const focused = BrowserWindow.getFocusedWindow();
    if (!focused || focused !== mainWindow) return;
  } else {
    revealMainWindow();
  }
  sendToMain('menu:command', command);
}

/**
 * Check for Updates… from the menu. Unlike the background check, someone asked,
 * so every outcome gets an answer — including "nothing newer", which the
 * renderer's update prompt never shows.
 */
async function checkForUpdatesFromMenu(): Promise<void> {
  const status = await updates.check();
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const show = (options: Electron.MessageBoxOptions) =>
    parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
  if (status.state === 'error') {
    await show({ type: 'warning', message: 'Couldn’t check for updates', detail: status.error ?? undefined });
    return;
  }
  if (!status.available) {
    await show({ type: 'info', message: 'Stem is up to date', detail: `Version ${status.appVersion} is the newest.` });
    return;
  }
  const ready = status.state === 'ready' || status.mode === 'manual';
  const { response } = await show({
    type: 'info',
    message: `Stem ${status.available} is available`,
    detail: ready
      ? `You have ${status.appVersion}.`
      : `You have ${status.appVersion}. It is downloading; Stem will offer to restart when it is ready.`,
    buttons: ready ? [status.mode === 'manual' ? 'Download' : 'Restart Now', 'Later'] : ['OK'],
    defaultId: 0,
    cancelId: ready ? 1 : 0
  });
  if (ready && response === 0) await updates.install();
}

const quickChat = createQuickChat({
  mainWindow: () => mainWindow,
  sendToMain,
  revealMainWindow,
  installNavigationGuards,
  // Late-bound: the proxy only exists once the server (embedded or external) has
  // answered, and Quick Chat is created before any of that.
  invoke: (channel, args) => proxy!.invoke(channel, args),
  // Late-bound like `invoke`: the browser host starts after Quick Chat exists.
  peekBrowser: (app, title) => browserHost?.peekWindow(app, title) ?? Promise.resolve({ ready: false, page: null }),
  beginSummon: () => {
    // Cleared on the next tick, after the activation has been handled.
    summoningOverlay = true;
    setImmediate(() => {
      summoningOverlay = false;
    });
  }
});

// Last-resort diagnostics: an uncaught throw or rejection otherwise vanishes with
// the console. Log-and-continue — Electron's default for unhandledRejection is a
// warning, and killing the process over a background hiccup (a failed distill, a
// dropped watcher) would take the whole app down.
process.on('uncaughtException', (e) => {
  log('main', 'uncaughtException', { error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
});
process.on('unhandledRejection', (reason) => {
  log('main', 'unhandledRejection', {
    reason: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
  });
});

let server: ServerHandle | null = null;
let proxy: ServerProxy | null = null;
let oauthCourier: OAuthCourier | null = null;
let presence: PresenceHeartbeat | null = null;
let mcpHost: McpHost | null = null;
let execHost: ExecHost | null = null;
let harnessHost: DesktopHarnessHost | null = null;
let llmHost: LlmHost | null = null;
let computerHost: ComputerHost | null = null;
let recorder: Recorder | null = null;
let browserHost: BrowserHost | null = null;
let mirrorHost: MirrorHost | null = null;
let claudeExport: ClaudeExportHost | null = null;

/**
 * Whether the server is answering, as last reported by the proxy. Kept here
 * rather than only pushed because the first transition can happen before there
 * is a window to push to — a launch on a train discovers it is offline while
 * fetching the channel list, which is the very first thing a launch does. So the
 * windows ask (`client:connection`) and are then told (`client:connectionChanged`).
 */
let serverReachable = true;

const CLIENT_VERSION_REPORT_MS = 6 * 60 * 60 * 1000;

function reportClientVersion(): void {
  void proxy?.invoke('serverUpgrade:status', [app.getVersion()]).catch(() => undefined);
}

app.whenReady().then(async () => {
  // A file a reply links opens in Stem's own viewer when it can show it.
  setFileViewer((path) =>
    openInViewer(path, {
      heicToDataUrl: imagePreviewDataUrl,
      anyWindow: () => mainWindow ?? BrowserWindow.getAllWindows()[0] ?? null
    })
  );
  // Strict CSP for the renderer in production: only self, no remote/inline
  // script. Skipped in dev so the Vite dev server / HMR can run. Installed
  // before any window is created, so nothing can load without it.
  if (!process.env.ELECTRON_RENDERER_URL) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:"]
        }
      });
    });
  }

  if (process.platform === 'darwin' && !appIcon.isEmpty()) {
    app.dock?.setIcon(appIcon);
  }

  // Stem's own menu: every shortcut listed, and no Close Window — no ⌘W closing
  // the app's only window (or the Quick Chat overlay, which never comes back).
  // See app-menu.ts.
  installAppMenu(
    {
      command: runMenuCommand,
      toggleQuickChat: () => quickChat.toggle(),
      minimize: () => {
        if (!quickChat.minimizeFocused()) BrowserWindow.getFocusedWindow()?.minimize();
      },
      checkForUpdates: () => void checkForUpdatesFromMenu(),
      zoom: applyZoom
    },
    { canCheckForUpdates: updates.status().mode !== 'none' }
  );

  // Take this machine's own settings out of settings.json before anything can
  // rewrite that file without them. The migration runs exactly once and this is
  // the moment it has to happen by: the server sheds those keys on its next
  // write, and its next write can be triggered by anything from here on.
  await readClientSettings();
  // The stored theme, before any window is created — it decides the chrome color
  // every window is born with.
  themeState = await currentThemeState();
  applyNativeTheme(themeState);

  // Embedded by default: the server runs in this process, on its own loopback
  // socket, and we are its first client. An address from STEM_SERVER_URL or from
  // Settings → Server points at one that is already running instead, and then we
  // start nothing — same client code from the next line on, one fewer process to
  // own.
  const configured = await resolveServerUrl();
  let serverUrl: string;
  if (configured.url) {
    serverUrl = configured.url;
  } else {
    server = await startServer({
      alternateProfile: !!profileOverride,
      devUrl: process.env.ELECTRON_RENDERER_URL ?? null
    });
    // A server we started ourselves always takes a loopback port; the socket
    // bind exists for the container, where the only client is a reverse proxy.
    // Saying so beats a null dereference three frames later.
    if (!server.endpoint.url) {
      throw new Error(
        'STEM_SERVER_SOCKET makes the server listen on a Unix socket, which only a proxy can reach — ' +
          'the app cannot use its own embedded server that way. Unset it, or point Stem at a server ' +
          'in Settings → Server.'
      );
    }
    serverUrl = server.endpoint.url;
  }
  // The server publishes where it listens, never a credential — this client
  // holds its own (client.json), minting or pairing for one on first run.
  const endpoint = await clientCredentials(serverUrl, { external: !!configured.url });

  // A sign-in that ends in a browser ends in a browser HERE. When the server is
  // somebody else's process the loopback address it redirects to is this
  // machine's, not its own, so the callback has to be caught here and carried
  // back; when Stem started the server itself there is nothing to carry, and the
  // courier stays out of the way (src/desktop/oauth-courier.ts).
  oauthCourier = createOAuthCourier({
    enabled: !!configured.url,
    deliver: (redirectUri, params) => proxy!.invoke('auth:deliverCallback', [redirectUri, params]),
    openExternal: openExternalUrl
  });

  // The MCP servers pinned to THIS machine (docs/mcp-device-pinning.md). It
  // talks to the server through the proxy, and the proxy hands it every
  // addressed request off the event stream — so each is constructed with a
  // late-bound reference to the other, which is why `invoke` is a closure and
  // not the proxy itself.
  mcpHost = createMcpHost({
    invoke: (channel, args) => proxy!.invoke(channel, args),
    changed: (state) => sendToMain('mcpHost:changed', state)
  });

  // The commands the server addresses to THIS machine (run_command's `device`
  // target). Same late-bound relationship with the proxy as the MCP host's, and
  // the same off-by-default posture: until the switch in Settings is flipped on
  // this computer, every request is refused here whatever the server believes.
  // The folders THIS machine mirrors up to its server. Only when the server is
  // elsewhere: on a single machine a folder is connected directly, and this
  // whole apparatus would be a copy of a disk onto itself.
  mirrorHost = server
    ? null
    : createMirrorHost({
        invoke: (channel, args) => proxy!.invoke(channel, args),
        creds: () => endpoint
      });

  // The "Claude Code" folder's converted copy (see desktop/claude-export/): it
  // runs while that copy is connected — mirrored from here against a remote
  // server, or connected directly when the server is this process.
  claudeExport = createClaudeExportHost({
    isConnected: async (outDir) =>
      server
        ? ((await proxy!.invoke('cfolders:list', [])) as ConnectedFolder[]).some((f) => f.path === outDir)
        : (await readMirroredFolders()).some((f) => f.clientPath === outDir)
  });

  execHost = createExecHost({
    invoke: (channel, args) => proxy!.invoke(channel, args),
    // A device command may have written into a mirrored folder; push it now so
    // the assistant's next read of the mirror sees what it just did.
    commandFinished: (request) => mirrorHost?.commandTouched(request.command, request.cwd),
    downloadOutbox: (id, dir, name) => downloadFile(endpoint, `stem-outbox:${id}`, dir, name),
    fileSaved: (path) => mirrorHost?.commandTouched('', dirname(path))
  });

  harnessHost = createDesktopHarnessHost({
    invoke: (channel, args) => proxy!.invoke(channel, args)
  });

  // The model servers (LM Studio, Ollama, …) a provider in Settings says run on
  // THIS computer. No switch: it only reaches this machine's own network, and
  // only the model-API paths (see llm-host/index.ts).
  llmHost = createLlmHost({ invoke: (channel, args) => proxy!.invoke(channel, args) });

  // The screen actions the server addresses to THIS Mac (a persona's
  // `computer` tool). Same posture as the hosts above: off until the switch
  // in Settings is flipped on this computer.
  computerHost = createComputerHost({
    invoke: (channel, args) => proxy!.invoke(channel, args),
    banner: createComputerBanner()
  });

  // The skill recorder: the person's own demonstration, written up as a skill
  // by the server (skills:record). Needs no switch — it records only after
  // Record is pressed, and shows the pill the whole time.
  recorder = createRecorder({
    invoke: (channel, args) => proxy!.invoke(channel, args),
    send: (state) => sendToMain('recorder:state', state),
    openSheet: () => sendToMain('recorder:openSheet', undefined),
    // Minimized, not hidden: a hidden window leaves Stem looking windowless,
    // and window managers that quit windowless apps (Supercharge and the like)
    // quit it two seconds into the recording.
    hideMain: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
    },
    revealMain: () => revealMainWindow()
  });
  recorder.registerShortcut();

  // The browser actions the server addresses to THIS Mac (the `browser` tool),
  // handed to the Stem extension through its native-messaging host. Off until
  // the switch in Settings is flipped on this computer.
  browserHost = createBrowserHost({
    invoke: (channel, args) => proxy!.invoke(channel, args),
    uploadFile: (path) => uploadFile(endpoint, path),
    downloadOutbox: (id, dir, name) => downloadFile(endpoint, `stem-outbox:${id}`, dir, name),
    installSource: () => ({
      extensionSource: BROWSER_EXTENSION_DIR,
      hostScript: BROWSER_NATIVE_HOST_SCRIPT,
      nodeCommand: process.execPath
    }),
    copyText: (text) => clipboard.writeText(text),
    // Tests press Set up for real; it must not open the file manager or start
    // a browser on the machine running them.
    ...(E2E ? { openWith: async () => undefined } : {})
  });

  proxy = createServerProxy({
    ...endpoint,
    // The one `if` above decides this too: a server we did not start is a server
    // that may not share this disk, and paths stop meaning anything to it.
    remote: !server,
    oauthCourier,
    mcpHost,
    execHost,
    harnessHost,
    computerHost,
    browserHost,
    llmHost,
    mirrorFoldersChanged: () => void mirrorHost?.foldersChanged(),
    sendToMain,
    sendToOverlay: (channel, payload) => quickChat.sendToOverlay(channel, payload),
    revealIfOwns: (threadId) => quickChat.revealIfOwns(threadId),
    routeBackendEvent: (event) => void quickChat.routeBackendEvent(event),
    hudDisconnected: () => quickChat.disconnectHud(),
    hudSnapshot: (deviceId, turns) => quickChat.reconcileHud(deviceId, turns),
    turnSubmitted: (input) => quickChat.submitHudTurn(input),
    turnAccepted: (turnId) => quickChat.acceptHudTurn(turnId),
    turnAbandoned: (turnId) => quickChat.abandonHudTurn(turnId),
    revealMainWindow,
    requestAttention: () => requestAttention(mainWindow),
    notifyPersonMail,
    threadOpened: (threadId) => quickChat.threadOpened(threadId),
    applyQuickChatSettings: (patch, next) => {
      quickChat.applySettings(patch, next);
      updateAppMenu({ quickChatAccelerator: liveQuickChatAccelerator() });
    },
    // Renderer recovery keeps its existing replay order. The HUD uses the
    // separate post-replay snapshot above, with authenticated device identity.
    resync: () => sendToMain('client:resync', undefined),
    liveTurns: (turns) => sendToMain('client:liveTurns', turns),
    // Both windows compose, so both have to stop composing. The overlay is not
    // on the push queue's path (it is created up front and only ever hidden), so
    // it is sent to directly.
    connection: (reachable) => {
      if (reachable && !serverReachable && !server) reportClientVersion();
      serverReachable = reachable;
      sendToMain('client:connectionChanged', reachable);
      quickChat.sendToOverlay('client:connectionChanged', reachable);
      // A server that went away and came back may have gained, lost or edited a
      // server pinned here while we could not hear about it. Asking again is
      // cheap — a spec that has not moved keeps the connection it already has.
      if (reachable) void mcpHost?.refresh();
      // Re-announce whether this machine runs commands: the server may have
      // restarted and an announcement is the only way it learns.
      if (reachable) void execHost?.refresh();
      // And whether it runs coding agents, for the same reason.
      if (reachable) void harnessHost?.refresh();
      // And whether it lets Stem drive its screen.
      if (reachable) void computerHost?.refresh();
      if (reachable) void browserHost?.refresh();
      // And reconcile + rescan the mirrored folders: edits made while the
      // stream was down are exactly what a reconnect has to catch up on.
      if (reachable) void mirrorHost?.refresh();
      if (reachable) void claudeExport?.refresh();
      // And write up a recording a quit or crash left behind on this Mac.
      if (reachable) void recorder?.recover();
    }
  });
  // Subscribe before any window exists, so nothing the server pushes during
  // bootstrap falls on the floor — there is no replay to recover it with.
  const channels = await proxy.start();

  // Everything the renderer can invoke, bound to ipcMain: every channel the
  // server says it answers, plus this machine's own handlers. Before any window
  // exists, so no renderer can race a missing channel.
  // All three windows show the palette, so all three are told at once. The
  // overlay and HUD are off the main push queue (created up front, only ever
  // hidden), so they are sent to directly.
  const themeChanged = (state: ThemeState): void => {
    if (state.translucent !== themeState.translucent) applyWindowStyle(mainWindow, state);
    themeState = state;
    applyNativeTheme(state);
    sendToMain('client:themeChanged', state);
    quickChat.sendToOverlay('client:themeChanged', state);
    quickChat.sendToHud('client:themeChanged', state);
  };
  registerLocalIpc({
    mainWindow: () => mainWindow,
    connection: () => ({ serverUrl, remote: !server, pinnedByEnv: configured.pinnedByEnv }),
    reachable: () => serverReachable,
    credentials: () => endpoint,
    settings: () => proxy!.invoke('settings:get', []) as Promise<AppSettings>,
    updates,
    mcpHost,
    execHost,
    harnessHost,
    computerHost,
    browserHost,
    recorder,
    mirrorHost,
    claudeExport: claudeExport!,
    themeChanged,
    cachedThread: (threadId) => proxy?.cachedThread(threadId),
    serverChannels: () => channels
  });
  // A theme file saved, added or removed in the themes folder is the same event
  // as picking one: every window repaints and the picker re-lists.
  watchThemes(() => void currentThemeState().then(themeChanged));
  // A theme with both palettes follows the OS appearance. The renderer watches
  // prefers-color-scheme itself, but the main process is the authority (it also
  // paints new windows' chrome from nativeTheme), so an OS flip re-pushes the
  // same state and every window re-resolves against the new appearance.
  nativeTheme.on('updated', () => {
    if (themeState.custom) themeChanged(themeState);
  });
  quickChat.registerIpc();
  // The rows ⌘1–9 open, pushed by the chat list whenever they change.
  handleLocal('menu:setChats', (_e, threadIds: string[], titles: string[]) => {
    updateAppMenu({ chats: threadIds.slice(0, 9).map((threadId, i) => ({ threadId, title: titles[i] ?? '' })) });
  });
  ipcMain.on('renderer:ready', (event) => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    for (const { channel, payload } of mainPushQueue.markReady()) win.webContents.send(channel, payload);
  });
  bindServerChannels(channels, (channel, args) => proxy!.invoke(channel, args));
  // A remote server upgrades itself to the newest client version it hears of
  // (server/upgrade.ts), so tell it ours: now, on every reconnect, and now and
  // then for a server that never drops. A server too old to know the channel
  // refuses it, and that server is upgraded by hand.
  if (!server) {
    reportClientVersion();
    setInterval(reportClientVersion, CLIENT_VERSION_REPORT_MS).unref();
  }

  const settings = (await proxy.invoke('settings:get', [])) as AppSettings;
  // An install that has not been set up yet is owed no release notes: whatever
  // it is running is the first version this person has ever had here. Done now,
  // before any window can ask, and NOT when the wizard finishes — the wizard is
  // not the only way onboarding completes (auth adopted from an existing ~/.pi
  // counts it done during prewarm, with nobody clicking anything).
  if (!settings.onboarding.completed) await seedReleaseNotesMarker();

  // A cold `stem --quick-chat` must land on the overlay, not the main window:
  // that command IS the shortcut on Wayland (see the second-instance handler),
  // and pressing it with Stem closed should feel the same as pressing it with
  // Stem running. The overlay is summoned once it exists, below.
  // `--ask-window` cold: there is no helper warm yet, so it is a plain summon.
  const coldSummon = process.argv.includes('--quick-chat') || process.argv.includes('--ask-window');
  createWindow(coldSummon);
  // Eagerly spawn pi + connect MCP once the window has painted, so the first prompt
  // doesn't pay backend cold-start. did-finish-load keeps the spawn + MCP child
  // processes off the first-paint path. Fire-and-forget; races harmlessly with the
  // renderer's listModels warm.
  // Only for a server we started: an external one warms itself when it feels
  // like it, and there is no channel to ask (prewarm is a lever for a host, not
  // something an authenticated client should be able to trigger).
  mainWindow?.webContents.once('did-finish-load', () => {
    void server?.prewarm();
    // The same bargain, for the MCP servers pinned to this machine: everything
    // already approved here connects now rather than on first use (⑥), and it
    // waits for the first paint for the same reason the prewarm does — these are
    // child processes too. Unapproved specs start nothing and raise nothing;
    // they wait in the Manage panel.
    void mcpHost?.start();
    void execHost?.start();
    void harnessHost?.start();
    void computerHost?.start();
    void browserHost?.start();
    void mirrorHost?.start();
    void claudeExport?.refresh();
  });

  quickChat.start(settings.quickChat);
  updateAppMenu({ quickChatAccelerator: liveQuickChatAccelerator() });
  // After the windows exist and the first prompt's warm-up is on its way; the
  // first check waits a further beat inside (FIRST_CHECK_DELAY_MS).
  updates.start();

  // Tell the server somebody is at this machine, so it doesn't wake a phone for
  // something already on screen here. Over the proxy like every other call, which
  // is what makes it work identically against the server in this process and one
  // across the internet — and what makes the report carry this client's identity,
  // since the far side takes the device from the bearer token and not from us.
  presence = createPresenceHeartbeat({
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
    report: (idleSeconds) => proxy!.invoke('devices:presence', [idleSeconds])
  });
  presence.start();
  windowsReady = true;
  if (coldSummon) quickChat.toggle();
  // Linux-only for now: the tray is the discoverable summon/quit affordance where
  // there's no dock and (on Wayland) no working global shortcut. Skipped under
  // STEM_E2E to keep the harness's window/process accounting deterministic.
  if (isLinux && !E2E) {
    initTray({
      icon: appIcon,
      onToggleQuickChat: () => quickChat.toggle(),
      onOpenStem: revealMainWindow
    });
  }

  app.on('activate', () => {
    // Don't recreate the main window when the activation was triggered by summoning
    // the Quick Chat overlay — that would reopen a closed main window unbidden.
    if (summoningOverlay || quickChat.overlayVisible()) return;
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  });
}).catch((error) => {
  console.error('Failed to start Stem:', error);
  app.quit();
});

// Shut the server down gracefully before quitting. preventDefault + await gives
// it a window to drain in-flight work, then we exit for real (shutdown has its
// own SIGKILL backstop).
let quitting = false;
let quitWatchdog: NodeJS.Timeout | null = null;
app.on('before-quit', (event) => {
  if (quitting) return;
  armQuitWatchdog();
  updates.close();
  presence?.close();
  proxy?.close();
  oauthCourier?.close();
  // Before the early return below: an MCP server pinned here is a child of THIS
  // process whether or not Stem also runs the server, and quitting without
  // killing it leaves somebody's filesystem server running with no parent.
  mcpHost?.close();
  // Same argument for a coding agent's adapter processes: cancel gracefully and
  // close; the sessions themselves survive on this disk.
  void harnessHost?.close();
  llmHost?.close();
  // And a screen run: the helper is a child of this process too.
  computerHost?.close();
  // And the browser host's socket: the extension's native host retries until Stem is back.
  browserHost?.close();
  // And a recording in progress: its helper is a child too; its folder stays for recover().
  recorder?.close();
  claudeExport?.close();
  // And the "Ask about this window" helper.
  quickChat.stop();
  // Nothing to drain when the server is somebody else's process.
  if (!server) return;
  event.preventDefault();
  quitting = true;
  server.shutdown().finally(() => app.exit(0));
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

// The wedged quit itself: after 'exit', Electron frees Node's environment, and
// Node's handle cleanup spins the event loop until every in-flight request is
// done. A DNS lookup is a blocking getaddrinfo() on a libuv worker that can't be
// cancelled once it runs, and when the Mac's resolver hangs (offline, after a
// sleep or network change; the server proxy and heartbeats keep retrying then)
// it never comes back, so the process sits there with every window gone. JS is
// over by then, so the watchdog timer above can't fire, and process.exit is
// a no-op mid-teardown. With a lookup still pending, finish the job ourselves;
// with none, the normal teardown runs as before.
const DNS_REQUESTS = new Set(['GetAddrInfoReqWrap', 'GetNameInfoReqWrap']);
process.on('exit', () => {
  const lookups = process.getActiveResourcesInfo().filter((name) => DNS_REQUESTS.has(name)).length;
  if (lookups === 0) return;
  flushLogSync();
  try {
    appendFileSync(
      logFilePath(),
      `${new Date().toISOString()} [app] quit: ${lookups} DNS lookup(s) still in flight would hold the exit, killing it\n`
    );
  } catch {
    // quiet: the line is for diagnosis only.
  }
  process.kill(process.pid, 'SIGKILL');
});

// A quit that never finishes leaves Stem half-alive: its hosts are closed but
// the process stays, and the only way out is Force Quit. Seen on the Mac after
// long uptimes, with the hosts' close lines in the log and nothing after — so
// whatever holds the process is past our own teardown. The cause found so far
// (a DNS lookup holding Node's exit) is handled by the 'exit' hook below; this
// stays for anything else. Past the deadline, write down what is
// still alive for the next diagnosis and exit anyway. The embedded server gets
// longer: its drain is legitimate work with its own SIGKILL backstop.
const QUIT_DEADLINE_MS = 8_000;
const QUIT_DEADLINE_WITH_SERVER_MS = 30_000;

function armQuitWatchdog(): void {
  if (quitWatchdog) return;
  const startedAt = Date.now();
  log('app', 'quitting');
  armQuitSentinel(server ? QUIT_DEADLINE_WITH_SERVER_MS : QUIT_DEADLINE_MS);
  // Not unref'd: holding the loop open is what lets it fire when nothing else does.
  quitWatchdog = setTimeout(
    () => {
      try {
        const windows = BrowserWindow.getAllWindows().map((w) => ({
          title: w.getTitle(),
          visible: w.isVisible(),
          url: w.webContents.isDestroyed() ? null : w.webContents.getURL().slice(0, 120),
          crashed: w.webContents.isDestroyed() ? null : w.webContents.isCrashed()
        }));
        const line = `${new Date().toISOString()} [app] quit stalled, exiting anyway ${JSON.stringify({
          waitedMs: Date.now() - startedAt,
          windows,
          resources: process.getActiveResourcesInfo()
        })}\n`;
        // Sync on purpose: the async logger's queue would die with the exit below.
        appendFileSync(logFilePath(), line);
      } catch {
        // quiet: the report is a nicety; the exit below is the point.
      }
      app.exit(0);
    },
    server ? QUIT_DEADLINE_WITH_SERVER_MS : QUIT_DEADLINE_MS
  );
}

// The timer above needs this process's main thread; a quit wedged in native
// code (or a JS loop) never runs it. So a detached shell watches from outside:
// a few seconds past the in-process deadline, if this pid is still here it
// samples every thread's native stack into quit-stall-sample.txt beside
// stem.log (macOS), notes it in stem.log, and kills the process — what the
// user would otherwise do by hand with Force Quit, minus the evidence loss.
function armQuitSentinel(deadlineMs: number): void {
  if (process.platform === 'win32') return;
  try {
    const logFile = logFilePath();
    const sampleFile = join(dirname(logFile), 'quit-stall-sample.txt');
    const graceS = Math.ceil(deadlineMs / 1000) + 4;
    const script = [
      `sleep ${graceS}`,
      'kill -0 "$P" 2>/dev/null || exit 0',
      '[ -x /usr/bin/sample ] && /usr/bin/sample "$P" 3 -file "$SAMPLE" >/dev/null 2>&1',
      'printf "%s [app] quit wedged, killed by the sentinel (native stacks in %s)\\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$SAMPLE" >> "$LOG"',
      'kill -9 "$P" 2>/dev/null'
    ].join('; ');
    const child = spawn('/bin/sh', ['-c', script], {
      detached: true,
      stdio: 'ignore',
      env: { P: String(process.pid), LOG: logFile, SAMPLE: sampleFile, PATH: '/usr/bin:/bin' }
    });
    child.unref();
  } catch {
    // quiet: no sentinel just means a wedged quit needs Force Quit, as before.
  }
}

app.on('window-all-closed', () => {
  // Dead-in-practice by design: the overlay + HUD windows are created at startup
  // and only ever hidden, so this event can't fire while they exist. Closing the
  // main window therefore leaves Stem running on every platform — on Linux the
  // way back in is the tray, `stem` (second-instance reveal), or `stem
  // --quick-chat`; quitting is the tray's Quit item. Kept as the standard idiom
  // for the day the persistent windows become closable.
  if (process.platform !== 'darwin') app.quit();
});
