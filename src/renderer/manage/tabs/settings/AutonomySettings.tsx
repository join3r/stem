import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, X, FolderOpen, Trash2 } from 'lucide-react';
import type {
  BrowserHostLocalState,
  BrowserInfo,
  SetupBrowser,
  ComputerHostLocalState,
  DeviceInfo,
  ExecHostShellInfo,
  ExecSettings,
  LinuxComputerSetup,
  LinuxComputerSetupState,
  ScratchUsageRow,
  WindowsShell
} from '../../../../shared/types';
import { InfoTip } from '../../../ui/InfoTip';
import { useRemoteServer } from '../../../hooks/useRemoteServer';
import { DisclosureRow, RowSelect, ValueRow } from './rows';
import { COMPUTER_ALPHA_TITLE, ChatBrowserRows, ChatCodingRows, ChatComputerRows } from './ChatFeatureRows';
import {
  commandRegexError,
  MAX_COMMAND_ALLOW_RULES,
  MAX_COMMAND_PREFIX_LENGTH
} from '../../../../shared/exec-rules';
import { useManageIntent } from '../../intents';

/** Browser control runs on Macs, Windows and Linux; say which this one is. */
const IS_MAC = window.stem?.platform === 'darwin';
const MACHINE = IS_MAC ? 'Mac' : 'computer';
const SETUP_BROWSERS = IS_MAC
  ? 'Arc, Chrome, Dia and Brave'
  : window.stem?.platform === 'win32'
    ? 'Chrome, Edge, Brave and Chromium'
    : 'Chrome, Brave, Chromium and Edge';

/**
 * Linux: the GNOME Shell extension computer control runs through, and the one
 * thing to do next. GNOME loads a newly installed extension only at login.
 */
const GNOME_SETUP: Record<LinuxComputerSetupState, { ok?: true; text: string; action?: string }> = {
  ready: { ok: true, text: 'Running' },
  'not-installed': { text: 'Needed to see the screen and use the mouse and keyboard.', action: 'Install' },
  relogin: { text: 'Installed. Log out and back in so GNOME loads it.', action: 'Re-check' },
  disabled: { text: 'Turned off in GNOME’s Extensions app.', action: 'Turn on' },
  'extensions-off': { text: 'Turn on user extensions in GNOME’s Extensions app, then re-check.', action: 'Re-check' },
  error: { text: 'GNOME could not load it.', action: 'Reinstall' },
  'not-gnome': { text: 'Needs GNOME Shell; this desktop isn’t supported yet.' },
  'not-wayland': { text: 'Needs a GNOME Wayland session.' },
  'no-gjs': { text: 'Needs GNOME Shell (gjs not found).' }
};

function GnomeExtensionRow({ setup, onChange }: { setup: LinuxComputerSetup; onChange(s: ComputerHostLocalState): void }) {
  const [busy, setBusy] = useState(false);
  const shown = GNOME_SETUP[setup.state];
  return (
    <ValueRow
      label={
        <>
          GNOME extension{' '}
          <InfoTip label="About the GNOME extension">
            On Wayland, apps can’t see other windows or move the pointer, so Stem uses a small GNOME Shell
            extension. It does nothing unless computer control is running. Turn it off in GNOME’s Extensions app.
          </InfoTip>
        </>
      }
      hint={
        <span className={`perm${shown.ok ? ' ok' : ' missing'}`}>
          {shown.ok ? <Check size={12} strokeWidth={3} aria-label="ready" /> : <X size={12} strokeWidth={3} aria-label="not ready" />}
          <span>
            {shown.text}
            {setup.state === 'error' && setup.error ? ` ${setup.error}` : ''}
          </span>
        </span>
      }
    >
      {shown.action && (
        <button
          className="btn sm"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void window.stem
              .requestComputerAccess()
              .then(onChange)
              .finally(() => setBusy(false));
          }}
        >
          {shown.action}
        </button>
      )}
    </ValueRow>
  );
}

/** How long a chat's scratch folder survives being ignored. null = never sweep. */
const SCRATCH_TTLS: { label: string; days: number | null }[] = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: 'Never', days: null }
];

/** One-line meaning of each approval mode, shown under the row so the pick is legible. */
const APPROVAL_HINTS: Record<string, string> = {
  manual: 'Allowlisted commands run; others wait for you',
  assisted: 'An AI check runs what you asked for; after three refusals, you decide',
  yolo: 'Every command runs at once, unchecked'
};

type JudgeRuleField = 'judgeAllow' | 'judgeDeny' | 'judgeEnvironment';

/** The safety check's three rule boxes: read as your own words, deny wins. */
const JUDGE_RULE_ROWS: { field: JudgeRuleField; label: string; tip: string; placeholder: string }[] = [
  {
    field: 'judgeAllow',
    label: 'Always allow',
    tip: 'In your own words: what the safety check may run without asking you.',
    placeholder: 'e.g. Installing Python packages into a project venv. kubectl get/describe on any cluster.'
  },
  {
    field: 'judgeDeny',
    label: 'Never allow',
    tip: 'In your own words: what must always come to you. Beats Always allow.',
    placeholder: 'e.g. Anything that touches production databases. git push to main.'
  },
  {
    field: 'judgeEnvironment',
    label: 'About my setup',
    tip: 'Which machines, folders and services are yours and how much they matter, so the check judges better.',
    placeholder: 'e.g. The VPS container is disposable. Repos under ~/local are mine. ~/Documents/Archived is records — read only.'
  }
];

/** "1.2 MB" / "834 KB" / "512 B" — one significant decimal above KB. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/**
 * What a row calls itself. The two title-less cases are different things and say
 * so: the pile predating per-chat folders, and a folder whose chat is gone.
 */
function scratchLabel(row: ScratchUsageRow): string {
  if (row.key === 'unfiled') return 'Unfiled — from before per-chat folders';
  return row.title || 'Deleted chat';
}

/**
 * Settings → Features → Commands / Coding agents / Computer control: what the
 * assistant may DO on your machines. Not under App, because it isn't a property
 * of any one conversation — the same policy governs the main chat, Quick Chat
 * and every scheduled run, and the machine consenting is its own business. App
 * keeps everything about talking; this is everything about acting.
 */
export function AutonomySections() {
  // Quick Chat's "Set up" / "Turn on" for browser control: scroll to its group,
  // once the group is on screen (it renders after the settings load).
  const browserHead = useRef<HTMLDivElement | null>(null);
  const wantBrowser = useRef(false);
  // The rows above load on their own and push the group down, so it is scrolled
  // to again once they have had a moment to land.
  const scrollToBrowser = useCallback((el: HTMLDivElement) => {
    el.scrollIntoView({ block: 'start' });
    setTimeout(() => el.isConnected && el.scrollIntoView({ block: 'start', behavior: 'smooth' }), 500);
  }, []);
  const browserHeadRef = useCallback(
    (el: HTMLDivElement | null) => {
      browserHead.current = el;
      if (el && wantBrowser.current) {
        wantBrowser.current = false;
        scrollToBrowser(el);
      }
    },
    [scrollToBrowser]
  );
  useManageIntent('browser-control', () => {
    if (browserHead.current) scrollToBrowser(browserHead.current);
    else wantBrowser.current = true;
  });
  const [exec, setExec] = useState<ExecSettings | null>(null);
  const [allowInput, setAllowInput] = useState('');
  const [allowKind, setAllowKind] = useState<'prefix' | 'regex'>('prefix');
  const [allowError, setAllowError] = useState('');
  const [execSaveError, setExecSaveError] = useState('');
  const [execSaving, setExecSaving] = useState(false);
  // The OS of the machine that RUNS commands, plus the Git Bash it found there.
  // Asked of the server, not of this window: with Stem on a box somewhere,
  // window.stem.platform is this desk's OS and the shell setting is not about it.
  const [hostShell, setHostShell] = useState<ExecHostShellInfo | null>(null);
  const [bashPathDraft, setBashPathDraft] = useState('');
  const [bashPathError, setBashPathError] = useState('');
  // null while the walk is still running — sizing every chat's folder is a disk
  // walk on the server, so the block says "Measuring…" rather than "0 folders".
  const [scratch, setScratch] = useState<ScratchUsageRow[] | null>(null);
  const [confirmClear, setConfirmClear] = useState<string | null>(null);
  // Whether THIS computer accepts commands from the server — a client-local
  // fact, asked of this machine and only shown when there is a server elsewhere
  // to accept commands from.
  const remote = useRemoteServer();
  const [execHostEnabled, setExecHostEnabled] = useState<boolean | null>(null);
  const [harnessHostEnabled, setHarnessHostEnabled] = useState<boolean | null>(null);
  // Whether THIS Mac lets the server drive its screen, plus the macOS grants
  // the helper has. Null until asked; `supported: false` off macOS.
  const [computerHost, setComputerHost] = useState<ComputerHostLocalState | null>(null);
  // Whether THIS Mac lets the server drive its browser, which browsers have the
  // extension, and where Set up put it. Null until asked.
  const [browserHost, setBrowserHost] = useState<BrowserHostLocalState | null>(null);
  const [browserBusy, setBrowserBusy] = useState(false);
  // While Set up waits for Load unpacked, ask every two seconds whether the
  // extension has called in, so the row turns green while the user is still in
  // the browser rather than only when they come back to this window.
  const browserWaiting = !!browserHost?.enabled && extensionWaiting(browserHost);
  useEffect(() => {
    if (!browserWaiting) return;
    const t = setInterval(() => {
      void window.stem
        .browserHostState()
        .then(setBrowserHost)
        .catch(() => undefined);
    }, 2000);
    return () => clearInterval(t);
  }, [browserWaiting]);
  // Labels for the per-device allowlist groups. Devices that were unpaired keep
  // their entries readable (and deletable) under the raw id.
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  // This client's own device id: "this computer" is where the chat rows start
  // a fixed pick when it qualifies.
  const [clientDeviceId, setClientDeviceId] = useState<string | null>(null);
  // Debounced so typing a path doesn't spam the atomic settings writer.
  const bashPathTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ruleTimers = useRef<Partial<Record<JudgeRuleField, ReturnType<typeof setTimeout>>>>({});

  // Typed, so saved after a pause and never reconciled back over the textarea:
  // a round-trip per keystroke would put an older value under the cursor.
  function saveRule(field: JudgeRuleField, value: string) {
    setExec((cur) => (cur ? { ...cur, [field]: value } : cur));
    const pending = ruleTimers.current[field];
    if (pending) clearTimeout(pending);
    ruleTimers.current[field] = setTimeout(() => void window.stem.updateExecSettings({ [field]: value }), 400);
  }
  const execSavePending = useRef(false);

  useEffect(() => {
    void window.stem.getSettings().then((s) => {
      setExec(s.exec);
      setBashPathDraft(s.exec.gitBashPath ?? '');
    });
    // Its own request: a disk walk should not hold up the settings the rest of
    // this tab is made of.
    void window.stem.getScratchUsage().then(setScratch).catch(() => setScratch([]));
    void window.stem
      .execHostShellInfo()
      .then(setHostShell)
      .catch(() => setHostShell(null));
    void window.stem.execHostState().then((s) => setExecHostEnabled(s.enabled)).catch(() => undefined);
    void window.stem.harnessHostState().then((s) => setHarnessHostEnabled(s.enabled)).catch(() => undefined);
    void window.stem.computerHostState().then(setComputerHost).catch(() => undefined);
    // The grants are changed in System Settings, so re-read them each time the
    // user comes back here rather than making them press Re-check.
    const refreshComputer = () => {
      void window.stem.computerHostState().then(setComputerHost).catch(() => undefined);
      // The same for the browser: the extension is loaded in the browser, so
      // coming back here is when its connection should show.
      void window.stem.browserHostState().then(setBrowserHost).catch(() => undefined);
    };
    void window.stem.browserHostState().then(setBrowserHost).catch(() => undefined);
    window.addEventListener('focus', refreshComputer);
    refreshDevices();
    void window.stem
      .clientInfo()
      .then((c) => setClientDeviceId(c.deviceId))
      .catch(() => undefined);
    return () => window.removeEventListener('focus', refreshComputer);
  }, []);

  // Also after a consent switch flips: the chat rows offer the machines that
  // said yes, and this one just changed its answer.
  function refreshDevices() {
    void window.stem
      .listDevices()
      .then((snap) => setDevices(snap.devices))
      .catch(() => undefined);
  }

  async function updateExec(patch: Partial<ExecSettings>): Promise<boolean> {
    if (execSavePending.current) {
      setExecSaveError('Still saving the last change.');
      return false;
    }
    const previous = exec;
    execSavePending.current = true;
    setExecSaving(true);
    setExecSaveError('');
    setExec((cur) => (cur ? { ...cur, ...patch } : cur));
    try {
      const s = await window.stem.updateExecSettings(patch);
      if (patch.allowRegex && !Array.isArray(s.exec.allowRegex)) throw new Error('Regex rules are unsupported.');
      setExec(s.exec);
      if (patch.gitBashPath !== undefined || patch.windowsShell !== undefined) {
        setBashPathDraft(s.exec.gitBashPath ?? '');
      }
      return true;
    } catch {
      setExec(previous);
      setExecSaveError('Couldn’t save. Check the connection and try again.');
      return false;
    } finally {
      execSavePending.current = false;
      setExecSaving(false);
    }
  }

  async function chooseWindowsShell(next: WindowsShell) {
    if (!exec) return;
    // A half-typed path must not land after this click and argue with it.
    if (bashPathTimer.current) clearTimeout(bashPathTimer.current);
    if (next === 'cmd') {
      setBashPathError('');
      updateExec({ windowsShell: 'cmd' });
      return;
    }
    const path = (bashPathDraft.trim() || exec.gitBashPath || hostShell?.gitBashPath || '').trim();
    if (!path) {
      setBashPathError('Git Bash not found. Paste the bash.exe path, then pick Git Bash again.');
      return;
    }
    setBashPathError('');
    updateExec({ windowsShell: 'git-bash', gitBashPath: path });
  }

  function saveGitBashPath(value: string) {
    setBashPathDraft(value);
    if (bashPathTimer.current) clearTimeout(bashPathTimer.current);
    // Path only. Which shell is selected is the select's business — sending it
    // from here would write back whatever `exec` said when the keystroke
    // happened, undoing a pick made while the timer was pending.
    bashPathTimer.current = setTimeout(() => {
      const trimmed = value.trim();
      // Empty path keeps Git Bash selected; spawn auto-detects or falls back to cmd.
      updateExec({ gitBashPath: trimmed || null });
    }, 400);
  }

  async function browseGitBash() {
    const files = await window.stem.openFiles();
    const picked = files[0];
    if (!picked) return;
    // resolveGitBashExecutable ignores anything that is not bash.exe, so saving
    // a git.exe here would show a path in Settings that nothing ever uses.
    if (!picked.toLowerCase().endsWith('bash.exe')) {
      setBashPathError(`Not bash.exe. Pick Git\\bin\\bash.exe.`);
      return;
    }
    setBashPathError('');
    setBashPathDraft(picked);
    updateExec({ windowsShell: 'git-bash', gitBashPath: picked });
  }

  function clearScratch(key: string) {
    setConfirmClear(null);
    // Optimistic: the row goes now, and the re-read below is what confirms it.
    setScratch((cur) => cur?.filter((r) => r.key !== key) ?? cur);
    void window.stem
      .clearScratch(key)
      .then(() => window.stem.getScratchUsage())
      .then(setScratch)
      .catch(() => undefined);
  }

  // The closed rows carry their answer, so compute the summaries once here.
  const deviceAllowCount = exec
    ? Object.values(exec.deviceAllowlists).reduce((sum, prefixes) => sum + prefixes.length, 0)
    : 0;
  const allowRegex = exec?.allowRegex ?? [];
  const regexSupported = Array.isArray(exec?.allowRegex);
  const allowCount = (exec?.allowlist.length ?? 0) + allowRegex.length + deviceAllowCount;
  const scratchSummary =
    scratch === null
      ? 'Measuring…'
      : scratch.length === 0
        ? 'empty'
        : `${formatSize(scratch.reduce((sum, r) => sum + r.bytes, 0))} · ${
            SCRATCH_TTLS.find((t) => t.days === exec?.scratchTtlDays)?.label ?? '30 days'
          }`;

  return (
    <>
      <div className="grp-head">Commands</div>
      <div className="group">
        <ValueRow
          label={<strong>Run commands</strong>}
          hint={
            <>
              Let Stem run shell commands (CLIs, git, agent-browser){' '}
              <InfoTip label="How command approval works">
                The approval mode below, from Manual to Yolo, decides what runs without you. Read-only
                folders stay protected.
              </InfoTip>
            </>
          }
        >
          <button
            className={`switch${exec?.enabled ? ' on' : ''}`}
            role="switch"
            aria-checked={exec?.enabled ?? false}
            aria-label="Run commands"
            onClick={() => exec && updateExec({ enabled: !exec.enabled })}
          />
        </ValueRow>

        {exec?.enabled && (
          <>
            {hostShell?.platform === 'win32' && (
              <>
                <ValueRow
                  label={
                    <>
                      Windows shell{' '}
                      <InfoTip label="About the Windows shell">
                        Commands run in Git Bash if Git for Windows is installed, otherwise in Command
                        Prompt (cmd.exe), never PowerShell. If Git is somewhere unusual, paste its bash.exe
                        path. WSL's bash isn't supported: the read-only folder guard can't see its paths.
                      </InfoTip>
                    </>
                  }
                >
                  <RowSelect
                    ariaLabel="Windows shell"
                    value={exec.windowsShell === 'git-bash' ? 'git-bash' : 'cmd'}
                    options={[
                      { value: 'cmd', label: 'Command Prompt' },
                      { value: 'git-bash', label: 'Git Bash' }
                    ]}
                    onChange={(v) => void chooseWindowsShell(v as WindowsShell)}
                  />
                </ValueRow>
                {(exec.windowsShell === 'git-bash' || bashPathError) && (
                  <div className="set-vbody">
                    <div className="exec-bash-path">
                      <input
                        className="ifield"
                        type="text"
                        placeholder={hostShell?.gitBashPath || 'C:\\Program Files\\Git\\bin\\bash.exe'}
                        aria-label="Path to Git Bash bash.exe"
                        value={bashPathDraft}
                        onChange={(e) => saveGitBashPath(e.target.value)}
                      />
                      <button type="button" className="link-btn" onClick={() => void browseGitBash()}>
                        Browse
                      </button>
                    </div>
                    {bashPathError && <em className="scratch-empty">{bashPathError}</em>}
                  </div>
                )}
              </>
            )}
          </>
        )}

        {/* The approval mode and allowlist govern commands wherever they run —
            Stem's own run_command tool AND commands a coding agent asks to
            run. A code persona can always bring a command, so this block never
            hides behind the command-execution switch. */}
        {exec && (
          <>
            <ValueRow
              label={
                <>
                  Approval mode{' '}
                  <InfoTip label="About approval modes">
                    For commands from Stem and coding agents.
                    <ul>
                      <li>
                        <strong>Manual</strong>: only allowlisted commands run; others wait for you.
                      </li>
                      <li>
                        <strong>Assisted</strong>: an AI check runs what you asked for; after three refusals
                        you decide (mail and scheduled runs wait in the Inbox).
                      </li>
                      <li>
                        <strong>Yolo</strong>: everything runs.
                      </li>
                    </ul>
                    Read-only folders stay protected, except from a Claude Code persona that approves its
                    own actions. The AI check can miss unsafe commands. Requests expire after 10 minutes.
                  </InfoTip>
                </>
              }
              hint={APPROVAL_HINTS[exec.approvalMode]}
            >
              <RowSelect
                ariaLabel="Approval mode"
                value={exec.approvalMode}
                options={[
                  { value: 'manual', label: 'Manual' },
                  { value: 'assisted', label: 'Assisted' },
                  { value: 'yolo', label: 'Yolo', title: 'Runs every command unchecked' }
                ]}
                onChange={(v) => updateExec({ approvalMode: v as ExecSettings['approvalMode'] })}
              />
            </ValueRow>
            {execSaveError && (
              <div className="exec-save-error" role="alert">
                {execSaveError}
              </div>
            )}

            {exec.approvalMode === 'assisted' &&
              JUDGE_RULE_ROWS.map((row) => (
                <DisclosureRow
                  key={row.field}
                  label={
                    <>
                      {row.label}{' '}
                      <InfoTip label={`About ${row.label.toLowerCase()}`}>{row.tip}</InfoTip>
                    </>
                  }
                  value={exec[row.field].trim() ? 'set' : 'not set'}
                >
                  <textarea
                    className="ci-textarea"
                    value={exec[row.field]}
                    onChange={(e) => saveRule(row.field, e.target.value)}
                    rows={4}
                    maxLength={4000}
                    placeholder={row.placeholder}
                  />
                </DisclosureRow>
              ))}

            {exec.approvalMode !== 'yolo' && (
              <DisclosureRow
                label={
                  <>
                    Always-allowed commands{' '}
                    <InfoTip label="About the allowlist">
                      Commands matching these Prefix or Regex rules skip the safety check. A Regex must
                      match a whole command, quotes included; in a chain (a &amp;&amp; b) each part must
                      match. Folder and unsafe-command guards still apply. A badly written regex can freeze approvals.
                      Approval cards only add Prefix rules.
                    </InfoTip>
                  </>
                }
                value={allowCount === 0 ? 'none' : `${allowCount} ${allowCount === 1 ? 'rule' : 'rules'}`}
              >
                {exec.allowlist.length > 0 && (
                  <div className="exec-rule-group">
                    <span className="set-sub">Prefixes</span>
                    <div className="exec-allowlist">
                      {exec.allowlist.map((prefix) => (
                        <span key={prefix} className="pill">
                          {prefix}
                          <button
                            title={`Remove "${prefix}"`}
                            aria-label={`Remove "${prefix}" from the allowlist`}
                            disabled={execSaving}
                            onClick={() => updateExec({ allowlist: exec.allowlist.filter((p) => p !== prefix) })}
                          >
                            <X size={11} />
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {allowRegex.length > 0 && (
                  <div className="exec-rule-group">
                    <span className="set-sub">Regex</span>
                    <div className="exec-allowlist">
                      {allowRegex.map((source) => (
                        <span key={source} className="pill">
                          <span className="exec-rule-type">Regex</span>
                          {source}
                          <button
                            title={`Remove regex "${source}"`}
                            aria-label={`Remove regex "${source}" from the allowlist`}
                            disabled={execSaving}
                            onClick={() => updateExec({ allowRegex: allowRegex.filter((p) => p !== source) })}
                          >
                            <X size={11} />
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {/* Prefixes approved for a specific computer, one group per
                    machine. Grown only by the approval card — a prefix trusted
                    on your Mac says nothing about the next machine, so there is
                    no add field here. */}
                {Object.entries(exec.deviceAllowlists).map(([deviceId, prefixes]) =>
                  prefixes.length === 0 ? null : (
                    <div key={deviceId} className="set-block">
                      <span className="set-sub">
                        On {devices.find((d) => d.id === deviceId)?.label ?? `an unpaired computer (${deviceId})`}
                      </span>
                      <div className="exec-allowlist">
                        {prefixes.map((prefix) => (
                          <span key={prefix} className="pill">
                            {prefix}
                            <button
                              title={`Remove "${prefix}"`}
                              aria-label={`Remove "${prefix}" from this computer's allowlist`}
                              onClick={() =>
                                updateExec({
                                  deviceAllowlists: {
                                    ...exec.deviceAllowlists,
                                    [deviceId]: prefixes.filter((p) => p !== prefix)
                                  }
                                })
                              }
                            >
                              <X size={11} />
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  )
                )}
                <form
                  className="exec-rule-form"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const value = allowInput.trim();
                    if (!value) return;
                    if (allowKind === 'regex') {
                      const error = commandRegexError(value);
                      if (error) {
                        setAllowError(error);
                        return;
                      }
                      if (allowRegex.length >= MAX_COMMAND_ALLOW_RULES) {
                        setAllowError('Remove a regex rule before adding another.');
                        return;
                      }
                      if (allowRegex.includes(value)) return;
                      if (!(await updateExec({ allowRegex: [...allowRegex, value] }))) return;
                    } else {
                      if (value.length > MAX_COMMAND_PREFIX_LENGTH) {
                        setAllowError(`Prefixes must be ${MAX_COMMAND_PREFIX_LENGTH} characters or fewer.`);
                        return;
                      }
                      if (exec.allowlist.length >= MAX_COMMAND_ALLOW_RULES) {
                        setAllowError('Remove a prefix rule before adding another.');
                        return;
                      }
                      if (exec.allowlist.includes(value)) return;
                      if (!(await updateExec({ allowlist: [...exec.allowlist, value] }))) return;
                    }
                    setAllowInput('');
                    setAllowError('');
                  }}
                >
                  <select
                    className="ifield exec-rule-kind"
                    aria-label="Always-allowed command rule type"
                    disabled={execSaving}
                    value={allowKind}
                    onChange={(e) => {
                      setAllowKind(e.target.value as 'prefix' | 'regex');
                      setAllowInput('');
                      setAllowError('');
                    }}
                  >
                    <option value="prefix">Prefix</option>
                    {regexSupported && <option value="regex">Regex</option>}
                  </select>
                  <input
                    className="ifield"
                    type="text"
                    placeholder={
                      allowKind === 'prefix'
                        ? 'Prefix, e.g. git push'
                        : 'Regex for a whole command'
                    }
                    aria-label={`Add an allowlisted command ${allowKind}`}
                    disabled={execSaving}
                    value={allowInput}
                    onChange={(e) => {
                      setAllowInput(e.target.value);
                      if (allowError) setAllowError('');
                    }}
                  />
                  {allowError && <em className="exec-rule-error">{allowError}</em>}
                  {!regexSupported && (
                    <em className="exec-rule-error">Regex rules need a newer Stem server.</em>
                  )}
                </form>
              </DisclosureRow>
            )}
          </>
        )}

        {exec?.enabled && (
          <>
            <DisclosureRow
              label={
                <>
                  Scratch files{' '}
                  <InfoTip label="About scratch files">
                    Each chat’s commands work in their own folder, deleted with the chat or once both sit
                    untouched for the time set here. Keep what you need in your Files.
                  </InfoTip>
                </>
              }
              value={scratchSummary}
            >
              <label className="set-block">
                <span className="set-sub">Clear after</span>
                <select
                  className="ifield"
                  aria-label="Clear scratch files after"
                  value={exec.scratchTtlDays === null ? 'never' : String(exec.scratchTtlDays)}
                  onChange={(e) =>
                    updateExec({ scratchTtlDays: e.target.value === 'never' ? null : Number(e.target.value) })
                  }
                >
                  {SCRATCH_TTLS.map((opt) => (
                    <option key={opt.label} value={opt.days === null ? 'never' : String(opt.days)}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="scratch-usage">
                {scratch === null ? (
                  <em className="scratch-empty">Measuring…</em>
                ) : scratch.length === 0 ? (
                  <em className="scratch-empty">No chat has run a command yet.</em>
                ) : (
                  <>
                    <div className="scratch-total">
                      {scratch.length} {scratch.length === 1 ? 'folder' : 'folders'} ·{' '}
                      {formatSize(scratch.reduce((sum, r) => sum + r.bytes, 0))}
                    </div>
                    {scratch.map((row) => (
                      <div key={row.key} className="scratch-row">
                        <span className="scratch-name" title={scratchLabel(row)}>
                          {scratchLabel(row)}
                        </span>
                        <span className="scratch-size">{formatSize(row.bytes)}</span>
                        {/* Two-step, like every other irreversible delete here: the
                            files are gone for good and the chat may still refer to them. */}
                        {confirmClear === row.key ? (
                          <>
                            <button className="link-btn danger" onClick={() => clearScratch(row.key)}>
                              Delete files
                            </button>
                            <button className="link-btn" onClick={() => setConfirmClear(null)}>
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            className="link-btn icon-only"
                            data-label="Delete files (the chat stays)"
                            aria-label="Delete this folder's files"
                            onClick={() => setConfirmClear(row.key)}
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    ))}
                  </>
                )}
              </div>
            </DisclosureRow>
          </>
        )}

        {/* THIS computer's consent to run commands the server sends it. Only
            offered when the server is elsewhere — on a local install the switch
            above already governs the only machine there is. The state is
            client-local (see desktop/exec-host/store.ts) and never on the
            wire, which is why this block does not read `exec`. */}
        {remote && execHostEnabled !== null && (
          <ValueRow
            label={<strong>Run commands on this computer</strong>}
            hint={
              <>
                Let your Stem server run commands on this machine{' '}
                <InfoTip label="What switching this on means">
                  Commands here follow the approval mode; none are pre-approved until you pick
                  “Always allow”. Off stops new commands. Turn on only if the server is yours alone.
                </InfoTip>
              </>
            }
          >
            <button
              className={`switch${execHostEnabled ? ' on' : ''}`}
              role="switch"
              aria-checked={execHostEnabled}
              aria-label="Run commands on this computer"
              onClick={() =>
                void window.stem
                  .setExecHostEnabled(!execHostEnabled)
                  .then((s) => setExecHostEnabled(s.enabled))
              }
            />
          </ValueRow>
        )}
      </div>

      {/* Coding agents: which persona may drive one, on which computer and in
          which folder, is that persona's setup under Manage → Personas. Here:
          whether chats with NO persona get one (server-wide, ChatCodingRows),
          and THIS computer's consent to run agents the server sends it —
          offered when the server is elsewhere, for the exec-host reason: on a
          local install the server machine is the only one there is.
          Client-local state, never on the wire. */}
      <div className="grp-head">Coding agents</div>
      <div className="group">
        <ChatCodingRows devices={devices} remote={remote} clientDeviceId={clientDeviceId} />
        {remote && harnessHostEnabled !== null && (
          <ValueRow
            label={<strong>Run coding agents on this computer</strong>}
            hint={
              <>
                Let your Stem server drive a coding agent installed here{' '}
                <InfoTip label="What switching this on means">
                  A persona pinned to this computer, or a chat sent here by “Allow in chats”, can run
                  a coding agent (Claude Code, OpenCode) here with this machine’s logins and files,
                  under the approval mode. Off stops new runs. Only turn on if this server is yours
                  alone.
                </InfoTip>
              </>
            }
          >
            <button
              className={`switch${harnessHostEnabled ? ' on' : ''}`}
              role="switch"
              aria-checked={harnessHostEnabled}
              aria-label="Run coding agents on this computer"
              onClick={() =>
                void window.stem
                  .setHarnessHostEnabled(!harnessHostEnabled)
                  .then((s) => {
                    setHarnessHostEnabled(s.enabled);
                    refreshDevices();
                  })
              }
            />
          </ValueRow>
        )}
      </div>

      {/* Computer control: whether chats with no persona may drive a Mac
          (server-wide, ChatComputerRows), and whether THIS Mac lets Stem see the
          screen and move the mouse and keyboard. Same shape as the coding-agent
          consent above — client-local state, never on the wire — plus the
          three macOS grants the helper needs, requested from here because the
          prompts appear on this display. Offered with the server on this Mac
          too (2026-10-05): a one-machine Stem drives its own screen through
          the same device rails. */}
      <div className="grp-head">
        Computer control
        <span className="beta-pill alpha-pill" title={COMPUTER_ALPHA_TITLE}>
          Alpha
        </span>
      </div>
      <div className="group">
        <ChatComputerRows devices={devices} clientDeviceId={clientDeviceId} />
        {computerHost?.supported && (
          <>
            <ValueRow
              label={<strong>Let Stem control this {MACHINE}</strong>}
              hint={
                <>
                  Stem can see the screen and drive the mouse and keyboard here{' '}
                  <InfoTip label="What switching this on means">
                    A persona pinned to this {MACHINE}, or a chat sent by “Allow in chats”, can take
                    screenshots, click and type, with no per-action approval. On the whole screen, your
                    own mouse or keyboard stops it; in one app’s window it leaves you alone, so use the
                    banner’s Stop. Off stops new runs. Only turn on if this server is yours alone.
                    {IS_MAC ? ' Needs macOS 14 or newer.' : ''}
                  </InfoTip>
                </>
              }
            >
              <button
                className={`switch${computerHost.enabled ? ' on' : ''}`}
                role="switch"
                aria-checked={computerHost.enabled}
                aria-label={`Let Stem control this ${MACHINE}`}
                onClick={() =>
                  void window.stem.setComputerHostEnabled(!computerHost.enabled).then((s) => {
                    setComputerHost(s);
                    refreshDevices();
                  })
                }
              />
            </ValueRow>
            {computerHost.enabled && IS_MAC && (
              <ValueRow
                label={
                  <>
                    macOS permissions{' '}
                    <InfoTip label="About these permissions">
                      Screen Recording for screenshots, Accessibility for clicking and typing, Input
                      Monitoring to stop when you take over. Change a refused one in System Settings →
                      Privacy &amp; Security.
                    </InfoTip>
                  </>
                }
                hint={
                  <span className="perm-list" role="list">
                    {(
                      [
                        ['Screen Recording', computerHost.access?.screen, 'screenshots'],
                        ['Accessibility', computerHost.access?.accessibility, 'clicking and typing'],
                        ['Input Monitoring', computerHost.access?.inputMonitoring, 'stopping on your own input']
                      ] as [string, boolean | undefined, string][]
                    ).map(([name, granted, does]) => (
                      <span key={name} role="listitem" className={`perm${granted ? ' ok' : ' missing'}`}>
                        {granted ? (
                          <Check size={12} strokeWidth={3} aria-label="granted" />
                        ) : (
                          <X size={12} strokeWidth={3} aria-label="not granted" />
                        )}
                        <span>
                          {name}
                          {granted ? '' : ` — needed for ${does}`}
                        </span>
                      </span>
                    ))}
                  </span>
                }
              >
                <button
                  className="btn sm"
                  onClick={() => void window.stem.requestComputerAccess().then(setComputerHost)}
                >
                  {computerHost.access?.screen &&
                  computerHost.access?.accessibility &&
                  computerHost.access?.inputMonitoring
                    ? 'Re-check'
                    : 'Grant…'}
                </button>
              </ValueRow>
            )}
            {computerHost.enabled && computerHost.linux && <GnomeExtensionRow setup={computerHost.linux} onChange={setComputerHost} />}
          </>
        )}
      </div>

      {/* Browser control: whether chats with no persona may use a Mac's browser
          (server-wide, ChatBrowserRows), and whether THIS Mac lets Stem drive
          its browser through the Stem extension — client-local like the switch
          above. Set up copies the extension out for Load unpacked and registers
          its native host with the installed browsers (desktop/browser-host). */}
      <div className="grp-head" ref={browserHeadRef}>
        Browser control
      </div>
      <div className="group">
        <ChatBrowserRows devices={devices} clientDeviceId={clientDeviceId} />
        {browserHost?.supported && (
          <>
            <ValueRow
              label={<strong>Let Stem control this {MACHINE}’s browser</strong>}
              hint={
                <>
                  Stem can work in your browser here, signed in as you{' '}
                  <InfoTip label="What switching this on means">
                    A persona pinned to this {MACHINE}’s browser, or a chat sent by “Allow in chats”, can
                    browse, fill forms, upload and download as you, with no per-action approval. Its tab has a coloured border and a Stop button. Off stops new
                    runs. Only turn on if this server is yours alone.
                  </InfoTip>
                </>
              }
            >
              <button
                className={`switch${browserHost.enabled ? ' on' : ''}`}
                role="switch"
                aria-checked={browserHost.enabled}
                aria-label={`Let Stem control this ${MACHINE}’s browser`}
                onClick={() =>
                  void window.stem.setBrowserHostEnabled(!browserHost.enabled).then((s) => {
                    setBrowserHost(s);
                    refreshDevices();
                  })
                }
              />
            </ValueRow>
            {browserHost.enabled && (
              <BrowserExtensionRow
                state={browserHost}
                busy={browserBusy}
                onSetUp={() => {
                  setBrowserBusy(true);
                  void window.stem
                    .setUpBrowserControl()
                    .then((s) => {
                      setBrowserHost(s);
                      return window.stem.openBrowserExtensionsPage();
                    })
                    .catch(() => undefined)
                    .finally(() => setBrowserBusy(false));
                }}
              />
            )}
            {browserHost.enabled && browserHost.browsers.length > 1 && (
              <>
                <ValueRow
                  label="Use"
                  hint={
                    <>
                      The profile Stem starts in; it opens the browser if needed{' '}
                      <InfoTip label="Several profiles">
                        Stem can use every profile with the extension. It starts here and switches when you ask
                        (“in my work browser…”) or when the page it needs is open elsewhere.
                      </InfoTip>
                    </>
                  }
                >
                  <RowSelect
                    ariaLabel="Browser profile Stem uses"
                    value={browserHost.chosen ?? browserHost.browsers[0]!.id}
                    options={browserHost.browsers.map((b) => ({ value: b.id, label: browserLabel(b) }))}
                    onChange={(id) => void window.stem.chooseBrowser(id).then(setBrowserHost)}
                  />
                </ValueRow>
              </>
            )}
            {browserHost.enabled && browserHost.browsers.length > 0 && (
              <BrowserProfilesRow state={browserHost} onState={setBrowserHost} />
            )}
          </>
        )}
      </div>
    </>
  );
}

/** "Arc · Work" once named, else "Arc 2" — or just "Arc" for an app's only profile. */
function browserLabel(b: BrowserInfo): string {
  return b.named && b.profile ? `${b.name} · ${b.profile}` : (b.profile ?? b.name);
}

/**
 * The browser profiles that have the extension, each with a name field — what
 * the model passes as `profile`, and what the extension's popup says, which is
 * how the user tells which profile is which — and a way to remove one: an
 * open profile's extension uninstalls itself, a closed one is forgotten (its
 * extension was removed, or the profile deleted).
 */
function BrowserProfilesRow({
  state,
  onState
}: {
  state: BrowserHostLocalState;
  onState: (s: BrowserHostLocalState) => void;
}) {
  return (
    <DisclosureRow
      label="Profiles"
      hint="Name them, so you and Stem can tell work from personal"
      value={String(state.browsers.length)}
    >
      <div className="browser-profiles">
        {state.browsers.map((b) => (
          <BrowserProfileLine key={b.id} browser={b} onState={onState} />
        ))}
        <em className="scratch-empty">The Stem button in each browser shows its profile’s name.</em>
      </div>
    </DisclosureRow>
  );
}

function BrowserProfileLine({ browser, onState }: { browser: BrowserInfo; onState: (s: BrowserHostLocalState) => void }) {
  // The name the user gave; "Arc 2" is only a placeholder.
  const given = browser.named && browser.profile ? browser.profile : '';
  const [draft, setDraft] = useState(given);
  const [error, setError] = useState('');
  useEffect(() => setDraft(given), [given]);
  const commit = () => {
    if (draft.trim() === given) return;
    window.stem
      .renameBrowser(browser.id, draft)
      .then((s) => {
        setError('');
        onState(s);
      })
      .catch((e: unknown) => {
        setError(String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
        setDraft(given);
      });
  };
  return (
    <div className="browser-profile">
      <span className={`ext-status${browser.connected ? ' ok' : ''}`} title={browser.connected ? 'Open' : 'Not open'}>
        {browser.name}
      </span>
      <input
        className="ifield"
        type="text"
        maxLength={40}
        placeholder={browser.profile ?? 'Name, e.g. Work'}
        aria-label={`Name for this ${browser.name} profile`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') setDraft(given);
        }}
      />
      <button
        className="icon-action sm"
        title={browser.connected ? 'Remove the Stem extension from this profile' : 'Forget this profile'}
        aria-label={`${browser.connected ? 'Remove the Stem extension from' : 'Forget'} this ${browser.name} profile`}
        onClick={() => {
          if (
            browser.connected &&
            !window.confirm(
              `Remove the Stem extension from ${browserLabel(browser)}?\n\n` +
                'Stem can’t use this profile until you set it up again.'
            )
          ) {
            return;
          }
          void window.stem.forgetBrowser(browser.id).then(onState);
        }}
      >
        <Trash2 size={14} />
      </button>
      {browser.hint && <em className="browser-profile-hint">{browser.hint}</em>}
      {error && <em className="exec-rule-error">{error}</em>}
    </div>
  );
}

/** Set up has put the extension in its folder, and no browser has loaded it yet. */
function extensionWaiting(state: BrowserHostLocalState): boolean {
  return !!state.extensionPath && state.browsers.length === 0;
}

/**
 * The extension's status as one row with one button: Set up before there is a
 * copy, Show folder while waiting for Load unpacked, Set up again once a
 * browser is connected. Status first, so the row reads at a glance. While it
 * waits, the Load unpacked steps sit right under it — and after Set up again
 * too, since that is how another browser or profile gets added: a new profile
 * of a known browser never changes `browsers`, so those steps stay until Done.
 */
function BrowserExtensionRow({
  state,
  busy,
  onSetUp
}: {
  state: BrowserHostLocalState;
  busy: boolean;
  onSetUp: () => void;
}) {
  const connected = state.browsers.filter((b) => b.connected);
  const status =
    connected.length > 0
      ? connected.map((b) => `${browserLabel(b)} connected${b.version ? ` · ${b.version}` : ''}`).join(', ')
      : state.browsers.length > 0
        ? `${state.browsers.map(browserLabel).join(', ')} not running`
        : state.extensionPath
          ? 'Waiting for Load unpacked'
          : 'Not set up yet';
  const waiting = extensionWaiting(state);
  const [adding, setAdding] = useState(false);
  // Lead with a browser that has not called in yet: that is the likelier one
  // being added. A second profile of a known browser still picks it by hand.
  const known = new Set(state.browsers.map((b) => b.name));
  const setupBrowsers = state.setupBrowsers ?? [];
  const steps = adding
    ? [...setupBrowsers.filter((b) => !known.has(b.name)), ...setupBrowsers.filter((b) => known.has(b.name))]
    : setupBrowsers;
  return (
    <>
      <ValueRow
        label="Stem extension"
        hint={
          <>
            <span className={`ext-status${connected.length > 0 ? ' ok' : ''}`}>{status}</span>{' '}
            <InfoTip label="Installing the extension">
              Set up puts the extension in a folder and connects {SETUP_BROWSERS} to Stem. Load that folder
              once in each browser (steps below); Stem keeps it updated.
            </InfoTip>
          </>
        }
      >
        {waiting ? (
          <button
            className="icon-action sm"
            onClick={() => void window.stem.openBrowserExtensionsPage()}
            title="Show folder"
            aria-label="Show the extension folder"
          >
            <FolderOpen size={14} />
          </button>
        ) : (
          <button
            className="btn sm"
            disabled={busy}
            onClick={() => {
              if (state.extensionPath) setAdding(true);
              onSetUp();
            }}
          >
            {state.extensionPath ? 'Set up again' : 'Set up…'}
          </button>
        )}
      </ValueRow>
      {(waiting || adding) && state.extensionPath && (
        <LoadUnpackedSteps
          extensionPath={state.extensionPath}
          browsers={steps}
          onDone={waiting ? undefined : () => setAdding(false)}
        />
      )}
    </>
  );
}

/** A copy icon that turns into a check for a moment. */
function CopyIcon({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="icon-action sm"
      title={label}
      aria-label={label}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        })
      }
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

/**
 * Load unpacked, spelled out for one browser: browsers will not open their
 * extensions page when asked from outside, and the folder sits inside
 * Application Support (or ~/.config), which the picker hides — so the steps
 * give the address to type and the path to paste with ⌘⇧G or Ctrl+L (Set up
 * already put it on the clipboard). The picker starts on the default browser, the one Set up opened.
 */
function LoadUnpackedSteps({
  extensionPath,
  browsers,
  onDone
}: {
  extensionPath: string;
  browsers: SetupBrowser[];
  /** Set when adding a browser or profile to a working setup: there is nothing to wait for. */
  onDone?: () => void;
}) {
  const [app, setApp] = useState<string | null>(null);
  const browser = browsers.find((b) => b.app === app) ?? browsers[0] ?? null;
  const url = browser?.extensionsUrl ?? 'chrome://extensions';
  // A Snap or Flatpak browser cannot read the shared folder; it has its own copy.
  const folder = browser?.extensionPath ?? extensionPath;
  return (
    <div className="set-vbody ext-steps">
      {browsers.length > 1 && (
        <div className="ext-line">
          <span>Browser</span>
          <RowSelect
            ariaLabel="Browser to load the extension into"
            value={browser!.app}
            options={browsers.map((b) => ({ value: b.app, label: b.name }))}
            onChange={setApp}
          />
        </div>
      )}
      <ol>
        <li>
          {onDone && 'Adding a profile? Switch the browser to it first. '}
          Type this into {browser ? `${browser.name}’s` : 'your browser’s'} address bar:
          <div className="ext-line">
            <code>{url}</code>
            <CopyIcon text={url} label={`Copy ${url}`} />
            {browser && (
              <button
                className="icon-action sm"
                title={`Open ${browser.name}`}
                aria-label={`Open ${browser.name}`}
                onClick={() => void window.stem.openBrowserExtensionsPage(browser.app)}
              >
                <ExternalLink size={14} />
              </button>
            )}
          </div>
        </li>
        <li>
          Turn on <strong>Developer mode</strong>{' '}
          ({browser?.name === 'Microsoft Edge' ? 'left sidebar' : 'top right'}).
        </li>
        <li>
          {IS_MAC ? (
            <>
              Click <strong>Load unpacked</strong>, press <kbd>⌘</kbd>
              <kbd>⇧</kbd>
              <kbd>G</kbd>, paste this path (already copied), press Return, then <strong>Select</strong>.
            </>
          ) : (
            <>
              Click <strong>Load unpacked</strong>, press <kbd>Ctrl</kbd>
              <kbd>L</kbd>, paste this path (already copied), press Enter, then <strong>Select</strong>.
            </>
          )}
          <div className="ext-line">
            <code className="ext-path">{folder}</code>
            <CopyIcon text={folder} label="Copy the folder’s path" />
          </div>
        </li>
      </ol>
      {onDone ? (
        <div className="ext-line">
          <span className="muted">Repeat in each browser and profile Stem should use.</span>
          <button className="btn sm" onClick={onDone}>
            Done
          </button>
        </div>
      ) : (
        <div className="muted">Turns green when the extension connects.</div>
      )}
    </div>
  );
}
