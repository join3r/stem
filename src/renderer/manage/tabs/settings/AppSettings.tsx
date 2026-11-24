import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type {
  ChatLayout,
  ChatWidth,
  CustomTheme,
  EscapeAction,
  ModelSummary,
  ReleaseNotesSnapshot,
  TaskNotifyMode,
  ThemeAppearance,
  UpdateStatus
} from '../../../../shared/types';
import { followsSystem } from '../../../../shared/theme';
import { ReleaseNotesModal } from '../../../ReleaseNotesModal';
import { InfoTip } from '../../../ui/InfoTip';
import { RowSelect, ValueRow } from './rows';
import { ConversationSections } from './ChatSettings';
import { dictationLocale, dictationModel, loadDictationLanguages, setDictationLocale, setDictationModel } from '../../../chat/dictation';

/**
 * Settings → App: using Stem day to day — how it looks (first, as settings
 * screens conventionally open), the conversation (subjects, standing
 * instructions, Quick Chat), what the keyboard does,
 * how loudly it may interrupt, and which build this is. What the assistant may
 * DO on your machines (mail among personas, commands, coding agents, computer
 * control) lives under Features: one policy governs every conversation at once.
 *
 * Layout is the settings-row idiom (rows.tsx): one row per setting, current
 * value visible on the right, so the tab reads as an answer sheet.
 */
export function AppSettings({ models }: { models: ModelSummary[] }) {
  return (
    <div>
      <AppearanceSection />
      <ConversationSections models={models} />
      <DictationSection />
      <KeyboardSection />
      <NotificationsSection />
      <AboutSection />
    </div>
  );
}

/**
 * Which look this machine renders with: follow the OS, force light/dark, or a
 * custom theme — a JSON file of color-token overrides, either shipped with the
 * app or in this machine's themes folder (see desktop/themes.ts). Selecting
 * applies everywhere at once; the windows repaint off the `client:themeChanged`
 * push, and the same push arrives when a file in the folder changes, which is
 * when the list is re-read — there is no reload button because saving the file
 * is the reload.
 */
function AppearanceSection() {
  const [selected, setSelected] = useState('system');
  const [appearance, setAppearance] = useState<ThemeAppearance>('system');
  const [chatLayout, setChatLayout] = useState<ChatLayout>('rows');
  const [chatWidth, setChatWidth] = useState<ChatWidth>('comfortable');
  const [translucent, setTranslucent] = useState(false);
  const [themes, setThemes] = useState<CustomTheme[]>([]);

  useEffect(() => {
    void window.stem.getSettings().then((s) => {
      setSelected(s.theme.selected);
      setAppearance(s.theme.appearance);
      setChatLayout(s.theme.chatLayout);
      setChatWidth(s.theme.chatWidth);
      setTranslucent(s.theme.translucent);
    });
    void window.stem.listThemes().then(setThemes);
    return window.stem.onThemeChanged((state) => {
      setSelected(state.selected);
      setAppearance(state.appearance);
      setChatLayout(state.chatLayout);
      setChatWidth(state.chatWidth);
      setTranslucent(state.translucent);
      void window.stem.listThemes().then(setThemes);
    });
  }, []);

  function select(value: string) {
    setSelected(value); // optimistic; persist + reconcile from the saved settings
    window.stem.updateThemeSettings({ selected: value }).then((s) => setSelected(s.theme.selected));
  }

  function selectAppearance(value: ThemeAppearance) {
    setAppearance(value);
    window.stem.updateThemeSettings({ appearance: value }).then((s) => setAppearance(s.theme.appearance));
  }

  function selectChatLayout(value: ChatLayout) {
    setChatLayout(value);
    window.stem.updateThemeSettings({ chatLayout: value }).then((s) => setChatLayout(s.theme.chatLayout));
  }

  function selectChatWidth(value: ChatWidth) {
    setChatWidth(value);
    window.stem.updateThemeSettings({ chatWidth: value }).then((s) => setChatWidth(s.theme.chatWidth));
  }

  function toggleTranslucent() {
    const next = !translucent;
    setTranslucent(next);
    window.stem.updateThemeSettings({ translucent: next }).then((s) => setTranslucent(s.theme.translucent));
  }

  // Only a theme carrying both palettes has a choice to make; the built-in
  // System/Light/Dark already are that choice.
  const current = themes.find((t) => `custom:${t.id}` === selected);
  const paired = Boolean(current && !current.problem && followsSystem(current));

  const describe = (t: CustomTheme): string => {
    if (t.problem) return t.problem;
    const where = t.source === 'bundled' ? 'Shipped with Stem' : `Your theme (${t.id}.json)`;
    return followsSystem(t) ? `${where} — light and dark` : where;
  };
  const options = [
    { value: 'system', label: 'System', title: 'Follow the OS appearance' },
    { value: 'light', label: 'Light', title: 'Always the built-in light palette' },
    { value: 'dark', label: 'Dark', title: 'Always the built-in dark palette' },
    ...themes.map((t) => ({
      value: `custom:${t.id}`,
      label: t.problem ? `${t.name} — broken` : t.name,
      title: describe(t)
    }))
  ];
  // A choice whose file is gone still has to show as chosen, or the select goes
  // blank; it reads as what it is until the user picks something else.
  if (!options.some((o) => o.value === selected)) {
    options.push({ value: selected, label: `${selected.replace(/^custom:/, '')} — missing`, title: 'Theme file missing from the themes folder' });
  }

  return (
    <>
      <div className="grp-head">Appearance</div>
      <div className="group">
        <ValueRow
          label={
            <>
              Theme{' '}
              <InfoTip label="About themes">
                <strong>System</strong> follows the OS. Other themes are small JSON color files, built in
                or in your themes folder. Copy <strong>_example.json</strong> there to start one; saved
                changes apply at once.
              </InfoTip>
            </>
          }
        >
          <RowSelect ariaLabel="Theme" value={selected} options={options} onChange={select} />
        </ValueRow>
        {paired && (
          <ValueRow label="Light or dark">
            <RowSelect
              ariaLabel="Light or dark"
              value={appearance}
              options={[
                { value: 'system', label: 'Follow the OS', title: 'Switch with the OS appearance' },
                { value: 'light', label: 'Always light', title: 'Always this theme’s light palette' },
                { value: 'dark', label: 'Always dark', title: 'Always this theme’s dark palette' }
              ]}
              onChange={(v) => selectAppearance(v as ThemeAppearance)}
            />
          </ValueRow>
        )}
        <ValueRow label="Chat layout" hint="Bubbles put your messages on the right">
          <RowSelect
            ariaLabel="Chat layout"
            value={chatLayout}
            options={[
              { value: 'rows', label: 'Rows', title: 'Both sides as rows with an avatar' },
              { value: 'bubbles', label: 'Bubbles', title: 'Your messages in bubbles on the right' }
            ]}
            onChange={(v) => selectChatLayout(v as ChatLayout)}
          />
        </ValueRow>
        <ValueRow label="Chat width" hint="Wider uses the room on large screens">
          <RowSelect
            ariaLabel="Chat width"
            value={chatWidth}
            options={[
              { value: 'comfortable', label: 'Comfortable', title: 'A book-like line length (780px)' },
              { value: 'wide', label: 'Wide', title: 'Up to 1000px' },
              { value: 'wider', label: 'Wider', title: 'Up to 1280px' },
              { value: 'full', label: 'Full', title: 'The whole width of the chat pane' }
            ]}
            onChange={(v) => selectChatWidth(v as ChatWidth)}
          />
        </ValueRow>
        {window.stem.platform === 'darwin' && (
          <ValueRow label="Translucent sidebar" hint="The toolbar and this panel let the desktop show through">
            <button
              className={`switch${translucent ? ' on' : ''}`}
              role="switch"
              aria-checked={translucent}
              aria-label="Translucent sidebar"
              onClick={toggleTranslucent}
            />
          </ValueRow>
        )}
        <ValueRow label="Themes folder">
          <button
            className="icon-action sm"
            onClick={() => void window.stem.revealThemesFolder()}
            title="Open the themes folder in the file manager"
            aria-label="Open the themes folder"
          >
            <FolderOpen size={14} />
          </button>
        </ValueRow>
      </div>
    </>
  );
}

/** What the Escape key does mid-reply. One setting, but a loaded one. */
/**
 * The language the composer's mic listens in, on this computer (a per-machine
 * choice, kept in localStorage). Hidden where dictation is unavailable.
 */
function DictationSection() {
  const [langs, setLangs] = useState<{ id: string; name: string }[] | null>(null);
  const [current, setCurrent] = useState('');
  const [locale, setLocale] = useState(() => dictationLocale() ?? '');
  const [model, setModel] = useState(dictationModel);
  const mac = window.stem.platform === 'darwin';

  useEffect(() => {
    let live = true;
    void loadDictationLanguages().then((l) => {
      if (!live || !l.available) return;
      setLangs(l.languages);
      setCurrent(l.current);
    });
    return () => {
      live = false;
    };
  }, []);

  if (!langs) return null;
  const own = langs.find((l) => l.id === current || l.id.replace('_', '-') === current.replace('_', '-'));
  return (
    <>
      <div className="grp-head">Dictation</div>
      <div className="group">
        <ValueRow
          label={
            <>
              Language{' '}
              <InfoTip label="About dictation">
                {mac
                  ? 'The composer’s mic turns speech into text with the Mac’s on-device model. Audio never leaves this computer. Each language downloads on first use.'
                  : 'The composer’s mic turns speech into text with Whisper on this computer. Audio never leaves it. The model downloads the first time you dictate.'}
              </InfoTip>
            </>
          }
        >
          <RowSelect
            ariaLabel="Dictation language"
            value={locale}
            options={[
              { value: '', label: own ? `Automatic (${own.name})` : 'Automatic' },
              ...langs.map((l) => ({ value: l.id, label: l.name }))
            ]}
            onChange={(v) => {
              setLocale(v);
              setDictationLocale(v || null);
            }}
          />
        </ValueRow>
        {!mac && (
          <ValueRow
            label="Speech model"
            hint={
              model === 'fast'
                ? 'Fast: 240 MB download, quick anywhere. Best in English.'
                : 'Accurate: 730 MB download, slower, much better outside English.'
            }
          >
            <RowSelect
              ariaLabel="Speech model"
              value={model}
              options={[
                { value: 'fast', label: 'Fast' },
                { value: 'accurate', label: 'Accurate' }
              ]}
              onChange={(v) => {
                const next = v === 'accurate' ? 'accurate' : 'fast';
                setModel(next);
                setDictationModel(next);
              }}
            />
          </ValueRow>
        )}
      </div>
    </>
  );
}

function KeyboardSection() {
  const [escapeAction, setEscapeAction] = useState<EscapeAction>('off');

  useEffect(() => {
    void window.stem.getSettings().then((s) => setEscapeAction(s.escapeAction));
  }, []);

  function selectEscapeAction(action: EscapeAction) {
    setEscapeAction(action); // optimistic; persist + reconcile from the saved settings
    // Notify the main window's composer (App) so the new mode applies immediately,
    // without waiting for a window focus cycle.
    window.dispatchEvent(new CustomEvent('stem:escape-action', { detail: action }));
    window.stem.updateEscapeAction(action).then((s) => setEscapeAction(s.escapeAction));
  }

  return (
    <>
      <div className="grp-head">Keyboard</div>
      <div className="group">
        <ValueRow
          label={
            <>
              Escape while streaming{' '}
              <InfoTip label="What Escape does while streaming">
                While a reply streams, Escape can stop it and put your message back in the
                composer. <strong>Single</strong> does both at once; <strong>Two-stage</strong> stops
                first and pulls the message back on a second press.
              </InfoTip>
            </>
          }
        >
          <RowSelect
            ariaLabel="Escape while streaming"
            value={escapeAction}
            options={[
              { value: 'off', label: 'Off', title: 'Escape does nothing in the composer' },
              { value: 'single', label: 'Single', title: 'One Escape stops the turn and pulls your message back' },
              { value: 'twoStage', label: 'Two-stage', title: 'First Escape stops; a second retracts your message' }
            ]}
            onChange={(v) => selectEscapeAction(v as EscapeAction)}
          />
        </ValueRow>
      </div>
    </>
  );
}

/** How loudly a scheduled run is allowed to reach you when it finds something. */
function NotificationsSection() {
  const [notify, setNotify] = useState<TaskNotifyMode>('alert');

  useEffect(() => {
    void window.stem.getSettings().then((s) => setNotify(s.tasks.notify));
  }, []);

  function select(mode: TaskNotifyMode) {
    setNotify(mode); // optimistic; persist + reconcile from the saved settings
    window.stem.updateTasksSettings({ notify: mode }).then((s) => setNotify(s.tasks.notify));
  }

  return (
    <>
      <div className="grp-head">Notifications</div>
      <div className="group">
        <ValueRow
          label="Scheduled tasks"
          hint={
            <>
              Results wait in your Inbox; this sets how much they interrupt{' '}
              <InfoTip label="How scheduled tasks reach you">
                A scheduled run speaks up only when it finds what it watches for.{' '}
                <strong>Pop-up</strong> brings Stem forward with a dialog. <strong>Nudge</strong> only
                bounces the dock. <strong>Inbox only</strong> never interrupts.
              </InfoTip>
            </>
          }
        >
          <RowSelect
            ariaLabel="Scheduled task notifications"
            value={notify}
            options={[
              { value: 'alert', label: 'Pop-up', title: 'Bring Stem to the front and show the message' },
              { value: 'nudge', label: 'Nudge', title: "Bounce the dock (flash the taskbar), but don't take focus" },
              { value: 'inbox', label: 'Inbox only', title: "Don't interrupt; it just shows as unread" }
            ]}
            onChange={(v) => select(v as TaskNotifyMode)}
          />
        </ValueRow>
      </div>
    </>
  );
}

/**
 * Settings → App → About: which build this is, and the "what's new" popup that rides
 * on it. Also the only place the version is shown at all, which is what you want
 * a user to read back to you when they report something.
 */
/** What the Updates row says about where the updater stands. */
function updateLine(u: UpdateStatus): string {
  switch (u.state) {
    case 'checking':
      return 'Checking…';
    case 'downloading':
      return `Downloading Stem ${u.available}…`;
    case 'ready':
      return `Stem ${u.available} is downloaded — it installs when you restart`;
    case 'error':
      // A newer build is known but the download or the swap failed (the
      // AppImage sits somewhere this user can't write, most often, or
      // Squirrel.Mac rejected the bundle): the page
      // is the way out, and the button beside this line opens it.
      if (u.available) return `Stem ${u.available} couldn't be installed automatically (${u.error}) — get it from the release page`;
      return `The last check failed; it will retry later`;
    default:
      if (u.available) return `Stem ${u.available} is available`;
      return u.checkedAt ? "You're up to date" : 'Not checked yet';
  }
}

function AboutSection() {
  const [notes, setNotes] = useState<ReleaseNotesSnapshot | null>(null);
  const [showOnUpdate, setShowOnUpdate] = useState(true);
  const [open, setOpen] = useState(false);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [checkAuto, setCheckAuto] = useState(true);

  useEffect(() => {
    void window.stem.getReleaseNotes().then(setNotes);
    void window.stem.getSettings().then((s) => {
      setShowOnUpdate(s.releaseNotes.showOnUpdate);
      setCheckAuto(s.updates.checkAutomatically);
    });
    void window.stem.getUpdateStatus().then(setUpdate);
    return window.stem.onUpdateStatus(setUpdate);
  }, []);

  function toggle() {
    const next = !showOnUpdate;
    setShowOnUpdate(next); // optimistic; reconcile from the saved settings
    window.stem.updateReleaseNotesSettings({ showOnUpdate: next }).then((s) =>
      setShowOnUpdate(s.releaseNotes.showOnUpdate)
    );
  }

  function toggleCheckAuto() {
    const next = !checkAuto;
    setCheckAuto(next); // optimistic; reconcile from the saved settings
    window.stem.updateUpdatesSettings({ checkAutomatically: next }).then((s) =>
      setCheckAuto(s.updates.checkAutomatically)
    );
  }

  // `none` is a dev run or a test — there is nothing a release could replace,
  // so the whole updates block stays out of the pane.
  const updatable = update !== null && update.mode !== 'none';
  const busy = update?.state === 'checking' || update?.state === 'downloading';

  return (
    <>
      <div className="grp-head">About</div>
      <div className="group">
        <ValueRow
          label={<strong>Stem {notes?.appVersion ?? '—'}</strong>}
          hint={updatable ? updateLine(update) : 'The version you’re running'}
        >
          {updatable &&
            (update.state === 'ready' ? (
              <button className="retrieval-test-btn" onClick={() => void window.stem.installUpdate()}>
                Restart now
              </button>
            ) : update.available && (update.mode === 'manual' || update.state === 'error') ? (
              <button
                className="retrieval-test-btn"
                onClick={() => void window.stem.installUpdate()}
                title="Open the release page to download it"
              >
                Get the update
              </button>
            ) : (
              <button
                className="retrieval-test-btn"
                onClick={() => void window.stem.checkForUpdates()}
                disabled={busy}
              >
                Check now
              </button>
            ))}
        </ValueRow>

        {updatable && (
          <ValueRow
            label="Check for updates automatically"
            hint={
              update.mode === 'auto'
                ? 'New releases download in the background and install on restart'
                : "A few times a day; new versions show here with a download link"
            }
          >
            <button
              className={`switch${checkAuto ? ' on' : ''}`}
              role="switch"
              aria-checked={checkAuto}
              aria-label="Check for updates automatically"
              onClick={toggleCheckAuto}
            />
          </ValueRow>
        )}

        <ValueRow
          label="Show what's new after an update"
          hint="Release notes on a new version’s first launch"
        >
          <button
            className={`switch${showOnUpdate ? ' on' : ''}`}
            role="switch"
            aria-checked={showOnUpdate}
            aria-label="Show what's new after an update"
            onClick={toggle}
          />
        </ValueRow>

        <ValueRow label={<span />}>
          <button className="link-btn" onClick={() => setOpen(true)} disabled={!notes}>
            View release notes
          </button>
        </ValueRow>
      </div>
      {open && notes && (
        <ReleaseNotesModal title="Release notes" entries={notes.entries} onClose={() => setOpen(false)} />
      )}
    </>
  );
}
