import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { setStemLinkNavigator } from './stemLinks';
import { Lock, MailPlus, SquarePen, PanelRight } from 'lucide-react';
import type {
  FolderSettings,
  AppSettings,
  AuthProviderId,
  ChatFormat,
  ChatHistory,
  ChatListResult,
  ChatMessage,
  ChatSummary,
  EscapeAction,
  MessageMeta,
  ModelSummary,
  ReleaseNotesSnapshot,
  RuntimeStatus,
  StartTurnResult,
  ScheduledTask,
  TaskNotifyPayload,
  TurnAttachment,
  ThreadStatus,
  UpdateStatus,
  ManageTabId
} from '../shared/types';
import { AUTH_PROVIDER_IDS, providerName } from '../shared/providers';
import { chatAfterArchive } from './chats/archive-next';
import { emptyInboxState, isUnread, placement, withArchived, withRead, type InboxState } from '../shared/inbox';
import { previewText } from '../shared/plain-text';
import { resendAttachments } from './attachments';
import { ChatView, type ChatViewHandle } from './chat/ChatView';
import { OnboardingGate } from './onboarding/OnboardingGate';
import { ShortcutHint, glyphsFor, useShortcut } from './shortcuts';
import { MANAGE_TAB_IDS, MANAGE_TAB_KEY, ManagePanel } from './manage/ManagePanel';
import { McpApprovalCard } from './manage/McpApprovalCard';
import { InstructionsApprovalCard } from './manage/InstructionsApprovalCard';
import { SkillApprovalCard } from './manage/SkillApprovalCard';
import { SkillsResetDialog } from './manage/SkillsResetDialog';
import { ApprovalNotice, MissedApprovalDialog } from './manage/ApprovalCard';
import { approvalsElsewhere, approvalsForThread } from './manage/approvalQueue';
import { useApprovals } from './manage/approvalStore';
import { DeleteThreadDialog } from './DeleteThreadDialog';
import { ShareDialog } from './share/ShareDialog';
import type { ShareSource } from '../shared/share';
import { CHATS_TAB_IDS, CHATS_TAB_KEY, type ChatsTab, type SendingDraftRow } from './chats/ChatList';
import {
  persistReturnChatId,
  readReturnChatId,
  resolveReturnChat,
  returnChatIdOnDelete,
  returnChatIdOnOpen
} from './chats/return-chat';
import { SnoozeMenu } from './chats/SnoozeMenu';
import { hasMailWaiting, useMail } from './mail/useMail';
import { MailComposeView, MailConversationView, type ExternalComposeInput, type MailForwardDraft, type MailViewHandle } from './mail/MailView';
import { ActivityIndicator } from './ui/ActivityIndicator';
import { TaskAlertModal } from './TaskAlertModal';
import { ReleaseNotesModal } from './ReleaseNotesModal';
import { UpdateModal } from './UpdateModal';
import { updateOffer } from '../shared/updates';
import { RecallRecommendation } from './RecallRecommendation';
import { RECALL_DEFAULTS_RELEASE, recommendedRetrievalPatch } from '../shared/recall-recommended';
import { DropOverlay } from './files/DropOverlay';
import { useWebSearch } from './webSearch';
import { useOverlayScrollbar } from './hooks/useOverlayScrollbar';
import { useOffline } from './hooks/useServerReachable';
import { useRememberedTab } from './hooks/useRememberedTab';
import { useShallowStable } from './hooks/useShallowStable';
import {
  EMPTY_STATE,
  appendSystemMessage,
  mergeDraftIntoReal,
  mergeQuickChatHandoff,
  type ThreadState
} from './chatState';
import {
  applyLiveTurns,
  attachBackendEvents,
  createSessionCore,
  deleteFromTurn,
  interruptActiveTurn,
  noteInterruptedTurn,
  removeFailedSend,
  rerunFromTurn as rerunFromTurnShared,
  sendTurn,
  type SessionCore
} from './session/turns';
import { useThreadStates } from './session/store';
import { ChatQueueStore, applyChatQueueChange, chatQueueSupported, useChatQueue } from './session/chatQueue';
import type { ComposerQueue } from './chat/QueuedMessages';
import { createHistoryRefresher, mergeRefreshedThread } from './session/history';
import { deletePendingIfCurrent, rekeyPendingIfCurrent } from './pendingTurn';
import { RequestGate } from './requestGate';
import { dismissTaskAlert, enqueueTaskAlert } from './taskAlerts';
import { practiceInput } from './chat/recorder-store';
import { useVoiceCall } from './chat/voice';
import { useVoiceHighlight } from './chat/voiceHighlight';
import { waitForTurnReply } from './session/turnReply';
import { requestManageIntent } from './manage/intents';

// Sentinel key for a brand-new chat that has no backend thread id yet. Its slice is
// migrated to the real thread id once the first turn returns one.
const DRAFT = '__draft__';
/** How long a spoken request waits for the chat to finish its current reply. */
const VOICE_IDLE_WAIT_MS = 3 * 60_000;

/** A new chat between Enter and the server taking its first message (see sendingDrafts). */
interface SendingDraft {
  turnId: string;
  /** The DRAFT generation it was sent from. */
  seq: number;
  title: string;
  /** The draft's messages as sent, the user's own bubble last. */
  messages: ChatMessage[];
  folderId: string | null;
  private: boolean;
  /** Set when the start failed: the message never reached the server. */
  error?: unknown;
}

// "This smells like an auth failure" match on a failed turn's error text. Used as
// the fallback classifier for API-key/local providers, where the getApiKey probe
// can't validate a stored key server-side. (OAuth providers are classified by the
// authoritative probe instead, so they don't rely on this.) A false positive only
// shows the re-sign-in screen, which has a "Back to chat" escape — but keep it tight.
const AUTH_ERROR_RE =
  /\b401\b|\b403\b|unauthori[sz]ed|invalid[_ ]?(api[_ ]?key|grant|token)|token.*(expired|revoked)|re-?authenticat|oauth|credential|sign[- ]?in|log[- ]?in.*(expired|required)/i;

export default function App() {
  const [status, setStatus] = useState<RuntimeStatus | null>(null);
  // Per-thread run/conversation state, keyed by thread id (or DRAFT for a new,
  // uncreated chat), owned by the shared session core. This is what lets several
  // chats run concurrently — each has its own messages/running/streaming slice
  // that events route into by threadId. The store reads synchronously, so async
  // continuations (startTurn resolution, openChat, events) never see stale state.
  const coreRef = useRef<SessionCore | null>(null);
  if (!coreRef.current) coreRef.current = createSessionCore();
  const core = coreRef.current;
  const threadStates = useThreadStates(core.store);
  const [showInspector, setShowInspector] = useState(true);
  // First-run wizard state (null until settings load). Completed=false + not
  // authenticated → the full welcome wizard; completed=true → the compact
  // re-sign-in variant.
  const [onboardingCompleted, setOnboardingCompleted] = useState<boolean | null>(null);
  // Set when a turn fails with an auth-looking error while status.ok — an expired
  // refresh token still leaves auth.json on disk, so status() can't detect it.
  // Renders the re-auth wizard over the app; cleared on re-login or dismiss.
  const [authProblem, setAuthProblem] = useState<string | null>(null);
  // The specific dead provider behind an authProblem, so the re-auth gate can
  // deep-link straight to it ("Reconnect ChatGPT") instead of the generic chooser.
  const [authProvider, setAuthProvider] = useState<AuthProviderId | null>(null);
  // Whether the full-screen re-auth gate is open. Detection only raises the
  // non-blocking banner (authProblem); the gate opens deliberately when the user
  // clicks Reconnect, so a dead token never hijacks the screen.
  const [reauthOpen, setReauthOpen] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  // The centre pane's mail surface: an open conversation or the compose form.
  // Set → MailView replaces ChatView; opening a chat (or ⌘N) clears it. The
  // chat slice underneath is untouched, so nothing is lost by switching over.
  const [mailView, setMailView] = useState<
    { kind: 'conversation'; id: string } | { kind: 'compose'; forward?: MailForwardDraft } | null
  >(null);
  // The sidebar's Inbox | Chats sub-tab. Owned here (not remembered inside
  // ChatList) because the open-a-chat handlers below need to know whether the
  // Inbox was selected at that moment — that is what pins the Return-to-chat row.
  const [chatsTab, setChatsTab] = useRememberedTab<ChatsTab>(CHATS_TAB_KEY, CHATS_TAB_IDS, 'inbox');
  // The right-hand panel's tab, held here rather than in ManagePanel so the View
  // menu (and ⌘,) can switch it — even while the panel is hidden.
  const [manageTab, setManageTab] = useRememberedTab<ManageTabId>(MANAGE_TAB_KEY, MANAGE_TAB_IDS, 'chats');
  // Public share links: one answer (turnId) or the whole chat.
  const [shareTarget, setShareTarget] = useState<{ source: ShareSource; anchorId: string } | null>(null);
  const chatsTabRef = useRef(chatsTab);
  chatsTabRef.current = chatsTab;
  // The Return-to-chat target: the ordinary chat last opened (or created) while
  // the Inbox was selected. Explicit and persisted — never inferred from recency,
  // never expiring; see return-chat.ts for the full contract.
  const [returnChatId, setReturnChatIdState] = useState<string | null>(() => readReturnChatId());
  // True once a server list has arrived — before that, the target can't be judged
  // orphaned against a list that is merely still empty at startup.
  const [chatsLoaded, setChatsLoaded] = useState(false);
  // The active thread queued for deletion behind the ⌃X confirm popup (null = closed).
  const [pendingDelete, setPendingDelete] = useState<{ threadId: string; title: string } | null>(null);
  // The snooze picker opened by ⌘⇧S, and the threads it will apply to. The chat
  // list has its own for the click path; this one has to work without the list.
  const [snoozePicker, setSnoozePicker] = useState<{ ids: string[]; x: number; y: number } | null>(null);
  // Scheduled tasks: the full list (drives chat badges) + FIFO notify_user alerts.
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [taskAlerts, setTaskAlerts] = useState<TaskNotifyPayload[]>([]);
  const taskAlert = taskAlerts[0] ?? null;
  // "What's new": set once, after onboarding, when this build has notes the user
  // hasn't been shown. Null the rest of the time — including for a fresh install,
  // which main seeds as already-seen so it never opens on a first launch.
  const [releaseNotes, setReleaseNotes] = useState<ReleaseNotesSnapshot | null>(null);
  const [releaseNotesShowAll, setReleaseNotesShowAll] = useState(false);
  // A newer release, as main last reported it. The banner only rises for the
  // two states worth interrupting for — downloaded-and-waiting (`ready`) or
  // available on an install that can't fetch it itself (`manual`) — and a
  // dismissal holds for this run; the update itself waits in Settings → App.
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  // The version the popup has already interrupted for this launch. It opens
  // once per launch per version — every launch, until the update is done — and
  // never over the release notes, which are read first.
  const [updatePromptedFor, setUpdatePromptedFor] = useState<string | null>(null);
  // The dialog only opens when the preference is on (main withholds `unseen`
  // otherwise), so `true` is the state it opens in — not an assumption.
  const [releaseNotesShowOnUpdate, setReleaseNotesShowOnUpdate] = useState(true);
  // Display-only mirror of pendingDraftFolderRef so the empty-state welcome can
  // tell the user which folder a new draft will be saved in (the ref itself is
  // non-reactive, used only on the send path).
  const [draftFolderId, setDraftFolderId] = useState<string | null>(null);
  // Same pattern for the draft's Private toggle: the ref is what the send reads
  // (an event callback), the state is what the welcome screen and toolbar show.
  const [draftPrivate, setDraftPrivate] = useState(false);
  const pendingDraftPrivateRef = useRef(false);
  // Memory debug: when on, the Facts tab previews which facts the current draft
  // would inject. Reset on send (the draft is consumed) and mirrors the live draft.
  const [previewActive, setPreviewActive] = useState(false);
  const [previewDraft, setPreviewDraft] = useState('');
  const [chatList, setChatList] = useState<ChatListResult>({
    chats: [],
    folders: [],
    inbox: emptyInboxState()
  });
  // Optimistic rows for chats created this session that the backend's thread/list hasn't
  // returned yet (a brand-new thread isn't listed until its first turn persists).
  // Keyed by threadId; dropped once the real list includes them.
  const [pendingChats, setPendingChats] = useState<Record<string, ChatSummary>>({});
  // New chats whose first send has not been taken by the server yet, keyed by
  // the turn id. Until the start returns there is no thread id and so no row
  // in pendingChats: a 10 MB PDF on a slow uplink is minutes of that, and a
  // user who opened another chat meanwhile lost sight of theirs — for good if
  // the upload then failed. ChatList shows these as Sending… / Not sent rows.
  const [sendingDrafts, setSendingDrafts] = useState<Record<string, SendingDraft>>({});
  const sendingDraftsRef = useRef(sendingDrafts);
  sendingDraftsRef.current = sendingDrafts;
  const inspectorScroll = useOverlayScrollbar();
  // Imperative handle to the active ChatView so the drop overlay can push files
  // ("Add to this conversation") into its composer.
  const chatViewRef = useRef<ChatViewHandle>(null);
  // Same job for an open mail view (reply box or compose form). When mail holds
  // the centre pane the ChatView is mounted but hidden — a drop routed there
  // would vanish into an invisible composer, so route by what the user sees.
  const mailPaneRef = useRef<MailViewHandle>(null);
  const mailPaneShowingRef = useRef(false);
  const onDropToChat = useCallback((files: File[]) => {
    if (mailPaneShowingRef.current) mailPaneRef.current?.addAttachments(files);
    else chatViewRef.current?.addAttachments(files);
  }, []);
  // Bumped by `newConversation`; the effect beside it focuses the composer.
  const [focusComposerSeq, setFocusComposerSeq] = useState(0);

  // Navigation state the event pipeline and IPC continuations need synchronously.
  const activeThreadIdRef = useRef(activeThreadId);
  // The Chats tab's rows top to bottom, written by ChatList on every render.
  const chatOrderRef = useRef<readonly string[]>([]);
  activeThreadIdRef.current = activeThreadId;
  // Bumped every time the DRAFT slice is reset (New chat / Quick Chat). Captured
  // at send time so a turn that resolves late only adopts its real thread id when
  // the draft it was sent for is still the current one — otherwise the user has
  // moved on to a fresh draft and we must not steal focus into the old thread.
  const draftSeqRef = useRef(0);
  // Only the latest asynchronous sidebar open may select/replace a chat.
  const openGateRef = useRef(new RequestGate());
  // Folder a pending new draft should land in once its real thread is created
  // (set by the per-folder New-chat button; null for a root-level new chat).
  const pendingDraftFolderRef = useRef<string | null>(null);
  // Threads deleted this session — late backend events for them are ignored so a
  // dying turn can't resurrect a removed chat's slice.
  const deletedThreadsRef = useRef(new Set<string>());
  const refreshThreadHistory = useMemo(
    () => createHistoryRefresher(
      core.store,
      (id) => window.stem.readChatHistory(id),
      (id) => deletedThreadsRef.current.has(id)
    ),
    [core]
  );

  // The currently visible slice. DRAFT when no real thread is open yet.
  const activeKey = activeThreadId ?? DRAFT;
  const cur = threadStates[activeKey] ?? EMPTY_STATE;

  // Patch one thread's slice (functional, so concurrent updates never clobber).
  const setThread = useCallback(
    (key: string, patch: (s: ThreadState) => Partial<ThreadState>) => core.store.patch(key, patch),
    [core]
  );

  // Status-dot map for the chat rows, derived from the per-thread slices. Shallow-
  // stabilized so streaming deltas (new slice objects, same statuses) don't defeat
  // ManagePanel's memo.
  const threadStatuses = useShallowStable(
    useMemo(() => {
      const out: Record<string, ThreadStatus> = {};
      for (const [tid, s] of Object.entries(threadStates)) {
        if (tid === DRAFT) continue;
        out[tid] = s.status;
      }
      return out;
    }, [threadStates])
  );

  // Once the backend's list includes an optimistic chat, drop our stand-in for it so the
  // authoritative title/folder takes over (and we don't render a duplicate).
  useEffect(() => {
    setPendingChats((prev) => {
      const known = new Set(chatList.chats.map((c) => c.threadId));
      let changed = false;
      const next: Record<string, ChatSummary> = {};
      for (const [id, summary] of Object.entries(prev)) {
        if (known.has(id)) changed = true;
        else next[id] = summary;
      }
      return changed ? next : prev;
    });
  }, [chatList]);

  // Sidebar data: the backend's chats plus any session-created chats it hasn't listed yet,
  // so a brand-new chat has a row (and stays selectable) the moment it's created.
  const displayList = useMemo<ChatListResult>(() => {
    const known = new Set(chatList.chats.map((c) => c.threadId));
    const extras = Object.values(pendingChats).filter((c) => !known.has(c.threadId));
    return extras.length ? { ...chatList, chats: [...extras, ...chatList.chats] } : chatList;
  }, [chatList, pendingChats]);
  // The current inbox state for handlers that live outside the render cycle
  // (the settled-turn read stamp below reads it from an event callback).
  const inboxRef = useRef(displayList.inbox);
  inboxRef.current = displayList.inbox;

  // ---- mail ----
  // The Inbox is mail now. One copy of the mail state for the whole window:
  // the list in the rail, the conversation/compose views in the centre pane,
  // and the unread badge all read from here.
  const mailApi = useMail(!!status?.ok);
  const { mail } = mailApi;
  const mailRef = useRef(mail);
  mailRef.current = mail;
  // What the centre pane actually shows — the same condition that hides the
  // chatview-host below, shared so drop routing can't disagree with the DOM.
  const mailPaneShowing =
    mailView?.kind === 'compose' ||
    (mailView?.kind === 'conversation' && mail.conversations.some((c) => c.id === mailView.id));
  mailPaneShowingRef.current = mailPaneShowing;

  // Unread mail conversations waiting in the Inbox — the count badge on the
  // Chats rail tab. Only the Inbox placement counts: an archived or snoozed
  // conversation is one you've decided about, and a badge you can't clear
  // without un-archiving would be a nag, not a signal.
  const inboxUnreadCount = useMemo(
    () =>
      mail.conversations.filter((c) => {
        const subject = { threadId: c.id, updatedAt: c.userUpdatedAt };
        return (
          hasMailWaiting(c) &&
          placement(subject, mail.inbox, Date.now()) === 'inbox' &&
          isUnread(subject, mail.inbox)
        );
      }).length,
    [mail]
  );

  /** Open a mail conversation in the centre pane; opening is what marks it read. */
  const openMail = useCallback(
    (conversationId: string) => {
      setMailView({ kind: 'conversation', id: conversationId });
      mailApi.setRead([conversationId], true);
    },
    [mailApi]
  );

  // A reply landing in the conversation you are reading marks itself read, the
  // same rule the open chat follows — but never overrule an explicit unread.
  useEffect(() => {
    if (mailView?.kind !== 'conversation' || !document.hasFocus()) return;
    const subject = mail.conversations.find((c) => c.id === mailView.id);
    if (!subject) return;
    const row = { threadId: subject.id, updatedAt: subject.userUpdatedAt };
    if (mail.inbox.entries[subject.id]?.forcedUnread) return;
    if (isUnread(row, mail.inbox)) mailApi.setRead([subject.id], true);
  }, [mail, mailView, mailApi]);

  // Thread ids that own at least one scheduled task → a clock badge on those chat rows.
  const scheduledThreadIds = useMemo(() => new Set(tasks.map((t) => t.threadId)), [tasks]);

  // Permission asks (run_command, coding agents). The active chat shows its own
  // as a card above the composer; every other chat gets a notice bar and a dot
  // on its sidebar row, so the ask is answered where the turn is waiting.
  const { pending: pendingApprovals } = useApprovals();
  const activeApprovals = useMemo(
    () => approvalsForThread(pendingApprovals, activeThreadId),
    [pendingApprovals, activeThreadId]
  );
  const otherApprovals = useMemo(
    () => approvalsElsewhere(pendingApprovals, activeThreadId),
    [pendingApprovals, activeThreadId]
  );
  const approvalThreadIds = useMemo(
    () => new Set(pendingApprovals.map((a) => a.request.threadId)),
    [pendingApprovals]
  );
  const approvalChatTitle = useCallback(
    (threadId: string) => {
      const chat = displayList.chats.find((c) => c.threadId === threadId);
      return chat ? (chat.subject ?? chat.title) : null;
    },
    [displayList]
  );

  // ---- the Inbox's Return-to-chat row ----
  /** An ordinary chat became the centre pane. Sets/replaces the target only if
   *  the Inbox was the selected sidebar section at that moment. */
  const noteChatOpened = useCallback((threadId: string) => {
    setReturnChatIdState((prev) => {
      const next = returnChatIdOnOpen(prev, threadId, chatsTabRef.current === 'inbox');
      if (next !== prev) persistReturnChatId(next);
      return next;
    });
  }, []);
  const dismissInboxReturn = useCallback(() => {
    persistReturnChatId(null);
    setReturnChatIdState(null);
  }, []);
  // Resolved against the live sidebar data — optimistic rows included, so a chat
  // created seconds ago (not yet in the backend's list) still counts as present.
  const inboxReturn = useMemo(
    () =>
      resolveReturnChat({
        returnChatId,
        chats: displayList.chats,
        chatsLoaded,
        inbox: displayList.inbox,
        now: Date.now(),
        activeThreadId,
        mailPaneOpen: mailView !== null
      }),
    [returnChatId, displayList.chats, displayList.inbox, chatsLoaded, activeThreadId, mailView]
  );
  // A target the loaded list no longer contains (deleted here or on another
  // device) or that was archived can't be returned to — drop it rather than
  // keep a dead pointer.
  useEffect(() => {
    if (inboxReturn.orphaned) dismissInboxReturn();
  }, [inboxReturn.orphaned, dismissInboxReturn]);

  // Folder name shown on the new-chat welcome screen — only while a fresh draft is
  // current (activeThreadId === null) and it targets a folder.
  const draftFolderName = useMemo(
    () =>
      activeThreadId === null && draftFolderId
        ? chatList.folders.find((f) => f.id === draftFolderId)?.name ?? null
        : null,
    [activeThreadId, draftFolderId, chatList.folders]
  );

  // Model / effort / speed — per-turn overrides, remembered across launches.
  const [models, setModels] = useState<ModelSummary[]>([]);
  const [modelId, setModelId] = useState<string | null>(() => localStorage.getItem('stem.modelId'));
  const [effort, setEffort] = useState<string | null>(() => localStorage.getItem('stem.effort'));
  const [serviceTier, setServiceTier] = useState<string | null>(
    () => localStorage.getItem('stem.serviceTier')
  );
  // Output format for NEW chats — 'mdx' (rich components, default) or 'md' (plain
  // Markdown). An existing chat has its own format, stored with it on the server
  // (ChatSummary.format), because it picks the system prompt its worker runs on.
  const [defaultFormat, setDefaultFormat] = useState<ChatFormat>(
    () => (localStorage.getItem('stem.format') === 'md' ? 'md' : 'mdx')
  );
  // The open chat's format. A chat the list doesn't know yet is the one just
  // started from the draft, so it is still in the default it was created with.
  const activeChatFormat = useMemo<ChatFormat>(() => {
    if (activeThreadId === null) return defaultFormat;
    const chat = displayList.chats.find((c) => c.threadId === activeThreadId);
    return chat ? (chat.format ?? 'mdx') : defaultFormat;
  }, [activeThreadId, displayList, defaultFormat]);
  // Web search for main-window turns. Unlike the pickers above this one lives in
  // settings rather than localStorage — it is the same switch Settings → App
  // shows, and the server reads it when the turn starts.
  const { enabled: webSearch, toggle: toggleWebSearch } = useWebSearch('main');
  const selectedModel = models.find((m) => m.id === modelId) ?? null;
  // Ref mirrors so the (mount-only) backend-event handler can resolve the failed
  // turn's provider from the latest models/selection without a stale closure.
  const modelsRef = useRef(models);
  modelsRef.current = models;
  const modelIdRef = useRef(modelId);
  modelIdRef.current = modelId;
  const authProviderRef = useRef(authProvider);
  authProviderRef.current = authProvider;

  // Escape-to-retract behavior (Settings → App → Input). Read from persisted settings;
  // re-read on window focus so a change in the Settings tab applies without a restart.
  const [escapeAction, setEscapeAction] = useState<EscapeAction>('off');
  // Settings → Features → Voice chat; the server refuses a call when it is off,
  // this only decides whether the composer offers one.
  const [voiceAllowed, setVoiceAllowed] = useState(false);
  useEffect(() => {
    const load = () => {
      if (window.stem)
        window.stem.getSettings().then((s) => {
          setEscapeAction(s.escapeAction);
          setOnboardingCompleted(s.onboarding.completed);
          setVoiceAllowed(s.chatFeatures.voice?.allow !== false);
        });
    };
    load();
    // Re-read on focus (covers external edits) and on the in-window event the
    // Settings tab fires when the user changes the mode, so it applies immediately.
    const onChanged = (e: Event) => setEscapeAction((e as CustomEvent<EscapeAction>).detail);
    window.addEventListener('focus', load);
    window.addEventListener('stem:chat-features', load);
    window.addEventListener('stem:escape-action', onChanged as EventListener);
    return () => {
      window.removeEventListener('focus', load);
      window.removeEventListener('stem:chat-features', load);
      window.removeEventListener('stem:escape-action', onChanged as EventListener);
    };
  }, []);

  // Raise the release notes once the wizard is behind us (main returns nothing
  // unseen before that). Fetched exactly once per launch — the notes ship inside
  // the build, so they cannot change while the app is open.
  const releaseNotesAskedRef = useRef(false);
  // The recall setup to offer a switch from, fetched only when the popup covers
  // the release that changed the defaults — an install that upgraded past it
  // once is never asked twice, and a fresh install already has the new models.
  const [releaseNotesRetrieval, setReleaseNotesRetrieval] = useState<AppSettings['retrieval'] | null>(null);
  useEffect(() => {
    if (!onboardingCompleted || releaseNotesAskedRef.current || !window.stem) return;
    releaseNotesAskedRef.current = true;
    void window.stem.getReleaseNotes().then((snapshot) => {
      if (snapshot.unseen.length === 0) return;
      setReleaseNotes(snapshot);
      if (!snapshot.unseen.includes(RECALL_DEFAULTS_RELEASE)) return;
      void window.stem.getSettings().then((s) => {
        if (recommendedRetrievalPatch(s.retrieval)) setReleaseNotesRetrieval(s.retrieval);
      });
    });
  }, [onboardingCompleted]);

  // Where the updater stands: asked once (the first push can predate this
  // window), then pushed on every change.
  useEffect(() => {
    if (!window.stem) return;
    void window.stem.getUpdateStatus().then(setUpdate);
    return window.stem.onUpdateStatus(setUpdate);
  }, []);

  // A retract request hands its captured text/attachments here; ChatView applies it
  // to the composer on the next render. Routed through App (not a direct setDraft)
  // because retracting a brand-new chat deletes it and remounts ChatView — the
  // restore must survive that remount, so whichever instance is mounted picks it up.
  const [pendingRestore, setPendingRestore] = useState<{
    text: string;
    attachments: TurnAttachment[];
    nonce: number;
  } | null>(null);
  const restoreNonceRef = useRef(0);

  const [bridgeError, setBridgeError] = useState<string | null>(null);

  /** The server has stopped answering: everything below is this Mac's cache. */
  const offline = useOffline();

  const refreshStatus = useCallback(async () => {
    if (!window.stem) {
      setBridgeError('The preload bridge failed to load (window.stem is undefined).');
      return;
    }
    setStatus(await window.stem.runtimeStatus());
  }, []);

  // ---- optimistic inbox triage ----
  //
  // Every inbox mutator answers with the fresh chat list, but on a slow link
  // that answer is the better part of a second away, and a bold dot that hangs
  // around after you clicked it reads as a click that didn't take. So the
  // renderer applies the same stamp the server is about to (the with* mirrors
  // in shared/inbox.ts) the instant the user acts, and reconciles when the
  // answer lands.
  //
  // The map holds the patches still in flight, so any list arriving from
  // elsewhere in the meantime — a refresh, a cache:fresh push, an earlier
  // mutation's answer — gets them re-applied on top rather than visibly
  // reverting a triage the user already made.
  const pendingInboxPatches = useRef(new Map<number, (inbox: InboxState) => InboxState>());
  const inboxPatchSeq = useRef(0);

  /** Adopt a server-fresh list, keeping any optimistic inbox patches in flight. */
  const applyServerList = useCallback((list: ChatListResult) => {
    setChatsLoaded(true);
    setChatList(() => {
      let inbox = list.inbox;
      for (const patch of pendingInboxPatches.current.values()) inbox = patch(inbox);
      return inbox === list.inbox ? list : { ...list, inbox };
    });
  }, []);

  const refreshChats = useCallback(async () => {
    if (!window.stem) return;
    applyServerList(await window.stem.listChats());
  }, [applyServerList]);

  /** Patch the inbox now, fire the write, reconcile with what it returns. */
  const mutateInbox = useCallback(
    (patch: (inbox: InboxState) => InboxState, call: () => Promise<ChatListResult>) => {
      const seq = ++inboxPatchSeq.current;
      pendingInboxPatches.current.set(seq, patch);
      setChatList((prev) => ({ ...prev, inbox: patch(prev.inbox) }));
      // Mirror into the ref synchronously: an event callback (the settled-turn
      // read stamp) may consult it before React commits the state above.
      inboxRef.current = patch(inboxRef.current);
      call()
        .then((list) => {
          pendingInboxPatches.current.delete(seq);
          applyServerList(list);
        })
        .catch(() => {
          // The write failed (offline, server error). Drop the optimistic stamp
          // and refetch so the screen settles back to what the server holds.
          pendingInboxPatches.current.delete(seq);
          void refreshChats();
        });
    },
    [applyServerList, refreshChats]
  );

  // The chats' updatedAt map, read at act time so the optimistic read stamp can
  // apply the same clock-skew guard the server does (see setRead in
  // server/workspace/inbox.ts). A ref so triage handlers don't have to be
  // rebuilt on every list change.
  const chatsForStampsRef = useRef(chatList.chats);
  chatsForStampsRef.current = chatList.chats;
  const updatedAtMap = useCallback(
    () => new Map(chatsForStampsRef.current.map((c) => [c.threadId, c.updatedAt] as const)),
    []
  );

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  // Load the chat list once the runtime is ready (thread/list needs the server up).
  useEffect(() => {
    if (status?.ok) refreshChats();
  }, [status?.ok, refreshChats]);

  // The server changed the list without being asked — a background subject write
  // that has just renamed a thread. Push, so the row updates the moment it lands
  // instead of on whatever the next refresh happens to be.
  useEffect(() => window.stem?.onChatsChanged(() => void refreshChats()), [refreshChats]);

  // A read answered from the offline cache (stale-while-revalidate on remote
  // installs) has its wire answer now, and it differs from what was served.
  // Adopt it — the settings branch covers this component's own reads; panes
  // refetch on mount and get the revalidated copy then.
  useEffect(
    () =>
      window.stem?.onCacheFresh(({ channel, result }) => {
        if (channel === 'chats:list') {
          applyServerList(result as ChatListResult);
        } else if (channel === 'settings:get') {
          const s = result as AppSettings;
          setEscapeAction(s.escapeAction);
          setOnboardingCompleted(s.onboarding.completed);
        }
      }),
    [applyServerList]
  );

  // Fetch the model catalog once the runtime is ready; seed defaults from the backend
  // (the `isDefault` model + its default effort) when nothing is remembered yet.
  const refreshModels = useCallback(() => {
    window.stem.listModels().then((list) => {
      setModels(list);
      setModelId((cur) => {
        if (cur && list.some((m) => m.id === cur)) return cur;
        const fallback = list.find((m) => m.isDefault) ?? list[0];
        if (fallback) {
          setEffort((e) => e ?? fallback.defaultEffort);
          return fallback.id;
        }
        return cur;
      });
    });
  }, []);
  useEffect(() => {
    if (status?.ok) refreshModels();
  }, [status?.ok, refreshModels]);

  // Providers added/removed in Settings: the auth set (and with it the model
  // catalog) changed under us — re-pull both. Fired by the AI-providers section.
  useEffect(() => {
    const onChanged = () => {
      void refreshStatus();
      refreshModels();
    };
    window.addEventListener('stem:providers-changed', onChanged);
    return () => window.removeEventListener('stem:providers-changed', onChanged);
  }, [refreshStatus, refreshModels]);

  // Persist the remembered selections. The model goes to the SERVER as well as
  // localStorage: every background job (chat subjects, memory, skills curation,
  // the safety check) falls back to "the model you chat with", and for years
  // that meant `defaults.model`, which was written once at sign-in and never
  // again. Anyone who changed their model left the whole background running on
  // whatever the wizard picked — and Quick Chat's "Same as main" named it.
  useEffect(() => {
    if (!modelId) return;
    localStorage.setItem('stem.modelId', modelId);
    void window.stem.updateDefaults({ model: modelId }).catch(() => undefined);
  }, [modelId]);
  useEffect(() => {
    if (effort) localStorage.setItem('stem.effort', effort);
  }, [effort]);
  useEffect(() => {
    if (serviceTier) localStorage.setItem('stem.serviceTier', serviceTier);
    else localStorage.removeItem('stem.serviceTier');
  }, [serviceTier]);
  useEffect(() => {
    localStorage.setItem('stem.format', defaultFormat);
  }, [defaultFormat]);
  // Before 0.6.0 'stem.format' was the format of EVERY chat, sent with each
  // turn. Chats without a stored format now count as MDX, so a client that was
  // on Markdown marks the chats it already has, once. The marker is written
  // only after the server took it, so a failed call retries on the next launch.
  useEffect(() => {
    if (localStorage.getItem('stem.format.perChat')) return;
    if (localStorage.getItem('stem.format') !== 'md') {
      localStorage.setItem('stem.format.perChat', '1');
      return;
    }
    window.stem.adoptPlainFormat().then(
      (list) => {
        localStorage.setItem('stem.format.perChat', '1');
        applyServerList(list);
      },
      () => undefined
    );
  }, [applyServerList]);

  // Switching models: clamp effort to what the new model supports, and drop a
  // Fast selection when the new model has no priority (Fast) tier.
  const onSelectModel = useCallback(
    (id: string) => {
      const m = models.find((x) => x.id === id);
      setModelId(id);
      if (m) {
        setEffort((e) => (e && m.supportedEfforts.includes(e) ? e : m.defaultEffort));
        if (!m.serviceTiers.some((t) => t.id === 'priority')) setServiceTier(null);
      }
    },
    [models]
  );

  // Classify a failed turn (or a pi death during one) as an auth problem or not.
  // status.ok can't flip by itself — an expired token still leaves auth.json — so
  // this is how the re-sign-in screen gets raised. For OAuth providers we ask the
  // authoritative getApiKey probe (does the credential still yield a key?); for
  // API-key/local providers, which the probe can't validate server-side, we fall
  // back to the error-text heuristic.
  const handlePossibleAuthFailure = useCallback(
    async (err: string | undefined, turnId?: string): Promise<void> => {
      const modelForTurn = (turnId && core.turnMeta.get(turnId)?.model) || modelIdRef.current;
      const provider = modelForTurn ? modelsRef.current.find((m) => m.id === modelForTurn)?.provider : undefined;
      if (provider && (AUTH_PROVIDER_IDS as string[]).includes(provider)) {
        try {
          const { alive } = await window.stem.checkAuth(provider);
          if (!alive) {
            setAuthProblem(err ?? 'Your session has expired.');
            setAuthProvider(provider as AuthProviderId);
          }
          return;
        } catch {
          // Probe unavailable — fall through to the heuristic below.
        }
      }
      if (err && AUTH_ERROR_RE.test(err)) setAuthProblem(err);
    },
    [core]
  );

  // Install the shared backend-event pipeline: deltas coalesced to one state
  // update per frame, settled-turn/pending bookkeeping handled by the core; this
  // host supplies routing (drop deleted threads) and the status-dot policy.
  useEffect(() => {
    const events = attachBackendEvents(core, {
      routeEvent: (threadId) =>
        threadId && !deletedThreadsRef.current.has(threadId) ? threadId : null,
      settledStatus: (method, id) => {
        // This callback runs inside the terminal-event reducer. Wait until it
        // has cleared `running`, then fetch the persisted user message too:
        // another device's user bubble is absent from the normal event stream.
        if (id) queueMicrotask(() => void refreshThreadHistory(id));
        // A settled turn bumps the thread's mtime, which is what the Inbox reads as
        // "something happened here". If it happened in the chat you're looking at —
        // window focused, so you're actually seeing the answer — stamp it read so
        // your own reply can't mark the thread unread; otherwise leave it — the
        // mtime now sits past readAt and the row goes bold on its own (a blurred
        // window counts as away, and the reading-marks-read effect below consumes
        // the unread when focus returns). Either way refresh the list so the Inbox
        // and the tab badge stay honest.
        if (id) {
          // Same rule as the reading-marks-read effect: forcedUnread is a
          // decision, and this automatic stamp must not overrule it — a user who
          // marked the thread unread while the turn was settling keeps that.
          if (
            id === activeThreadIdRef.current &&
            document.hasFocus() &&
            !inboxRef.current.entries[id]?.forcedUnread
          )
            void window.stem
              .setInboxRead([id], true)
              .then(applyServerList)
              .catch(() => {});
          else void refreshChats();
        }
        if (method === 'turn/failed') return 'error';
        if (method === 'turn/completed') {
          // Mark unread (a solid dot) if it finished while another chat was open.
          return id === activeThreadIdRef.current ? 'idle' : 'done';
        }
        return 'idle';
      },
      onTurnFailed: (error, turnId) => void handlePossibleAuthFailure(error, turnId),
      // If a turn was in flight when pi died, a dead token may have killed it at
      // startup/stream (which never reaches turn/failed), so classify it too.
      onProcessExit: (wasRunning) => {
        if (wasRunning) void handlePossibleAuthFailure(undefined);
      }
    });
    return events.detach;
  }, [core, handlePossibleAuthFailure, refreshChats, applyServerList, refreshThreadHistory]);

  // Scheduled tasks: keep the list in sync (drives chat badges + the Tasks tab)
  // and raise the alert modal when a run calls notify_user. Runs themselves
  // happen in threads of their own that no chat shows; the mail is the surfacing.
  useEffect(() => {
    window.stem.listTasks().then(setTasks);
    const offChanged = window.stem.onTasksChanged(setTasks);
    const offNotify = window.stem.onTaskNotify((alert) => {
      setTaskAlerts((queue) => enqueueTaskAlert(queue, alert));
    });
    return () => {
      offChanged();
      offNotify();
    };
  }, []);

  // The composer's format toggle: on a draft it sets the default for new chats;
  // on an open chat it switches that chat, whose next turn moves to a worker of
  // the other kind. The new chat's own default is left alone either way.
  const onChangeFormat = useCallback(
    (next: ChatFormat) => {
      const threadId = activeThreadIdRef.current;
      if (threadId === null) {
        setDefaultFormat(next);
        return;
      }
      // quiet: a failed switch leaves the toggle showing the chat's real
      // format (it reads from the list), so there is nothing to undo.
      window.stem.setChatFormat(threadId, next).then(applyServerList, () => undefined);
    },
    [applyServerList]
  );

  // The composer paused on a draft: let the server run its turn's memory and
  // skill matching now, so Send does not wait for it. A new chat that will be
  // private says so, and nothing is computed for it.
  const onDraftPause = useCallback((text: string) => {
    const threadId = activeThreadIdRef.current;
    window.stem
      .prefetchTurn({
        text,
        ...(threadId ? { threadId } : {}),
        ...(threadId === null && pendingDraftPrivateRef.current ? { private: true } : {})
      })
      // quiet: an older server without the channel, or offline — Send just does the work itself.
      .catch(() => undefined);
  }, []);

  const onSend = useCallback(
    async (
      text: string,
      attachments: TurnAttachment[] = [],
      // The voice call's ask_stem: told the turn's id, then what the start answered.
      hooks?: { onTurnId?(turnId: string): void; onResult?(result: StartTurnResult): void }
    ) => {
      // Where this turn's state lives: the open thread, or DRAFT for a new chat.
      const sendKey = activeThreadIdRef.current ?? DRAFT;
      // Capture ownership BEFORE any asynchronous work. A disk-image read must
      // not let navigation reclassify this send as belonging to a newer draft.
      const sendSeq = draftSeqRef.current;
      const sendFolder = pendingDraftFolderRef.current;
      const sendPrivate = pendingDraftPrivateRef.current;
      const meta: MessageMeta = { model: modelId ?? undefined, effort: effort ?? undefined, serviceTier };
      // The draft is consumed — drop back to showing this chat's last injected set.
      setPreviewActive(false);
      await sendTurn(core, {
        key: sendKey,
        text,
        attachments,
        meta,
        isNewChat: sendKey === DRAFT,
        ...(sendKey === DRAFT ? { draftGeneration: sendSeq, captureDraftMessages: true } : {}),
        start: async (input) => {
          hooks?.onTurnId?.(input.turnId);
          const tracked = sendKey === DRAFT ? input.turnId : null;
          if (tracked) {
            const draft: SendingDraft = {
              turnId: tracked,
              seq: sendSeq,
              title: previewText(text) || 'New chat',
              // Registered by sendTurn before it calls start.
              messages: core.pendingSends.get(DRAFT)?.draftMessages ?? [],
              folderId: sendFolder ?? null,
              private: sendPrivate
            };
            setSendingDrafts((prev) => ({ ...prev, [tracked]: draft }));
          }
          let result: StartTurnResult;
          try {
            result = await window.stem.startTurn({
              input: input.text,
              turnId: input.turnId,
              threadId: sendKey === DRAFT ? undefined : sendKey,
              // Only meaningful on the creating turn; the server stores it with the thread.
              ...(sendKey === DRAFT && sendPrivate ? { private: true } : {}),
              model: modelId ?? undefined,
              effort: effort ?? undefined,
              serviceTier,
              // Only meaningful on the creating turn, like `private`.
              ...(sendKey === DRAFT ? { format: defaultFormat } : {}),
              attachments: input.attachments.length ? input.attachments : undefined,
              // A draft card's "Practice run": this send starts it (recorder-store).
              ...(sendKey !== DRAFT ? practiceInput(sendKey) : {})
            });
          } catch (e) {
            if (tracked) {
              // Failed in plain sight: the draft shows the error and Retry itself.
              const seen = draftSeqRef.current === sendSeq && activeThreadIdRef.current === null;
              setSendingDrafts(({ [tracked]: draft, ...rest }) =>
                draft && !seen ? { ...rest, [tracked]: { ...draft, error: e ?? 'failed' } } : rest
              );
            }
            throw e;
          }
          // Taken: onStarted gives it a real row (or it was handled in place).
          if (tracked) setSendingDrafts(({ [tracked]: _gone, ...rest }) => rest);
          hooks?.onResult?.(result);
          return result;
        },
        onStarted: (result, { pending, alreadySettled, userMsgId }) => {
          if (sendKey === DRAFT && result.threadId) {
            // First turn of a new chat. Adopt the real id only if this draft is
            // still the current one — i.e. the user hasn't opened another chat and
            // hasn't pressed New chat again since we sent.
            const realId = result.threadId;
            // Follow the slice onto the real id so a retract keyed by the active
            // thread id (now realId) still finds this send.
            pending.threadId = realId;
            if (!rekeyPendingIfCurrent(core.pendingSends, DRAFT, realId, pending)) {
              // A newer DRAFT replaced this key; keep it intact while retaining the
              // older background turn under its now-known real identity.
              core.pendingSends.set(realId, pending);
            }
            if (alreadySettled) deletePendingIfCurrent(core.pendingSends, realId, pending);
            const stillMine = draftSeqRef.current === sendSeq && activeThreadIdRef.current === null;
            core.store.update((prev) => {
              const next = { ...prev };
              const draftSnapshot: ThreadState = {
                ...EMPTY_STATE,
                messages: pending.draftMessages ?? [],
                running: !alreadySettled,
                activeTurnId: alreadySettled ? null : result.turnId ?? null,
                status: alreadySettled ? 'idle' : 'running'
              };
              const live = prev[realId];
              const draftSource = stillMine ? prev[DRAFT] ?? draftSnapshot : draftSnapshot;
              // Always move the sent snapshot to its real thread. Only focus/DRAFT
              // deletion are conditional on this still being the visible draft.
              const merged = mergeDraftIntoReal(draftSource, live);
              if (stillMine) {
                delete next[DRAFT];
              }
              const messages = merged.messages.map((m) => {
                if (m.id === userMsgId) return { ...m, turnId: m.turnId ?? result.turnId ?? undefined, runtimeTurnId: result.turnId ?? undefined };
                if (result.turnId && m.id === `assistant-${result.turnId}` && !m.meta) {
                  return { ...m, meta: core.turnMeta.get(result.turnId) };
                }
                return m;
              });
              next[realId] = live
                ? { ...merged, messages }
                : {
                    ...merged,
                    messages,
                    running: !alreadySettled,
                    activeTurnId: alreadySettled ? null : result.turnId ?? null,
                    status: alreadySettled ? 'idle' : 'running'
                  };
              return next;
            });
            if (stillMine) {
              // Keep imperative handlers (notably Escape/Stop) on the real key in
              // the brief gap before React commits this state transition.
              activeThreadIdRef.current = realId;
              setActiveThreadId(realId);
              // A chat CREATED while the Inbox is selected pins the Return-to-chat
              // row, same as opening one — judged now, when its real id exists.
              noteChatOpened(realId);
              pendingDraftFolderRef.current = null;
              pendingDraftPrivateRef.current = false;
              setDraftPrivate(false);
            }
            // Show a sidebar row immediately — the backend won't list this thread until its
            // first turn persists, so without this the chat (and its highlight) is
            // invisible mid-turn and the user can't switch back to it.
            setPendingChats((p) => ({
              ...p,
              [realId]: {
                threadId: realId,
                title: previewText(text) || 'New chat',
                folderId: sendFolder ?? null,
                ...(sendPrivate ? { private: true as const } : {}),
                createdAt: Date.now(),
                updatedAt: Date.now()
              }
            }));
            // Persist the folder assignment (if any) so it survives once the backend lists
            // the thread; otherwise just refresh the list.
            if (sendFolder) window.stem.setChatFolder(realId, sendFolder).then(applyServerList);
            else refreshChats();
          } else {
            // Existing thread: record the turn id and stamp it onto the user bubble.
            pending.threadId = sendKey;
            if (alreadySettled) deletePendingIfCurrent(core.pendingSends, sendKey, pending);
            setThread(sendKey, (s) => ({
              activeTurnId: alreadySettled ? null : result.turnId ?? null,
              messages: s.messages.map((m) =>
                m.id === userMsgId ? { ...m, turnId: m.turnId ?? result.turnId ?? undefined, runtimeTurnId: result.turnId ?? undefined } : m
              )
            }));
          }
        }
      });
    },
    [core, refreshChats, applyServerList, modelId, effort, serviceTier, defaultFormat, setThread, noteChatOpened]
  );

  // Voice chat (chat/voice.tsx). Each spoken request is an ordinary send in the
  // open chat; the call speaks the reply that turn settles with. A call stays
  // with the chat it started in — or the chat its first request created — and
  // ends when the user opens another, so a request never lands somewhere else.
  // undefined = no call; null = a draft the first request will turn into a chat.
  const voiceThreadRef = useRef<string | null | undefined>(undefined);
  const askStem = useCallback(
    async (request: string, onText?: (text: string) => void): Promise<string> => {
      // Requests queue (voiceEvents.ts), and the previous reply's settle can
      // reach this chat's state a frame after its waiter saw it — wait for the
      // chat to go idle rather than be refused as busy.
      const key = activeThreadIdRef.current ?? DRAFT;
      for (let waited = 0; core.store.getThread(key)?.running && waited < VOICE_IDLE_WAIT_MS; waited += 100) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const waiter = waitForTurnReply((listener) => window.stem.onBackendEvent(listener), undefined, onText);
      let started = false;
      let answered = false;
      await onSend(request, [], {
        onTurnId: (turnId) => {
          started = true;
          waiter.watch(turnId);
        },
        onResult: (result) => {
          answered = true;
          if (result.threadId && voiceThreadRef.current !== undefined) voiceThreadRef.current = result.threadId;
          if (result.threadId) waiter.watchThread(result.threadId);
          if (result.turnId) waiter.watch(result.turnId);
          if (result.handled) waiter.answer(result.assistantMessage ?? 'Done.');
          else if (result.canceled) waiter.fail(new Error('The request was canceled.'));
        }
      });
      // sendTurn refuses while this chat is still answering, and swallows a
      // failed start into an error bubble; either way no turn will settle.
      if (!started) waiter.fail(new Error('Stem is still answering something else in this chat. Ask again when it is done.'));
      else if (!answered) waiter.fail(new Error('Stem could not start that request.'));
      return waiter.promise;
    },
    [onSend, core]
  );
  const voice = useVoiceCall(askStem);
  useVoiceHighlight(voice.reading);
  const voiceLive = voice.phase !== 'idle';
  const stopVoice = voice.stop;
  useEffect(() => {
    if (!voiceLive) {
      voiceThreadRef.current = undefined;
      return;
    }
    // The call is bound to the chat open when it starts; a draft's first
    // request rebinds it to the chat it creates (onResult, before the switch).
    if (voiceThreadRef.current === undefined) voiceThreadRef.current = activeThreadIdRef.current;
    else if (activeThreadId !== voiceThreadRef.current) stopVoice();
  }, [voiceLive, activeThreadId, stopVoice]);
  const voiceOffered = voiceAllowed && !!status?.providers?.includes('openai-codex');

  // Quick Chat hand-off → main window: adopt the overlay's conversation as the
  // active chat, seeding its slice from the overlay's in-memory messages (so it's
  // complete with user bubbles even mid-stream). Any still-in-flight turn now
  // streams here, since the main process re-routes the thread's events to us.
  useEffect(() => {
    return window.stem.onQuickChatAdopt((payload) => {
      const {
        threadId,
        messages: adopted,
        model,
        effort: aEffort,
        serviceTier: aTier,
        activeTurnId: transferredTurnId,
        running: transferredRunning
      } = payload;
      // A handoff is navigation away from any unresolved local draft. Its eventual
      // start response may still migrate in the background, but cannot steal focus.
      draftSeqRef.current += 1;
      openGateRef.current.invalidate();
      deletedThreadsRef.current.delete(threadId);
      const activeId = transferredTurnId ?? [...adopted].reverse().find((m) => m.turnId)?.turnId ?? null;
      if (activeId) core.turnMeta.set(activeId, { model: model ?? undefined, effort: aEffort ?? undefined, serviceTier: aTier });
      core.store.update((prev) => {
        const existing = prev[threadId];
        return { ...prev, [threadId]: mergeQuickChatHandoff(existing, payload) };
      });
      // The snapshot is what the panel saw, and a panel can miss events (a
      // hidden or closing tab). A settled conversation is checked against the
      // server's transcript; a running one is, when its turn settles here.
      if (!transferredRunning) void refreshThreadHistory(threadId);
      if (transferredRunning && transferredTurnId) {
        const lastUser = [...adopted].reverse().find((m) => m.role === 'user');
        if (lastUser) {
          core.pendingSends.set(threadId, {
            promise: Promise.resolve({ threadId, turnId: transferredTurnId }),
            turnId: transferredTurnId,
            threadId,
            isNewChat: adopted.filter((m) => m.role === 'user').length === 1,
            text: lastUser.content,
            attachments: resendAttachments(lastUser)
          });
        }
      }
      setActiveThreadId(threadId);
      // A hand-off is an ordinary chat becoming the centre pane too — with the
      // Inbox selected, it pins the Return-to-chat row like any other open.
      noteChatOpened(threadId);
      setPendingChats((p) => ({
        ...p,
        [threadId]: {
          threadId,
          title: previewText(adopted.find((m) => m.role === 'user')?.content ?? '') || 'New chat',
          folderId: null,
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
      }));
      refreshChats();
    });
  }, [core, refreshChats, noteChatOpened, refreshThreadHistory]);

  // Quick Chat session started → show the thread in the sidebar immediately
  // (the backend won't list it until its first turn persists), reusing the optimistic
  // pending-chats mechanism.
  useEffect(() => {
    return window.stem.onQuickChatSessionStarted(({ threadId, title }) => {
      setPendingChats((p) => ({
        ...p,
        [threadId]: { threadId, title: previewText(title) || 'New chat', folderId: null, createdAt: Date.now(), updatedAt: Date.now() }
      }));
    });
  }, []);

  // Main can be recreated after a task notification or Quick Chat handoff. Tell
  // it only after all push-event effects above have installed their listeners,
  // then main flushes anything that arrived during startup.
  useEffect(() => {
    window.stem.rendererReady();
  }, []);

  // The chat queue (session/chatQueue.ts): what was sent while a reply ran waits
  // on the server. Only offered by a server that has it — an older one keeps
  // the old rule, no sending until the reply ends.
  const chatQueues = useMemo(() => new ChatQueueStore(), []);
  const queueDrainsRef = useRef(new Map<string, { turnId: string; ids: string[] }>());
  const [queueSupported, setQueueSupported] = useState(false);
  useEffect(() => {
    void chatQueueSupported().then(setQueueSupported);
  }, []);
  useEffect(
    () =>
      window.stem.onChatQueueChanged((change) =>
        applyChatQueueChange(
          core,
          chatQueues,
          queueDrainsRef.current,
          change,
          deletedThreadsRef.current.has(change.threadId) ? null : change.threadId
        )
      ),
    [core, chatQueues]
  );
  // The open chat's queue as the server holds it now: on open, and again after
  // a reconnect (pushes missed while the stream was down are gone).
  useEffect(() => {
    if (!queueSupported || !activeThreadId) return;
    const threadId = activeThreadId;
    const load = () =>
      void window.stem.listChatQueue(threadId).then(
        (items) => chatQueues.set(threadId, items),
        () => undefined
      );
    load();
    return window.stem.onResync(load);
  }, [queueSupported, activeThreadId, chatQueues]);
  const queueItems = useChatQueue(chatQueues, activeThreadId);
  const chatQueue = useMemo<ComposerQueue | undefined>(() => {
    if (!queueSupported || !activeThreadId) return undefined;
    const threadId = activeThreadId;
    return {
      items: queueItems,
      enqueue: async (text, attachments, steer) => {
        const item = await window.stem.enqueueChatMessage({
          input: text,
          threadId,
          model: modelId ?? undefined,
          effort: effort ?? undefined,
          serviceTier,
          attachments: attachments.length ? attachments : undefined
        });
        if (steer && item.canSteer && item.state === 'queued') await window.stem.steerQueuedMessage(item.id);
      },
      update: async (id, text) => {
        await window.stem.updateQueuedMessage(id, text);
      },
      remove: async (id) => {
        await window.stem.removeQueuedMessage(id);
      },
      steer: async (id) => {
        await window.stem.steerQueuedMessage(id);
      },
      sendNow: () => window.stem.sendChatQueue(threadId),
      take: async () =>
        (await window.stem.takeChatQueue(threadId)).map((t) => ({ text: t.text, attachments: t.attachments ?? [] }))
    };
  }, [queueSupported, activeThreadId, queueItems, modelId, effort, serviceTier]);

  const onInterrupt = useCallback(async () => {
    // Stops only the chat you're viewing; background chats keep running.
    const key = activeThreadIdRef.current ?? DRAFT;
    await interruptActiveTurn(core, {
      pendingKey: key,
      resolveTargetKey: (pending) => pending?.threadId ?? activeThreadIdRef.current ?? key
    });
  }, [core]);

  // Sign-in finished (wizard or re-auth): adopt the fresh status and clear any
  // auth-failure gate so the app (re)mounts its normal effects.
  const onAuthenticated = useCallback((next: RuntimeStatus) => {
    setAuthProblem(null);
    setAuthProvider(null);
    setReauthOpen(false);
    setOnboardingCompleted(true);
    setStatus(next);
  }, []);

  // Proactive liveness: probe the active model's OAuth provider on launch and when
  // the window regains focus, so the "session expired" banner/dot appears before a
  // send fails. Reactive detection (handlePossibleAuthFailure) is the other source.
  const probeActiveAuth = useCallback(async () => {
    const provider = modelsRef.current.find((m) => m.id === modelIdRef.current)?.provider;
    if (!provider || !(AUTH_PROVIDER_IDS as string[]).includes(provider)) return;
    try {
      const { alive } = await window.stem.checkAuth(provider);
      if (!alive) {
        setAuthProblem((cur) => cur ?? `Your ${providerName(provider)} session has expired.`);
        setAuthProvider(provider as AuthProviderId);
      } else if (authProviderRef.current === provider) {
        // Recovered (reconnected, or the earlier failure was transient) — clear the cue.
        setAuthProblem(null);
        setAuthProvider(null);
      }
    } catch {
      // Probe unavailable — leave any existing cue as-is.
    }
  }, []);

  useEffect(() => {
    if (!models.length) return; // wait for models before the first probe
    void probeActiveAuth();
    const onFocus = () => void probeActiveAuth();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [models.length, probeActiveAuth]);

  const newConversation = useCallback(async (folderId: string | null = null) => {
    // Reset only the draft slice and switch to it — any chats running in the
    // background are left untouched and keep streaming. Bumping the draft seq
    // marks any in-flight draft turn as no-longer-current so it can't steal focus.
    draftSeqRef.current += 1;
    openGateRef.current.invalidate();
    pendingDraftFolderRef.current = folderId;
    setDraftFolderId(folderId);
    pendingDraftPrivateRef.current = false;
    setDraftPrivate(false);
    core.store.replace(DRAFT, EMPTY_STATE);
    setActiveThreadId(null);
    setMailView(null);
    setFocusComposerSeq((n) => n + 1);
  }, [core]);

  // The draft's Private toggle (welcome screen). Only a draft has one: an
  // existing chat's flag was fixed when its first turn created it.
  const toggleDraftPrivate = useCallback(() => {
    const next = !pendingDraftPrivateRef.current;
    pendingDraftPrivateRef.current = next;
    setDraftPrivate(next);
  }, []);

  // Whether what the main pane shows is private: the draft's toggle, or the
  // open chat's stored flag (optimistic rows included, so the pill holds
  // through the first turn).
  const activeChatPrivate = useMemo(() => {
    if (activeThreadId === null) return draftPrivate;
    return displayList.chats.some((c) => c.threadId === activeThreadId && c.private === true);
  }, [activeThreadId, draftPrivate, displayList]);

  // A brand-new chat is for typing into, so put the caret in the composer — from
  // ⌘N, the titlebar button, or the chat list. Deferred to an effect because
  // coming from an open thread remounts ChatView (it's keyed by thread), and the
  // handle only points at the new composer once that commit lands.
  useEffect(() => {
    if (focusComposerSeq === 0) return; // never on first mount
    chatViewRef.current?.focus();
  }, [focusComposerSeq]);

  // ⌘N / ⌘\ — mirror the titlebar buttons. (Composer shortcuts live in ChatView.)
  useShortcut('new-conversation', () => newConversation());
  useShortcut('toggle-inspector', () => setShowInspector((v) => !v));
  useShortcut('open-settings', () => {
    setShowInspector(true);
    setManageTab('settings');
    requestManageIntent({ kind: 'settings-search' });
  });

  // Back to a new chat whose first message the server has not taken (see
  // sendingDrafts). Opening another chat leaves the DRAFT slice in place, but
  // New chat replaces it — then the sent snapshot is put back. Reclaiming the
  // draft generation is what lets a start that is still running adopt its real
  // thread id and keep focus, exactly as if the user had never left.
  const openSendingDraft = useCallback(
    (turnId: string) => {
      const draft = sendingDraftsRef.current[turnId];
      if (!draft) return;
      const pending = core.pendingSends.get(DRAFT);
      // A newer new-chat send owns the DRAFT key right now; taking it back would
      // put this chat over that one. The row stays; it resolves on its own.
      if (pending && pending.turnId !== turnId) return;
      // Still running but no longer pending: the start has just returned, and
      // the real row is about to replace this one.
      if (!draft.error && !pending) return;
      draftSeqRef.current = draft.seq;
      openGateRef.current.invalidate();
      const userMsg = draft.messages[draft.messages.length - 1];
      const slice = core.store.getThread(DRAFT);
      if (userMsg && !slice?.messages.some((m) => m.id === userMsg.id)) {
        core.store.replace(
          DRAFT,
          draft.error
            ? appendSystemMessage(
                {
                  ...EMPTY_STATE,
                  messages: draft.messages.map((m) => (m.id === userMsg.id ? { ...m, sendFailed: true } : m))
                },
                draft.error
              )
            : { ...EMPTY_STATE, messages: draft.messages, running: true, status: 'running' }
        );
      }
      pendingDraftFolderRef.current = draft.folderId;
      setDraftFolderId(draft.folderId);
      pendingDraftPrivateRef.current = draft.private;
      setDraftPrivate(draft.private);
      setMailView(null);
      activeThreadIdRef.current = null;
      setActiveThreadId(null);
      // A failed one now lives in the draft itself, with Retry on its bubble.
      if (draft.error) setSendingDrafts(({ [turnId]: _gone, ...rest }) => rest);
    },
    [core]
  );
  // Only the ones the user is not looking at: the open draft shows itself.
  const viewingDraftSeq = activeThreadId === null && mailView === null ? draftSeqRef.current : null;
  const sendingDraftRows = useMemo<SendingDraftRow[]>(
    () =>
      Object.values(sendingDrafts)
        .filter((d) => d.error !== undefined || d.seq !== viewingDraftSeq)
        .map((d) => ({ id: d.turnId, title: d.title, failed: d.error !== undefined })),
    [sendingDrafts, viewingDraftSeq]
  );

  const openChat = useCallback(
    // `userNavigation` separates the user opening a chat (clicks, alerts, forks —
    // which may pin the Inbox's Return-to-chat row) from the system re-opening
    // the active thread to refresh its content (resync, offline recovery), which
    // must never retarget the row.
    async (threadId: string, userNavigation = true) => {
      // Record navigation intent immediately, before the history IPC settles. A
      // pending first-turn response must not consider the old DRAFT still visible.
      draftSeqRef.current += 1;
      const request = openGateRef.current.begin();
      if (deletedThreadsRef.current.has(threadId)) return;
      // A chat and a mail conversation share the centre pane; opening one
      // dismisses the other.
      setMailView(null);
      // Opening is what marks a thread read — the persisted half of clearing the
      // unread dot below. Optimistic: the dot clears now, the write settles it.
      {
        const stamps = updatedAtMap();
        const now = Date.now();
        mutateInbox(
          (inbox) => withRead(inbox, [threadId], true, stamps, now),
          () => window.stem.setInboxRead([threadId], true)
        );
      }
      const existing = core.store.getThread(threadId);
      // Show a loaded transcript immediately, even on a slow/offline connection.
      // Hydrated means complete at the last read, not current across devices:
      // refresh settled slices in the background without another navigation.
      // Live slices refresh on settlement; partial slices need the full read below.
      if (existing?.hydrated) {
        if (!openGateRef.current.isCurrent(request)) return;
        setActiveThreadId(threadId);
        if (userNavigation) noteChatOpened(threadId);
        setThread(threadId, (s) => ({ status: s.status === 'done' ? 'idle' : s.status }));
        void refreshThreadHistory(threadId);
        return;
      }
      // Not loaded in this window yet. A remote install keeps this Mac's own copy
      // of recent transcripts on disk: paint that now, and let the server's
      // answer replace it when it lands. On a slow link — or one busy streaming
      // two running chats — that round trip used to leave the previous chat on
      // screen for seconds. The copy stays un-hydrated (it is not a complete,
      // current read), so a failed fetch leaves the next open asking again.
      let atRequest = existing;
      let shown = false;
      const cached = await window.stem.cachedChat?.(threadId).catch(() => null);
      if (cached && openGateRef.current.isCurrent(request) && !deletedThreadsRef.current.has(threadId)) {
        core.store.update((prev) => ({
          ...prev,
          [threadId]: { ...mergeRefreshedThread(cached, prev[threadId], existing), hydrated: false }
        }));
        atRequest = core.store.getThread(threadId);
        shown = true;
        setActiveThreadId(threadId);
        if (userNavigation) noteChatOpened(threadId);
      }
      let history: ChatHistory;
      try {
        history = await window.stem.openChat(threadId);
      } catch (e) {
        // The open itself failed — most often a Quick Chat hand-off that never
        // got its snapshot. A cached copy is already on screen and nothing else
        // would ever replace it, so read the transcript plainly (no hand-off, no
        // pre-warm) rather than leave the stale copy standing.
        if (!shown) throw e;
        history = await window.stem.readChatHistory(threadId);
        if (history.offline) throw e;
      }
      if (deletedThreadsRef.current.has(threadId)) return;
      // The server's answer is the transcript, whoever moved the view since: a
      // chat painted from the cache, or adopted from a Quick Chat hand-off while
      // this read was on the wire, takes it — otherwise the stale copy would be
      // what the user comes back to. Only navigation is the gate's to cancel.
      const current = openGateRef.current.isCurrent(request);
      if (!current && !shown && !core.store.getThread(history.threadId)) return;
      core.store.update((prev) => ({
        ...prev,
        // An entire turn can start and settle while the disk read is pending, so
        // `running` alone cannot identify a raced live slice. Compare against the
        // state captured when the request began and merge any newer events.
        [history.threadId]: mergeRefreshedThread(history, prev[history.threadId], atRequest)
      }));
      if (!current || shown) return;
      setActiveThreadId(history.threadId);
      if (userNavigation) noteChatOpened(history.threadId);
    },
    [core, setThread, mutateInbox, updatedAtMap, noteChatOpened, refreshThreadHistory]
  );

  // A clicked notification for another person's mail opens it.
  useEffect(() => window.stem.onOpenMailConversation?.((id) => openMail(id)), [openMail]);

  // `stem://chat|mail/<id>` links in replies (read_past_chat hands them out).
  // A chat link that names a thread behind a mail conversation opens that
  // conversation: its hidden thread is not a chat the user can see.
  useEffect(
    () =>
      setStemLinkNavigator((link) => {
        const { conversations, items } = mailRef.current;
        if (link.kind === 'mail') {
          if (conversations.some((c) => c.id === link.id)) openMail(link.id);
          return;
        }
        const owner =
          conversations.find((c) => Object.values(c.sessions).includes(link.id))?.id ??
          items.find((i) => i.runThreadId === link.id)?.conversationId;
        if (owner) openMail(owner);
        else void openChat(link.id);
      }),
    [openChat, openMail]
  );

  // Reading is what marks a thread read, and "reading" means the thread is on
  // screen in a focused window — the same rule mail clients and Slack use.
  // `openChat` stamps the navigate-to-it order; this effect covers the other one:
  // unread lands in the thread you already have open (a reply from another
  // device, a scheduled run, a turn that settled while the window was blurred),
  // so re-check whenever the window gains focus or the list changes. A thread the
  // user explicitly marked unread stays that way — forcedUnread is a decision,
  // not something happening to be on screen may overrule. The (id, mtime) memo
  // keeps a stamp that didn't stick (offline, clock skew) from retrying forever.
  const readStampRef = useRef<{ id: string; updatedAt: number } | null>(null);
  useEffect(() => {
    const markVisibleRead = () => {
      const id = activeThreadIdRef.current;
      if (!id || !document.hasFocus()) return;
      if (displayList.inbox.entries[id]?.forcedUnread) return;
      const chat = displayList.chats.find((c) => c.threadId === id);
      if (!chat || !isUnread(chat, displayList.inbox)) return;
      const last = readStampRef.current;
      if (last && last.id === id && last.updatedAt === chat.updatedAt) return;
      readStampRef.current = { id, updatedAt: chat.updatedAt };
      const stamps = updatedAtMap();
      const now = Date.now();
      mutateInbox(
        (inbox) => withRead(inbox, [id], true, stamps, now),
        () => window.stem.setInboxRead([id], true)
      );
    };
    markVisibleRead();
    window.addEventListener('focus', markVisibleRead);
    return () => window.removeEventListener('focus', markVisibleRead);
  }, [displayList, activeThreadId, mutateInbox, updatedAtMap]);

  // The application menu's own commands — the ones that are not a shortcut (those
  // run through ShortcutsProvider): jump to a panel tab, open a ⌘1–9 row by id.
  const openChatRef = useRef(openChat);
  openChatRef.current = openChat;
  useEffect(
    () =>
      window.stem.onMenuCommand((command) => {
        if (command.kind === 'manage-tab') {
          setShowInspector(true);
          setManageTab(command.tab);
          if (command.intent) requestManageIntent(command.intent);
        } else if (command.kind === 'open-chat') {
          void openChatRef.current(command.threadId);
        }
      }),
    [setManageTab]
  );

  // ---- Coming back after the event stream was away ----
  //
  // Reconcile the running flags before refreshing the visible transcript. A
  // snapshot also arrives after reconnects whose event gap could be replayed
  // (and therefore do not emit resync).
  useEffect(() => window.stem?.onLiveTurns((turns) => {
    applyLiveTurns(core, turns);
    const open = activeThreadIdRef.current;
    if (open) void refreshThreadHistory(open);
  }), [core, refreshThreadHistory]);

  useEffect(
    () =>
      window.stem?.onResync(() => {
        // The gap was too old to replay, so nothing on screen can be assumed
        // current: the list may have gained threads, and the open one may have
        // gained a whole turn. Only the open thread is refetched — the rest are
        // read from disk when they are next opened anyway.
        void refreshChats();
        const open = activeThreadIdRef.current;
        if (!open) return;
        void refreshThreadHistory(open);
      }),
    [refreshChats, refreshThreadHistory]
  );

  // The same job, for coming back from being offline rather than from a gap in
  // the stream. Everything on screen while the server was unreachable came out
  // of this Mac's cache, and a cache is by definition behind — so the moment the
  // server answers again, ask it. Runs on the transition only (the ref), so a
  // window that was never offline never refetches for nothing.
  const wasOffline = useRef(false);
  useEffect(() => {
    if (offline) {
      wasOffline.current = true;
      return;
    }
    if (!wasOffline.current) return;
    wasOffline.current = false;
    void refreshChats();
    const open = activeThreadIdRef.current;
    if (!open) return;
    void refreshThreadHistory(open);
  }, [offline, refreshChats, refreshThreadHistory]);

  useEffect(() => {
    const refreshVisible = () => {
      const open = activeThreadIdRef.current;
      if (open) void refreshThreadHistory(open);
    };
    window.addEventListener('focus', refreshVisible);
    return () => window.removeEventListener('focus', refreshVisible);
  }, [refreshThreadHistory]);

  // Folder mutations return the fresh list; apply it (through the guard that
  // re-applies any optimistic inbox patches still in flight).
  // The create answer is the whole list, not the new folder, so the id is
  // picked out by what is new: the one folder of that name under that parent the
  // list didn't have before. Another client making the same folder in the same
  // instant leaves two candidates, and null skips the follow-up question.
  const knownFolderIds = useRef<Set<string>>(new Set());
  knownFolderIds.current = new Set(chatList.folders.map((f) => f.id));
  const onCreateFolder = useCallback(
    async (settings: FolderSettings, parentId: string | null): Promise<string | null> => {
      const before = knownFolderIds.current;
      const list = await window.stem.createFolder(settings.name, parentId, {
        description: settings.description,
        autoFile: settings.autoFile
      });
      applyServerList(list);
      const added = list.folders.filter(
        (f) => !before.has(f.id) && f.parentId === parentId && f.name === settings.name.trim()
      );
      return added.length === 1 ? added[0].id : null;
    },
    [applyServerList]
  );
  const onUpdateFolder = useCallback(
    async (folderId: string, settings: FolderSettings) => {
      applyServerList(await window.stem.updateFolder(folderId, settings));
    },
    [applyServerList]
  );
  const onIncludeOldChats = useCallback(
    (folderId: string) => {
      window.stem.includeOldChats(folderId).then(applyServerList);
    },
    [applyServerList]
  );
  const onRenameFolder = useCallback(
    (folderId: string, name: string) => {
      window.stem.renameFolder(folderId, name).then(applyServerList);
    },
    [applyServerList]
  );
  const onDeleteFolder = useCallback(
    (folderId: string) => {
      window.stem.deleteFolder(folderId).then(applyServerList);
    },
    [applyServerList]
  );
  const onMoveFolder = useCallback(
    (folderId: string, parentId: string | null) => {
      window.stem.moveFolder(folderId, parentId).then(applyServerList);
    },
    [applyServerList]
  );
  const onMoveChat = useCallback(
    (threadId: string, folderId: string | null) => {
      window.stem.setChatFolder(threadId, folderId).then(applyServerList);
    },
    [applyServerList]
  );

  // Chat read/unread (the tree's bolding). The mutator returns the fresh list,
  // but the row moves NOW — the optimistic patch — and the answer reconciles.
  const onSetRead = useCallback(
    (threadIds: string[], read: boolean) => {
      const stamps = updatedAtMap();
      const now = Date.now();
      mutateInbox(
        (inbox) => withRead(inbox, threadIds, read, stamps, now),
        () => window.stem.setInboxRead(threadIds, read)
      );
    },
    [mutateInbox, updatedAtMap]
  );
  // Chat archive: out of the tree into its folded Archived section, kept whole.
  // A timestamp like mail's, so a new turn in the chat brings it back by itself.
  const onSetArchived = useCallback(
    (threadIds: string[], archived: boolean) => {
      const now = Date.now();
      mutateInbox(
        (inbox) => withArchived(inbox, threadIds, archived, now),
        () => window.stem.setInboxArchived(threadIds, archived)
      );
      // Archiving the open chat opens the next one in the list (the one above
      // when it was the last), so a run of chats can be answered or archived one
      // after another. Nothing left: the draft, any typed text kept.
      const active = activeThreadIdRef.current;
      if (archived && active && threadIds.includes(active)) {
        const next = chatAfterArchive(chatOrderRef.current, active, threadIds);
        if (next) void openChat(next);
        else {
          openGateRef.current.invalidate();
          setActiveThreadId(null);
        }
      }
    },
    [mutateInbox, openChat]
  );

  // ---- mail actions the rail and centre pane share ----
  const composeMail = useCallback(() => setMailView({ kind: 'compose' }), []);
  // ⌘⇧N — mirror of ⌘N for mail, and the titlebar's MailPlus button.
  useShortcut('new-mail', () => composeMail());
  const onMailMarkAllRead = useCallback(() => {
    const now = Date.now();
    const ids = mail.conversations
      .filter(
        (c) =>
          hasMailWaiting(c) &&
          placement({ threadId: c.id, updatedAt: c.userUpdatedAt }, mail.inbox, now) === 'inbox'
      )
      .map((c) => c.id);
    if (ids.length) mailApi.setRead(ids, true);
  }, [mail, mailApi]);
  const onMailDelete = useCallback(
    (conversationId: string) => {
      mailApi.remove(conversationId);
      setMailView((v) => (v?.kind === 'conversation' && v.id === conversationId ? null : v));
    },
    [mailApi]
  );
  /** Send from the compose form and close it, like email: the mail goes to
   *  Sent and the answer comes back to the Inbox. A failed send throws, so the
   *  form stays open with its text and the error. */
  const onComposeSend = useCallback(
    async (input: Parameters<typeof mailApi.compose>[0] | ExternalComposeInput) => {
      if ('external' in input) await mailApi.composeExternal(input);
      else await mailApi.compose(input);
      setMailView((v) => (v?.kind === 'compose' ? null : v));
    },
    [mailApi]
  );
  /** A reply, sent, closes its conversation the same way; a failed one keeps
   *  it open so the failed send (with Retry) stays in view. */
  const onMailReply = useCallback(
    async (conversationId: string, body: string, attachments?: TurnAttachment[]) => {
      if (!(await mailApi.reply(conversationId, body, attachments))) return;
      setMailView((v) => (v?.kind === 'conversation' && v.id === conversationId ? null : v));
    },
    [mailApi]
  );
  const onShareMessage = useCallback((turnId: string) => {
    const threadId = activeThreadIdRef.current;
    if (threadId) setShareTarget({ source: { kind: 'chat', threadId }, anchorId: turnId });
  }, []);
  const onWriteSubject = useCallback(
    (threadId: string) => {
      // Round-trips through a model, so this resolves in a second or two rather
      // than immediately; the row simply renames itself when it lands.
      window.stem.writeChatSubject(threadId).then(applyServerList);
    },
    [applyServerList]
  );
  const onRenameChat = useCallback(
    async (threadId: string, name: string) => {
      await window.stem.renameChat(threadId, name);
      refreshChats();
    },
    [refreshChats]
  );
  const onDeleteChat = useCallback((threadId: string) => {
    openGateRef.current.invalidate();
    // Guard against late events from this thread's in-flight turn resurrecting it.
    deletedThreadsRef.current.add(threadId);
    // Prune all UI state synchronously and optimistically — the backend delete is
    // gated behind any in-flight turn / background switch_session, so awaiting it
    // would leave the row on screen for seconds. The IPC never meaningfully
    // rejects (unlink/new_session/removeChat all swallow errors) and the ref above
    // guards against resurrection, so fire-and-forget is safe.
    core.store.remove(threadId);
    setPendingChats((prev) => {
      if (!prev[threadId]) return prev;
      const next = { ...prev };
      delete next[threadId];
      return next;
    });
    if (threadId === activeThreadIdRef.current) setActiveThreadId(null);
    // A deleted chat can't be returned to — clear the Inbox's pinned row if it
    // pointed here (any other delete leaves the target alone).
    setReturnChatIdState((prev) => {
      const next = returnChatIdOnDelete(prev, threadId);
      if (next !== prev) persistReturnChatId(next);
      return next;
    });
    // Prune the one row locally instead of re-scanning every session file on
    // disk (folders are untouched by a chat delete).
    setChatList((prev) => ({
      ...prev,
      chats: prev.chats.filter((c) => c.threadId !== threadId)
    }));
    window.stem.deleteChat(threadId).catch(() => {});
  }, [core]);

  // ⌃X — confirm-then-delete the active thread. Reuses onDeleteChat; reading
  // pendingDelete via the updater keeps the ⌃X-again confirm path free of stale
  // closures. Registered after onDeleteChat so the useCallback dep is initialized.
  const confirmDeleteThread = useCallback(() => {
    setPendingDelete((p) => {
      if (p) onDeleteChat(p.threadId);
      return null;
    });
  }, [onDeleteChat]);
  useShortcut('delete-thread', () => {
    if (pendingDelete) {
      // Popup already open — a second ⌃X confirms.
      confirmDeleteThread();
      return;
    }
    const id = activeThreadIdRef.current;
    if (!id) return; // Nothing open (draft/empty) — no-op.
    const title = displayList.chats.find((c) => c.threadId === id)?.title ?? '';
    setPendingDelete({ threadId: id, title });
  });

  // ---- triage shortcuts ----
  // ⌘⇧A and ⌘⇧D act on whichever the centre pane holds: the open mail
  // conversation, else the open chat. ⌘⇧S snoozes mail only — chats have no snooze. Registered here, not in the
  // list, so they survive a hidden inspector or a parked-on-Settings panel.
  const mailViewRef = useRef(mailView);
  mailViewRef.current = mailView;

  const openMailId = (): string | null =>
    mailViewRef.current?.kind === 'conversation' ? mailViewRef.current.id : null;

  useShortcut('archive-thread', () => {
    const mailId = openMailId();
    if (mailId) {
      mailApi.archive([mailId], true);
      setMailView(null);
      return;
    }
    // Archiving moves on to the next chat (onSetArchived). Pressed on an
    // archived chat opened from the Archived section, it brings it back.
    const id = activeThreadIdRef.current;
    if (!id) return;
    const chat = displayList.chats.find((c) => c.threadId === id);
    if (!chat) return;
    onSetArchived([id], placement(chat, displayList.inbox, Date.now()) === 'inbox');
  });

  useShortcut('snooze-thread', () => {
    const id = openMailId();
    if (!id) return;
    const row = document.querySelector(`[data-conversation-id="${CSS.escape(id)}"]`);
    const rect = row?.getBoundingClientRect();
    setSnoozePicker({
      ids: [id],
      x: rect ? rect.left + 24 : Math.round(window.innerWidth / 2) - 90,
      y: rect ? rect.bottom : Math.round(window.innerHeight / 4)
    });
  });

  useShortcut('toggle-read', () => {
    const mailId = openMailId();
    if (mailId) {
      const c = mail.conversations.find((x) => x.id === mailId);
      if (!c) return;
      const unread = isUnread({ threadId: c.id, updatedAt: c.userUpdatedAt }, mail.inbox);
      mailApi.setRead([mailId], unread);
      return;
    }
    // Opening a chat marks it read, so on the one you are reading this is
    // "mark unread and move on".
    const id = activeThreadIdRef.current;
    if (!id) return;
    const chat = displayList.chats.find((c) => c.threadId === id);
    if (!chat) return;
    onSetRead([id], isUnread(chat, displayList.inbox, threadStatuses[id] === 'running'));
  });

  // Roll back to (and including) a turn on the backend, drop that turn + everything
  // after it from the visible slice, then re-send `text` as a fresh turn. Shared by
  // retry (same text) and edit (new text). No-op while the thread is streaming.
  const rerunFromTurn = useCallback(
    async (turnId: string, text: string) => {
      const threadId = activeThreadIdRef.current;
      if (!threadId) return;
      await rerunFromTurnShared(core, { key: threadId, threadId, turnId, text, send: onSend });
    },
    [core, onSend]
  );

  const onRetry = useCallback(
    (turnId: string) => {
      const slice = core.store.getThread(activeThreadIdRef.current ?? '');
      const userMsg = slice?.messages.find((m) => m.turnId === turnId && m.role === 'user');
      if (userMsg) rerunFromTurn(turnId, userMsg.content);
    },
    [core, rerunFromTurn]
  );

  const onEditMessage = useCallback(
    (turnId: string, newText: string) => {
      if (newText.trim()) rerunFromTurn(turnId, newText.trim());
    },
    [rerunFromTurn]
  );

  // Branch the conversation into a new chat ending at `turnId`, inheriting the
  // source chat's folder, then open it. The original is left untouched.
  const onForkMessage = useCallback(
    async (turnId: string) => {
      const threadId = activeThreadIdRef.current;
      if (!threadId) return;
      try {
        const { threadId: newId } = await window.stem.forkThread(threadId, turnId);
        const sourceFolder = chatList.chats.find((c) => c.threadId === threadId)?.folderId ?? null;
        if (sourceFolder) await window.stem.setChatFolder(newId, sourceFolder);
        await refreshChats();
        await openChat(newId);
      } catch (e) {
        setThread(threadId, (s) => appendSystemMessage(s, e));
      }
    },
    [chatList, refreshChats, openChat, setThread]
  );

  // Delete this turn and everything after it. Reuses the rollbackToTurn truncation
  // (same JSONL trim as retry) but does NOT re-send. Deleting the first turn would
  // hit rollback's "no earlier history" guard, so that case removes the whole chat.
  const onDeleteFromTurn = useCallback(
    async (turnId: string) => {
      const threadId = activeThreadIdRef.current;
      if (!threadId) return;
      await deleteFromTurn(core, {
        key: threadId,
        threadId,
        turnId,
        onDeleteFirstTurn: () => onDeleteChat(threadId)
      });
    },
    [core, onDeleteChat]
  );

  // A send that startTurn rejected (e.g. "agent is already processing") never made
  // a turn — its bubble and error are local-only, so acting on them is a splice in
  // the visible slice plus (for retry/edit) a fresh send.
  const onRetryFailedSend = useCallback(
    (messageId: string) => {
      const restore = removeFailedSend(core, activeThreadIdRef.current ?? DRAFT, messageId);
      if (restore) void onSend(restore.text, restore.attachments);
    },
    [core, onSend]
  );
  const onEditFailedSend = useCallback(
    (messageId: string, newText: string) => {
      const restore = removeFailedSend(core, activeThreadIdRef.current ?? DRAFT, messageId);
      if (restore) void onSend(newText, restore.attachments);
    },
    [core, onSend]
  );
  const onDeleteFailedSend = useCallback(
    (messageId: string) => {
      removeFailedSend(core, activeThreadIdRef.current ?? DRAFT, messageId);
    },
    [core]
  );

  // Escape-to-retract: stop the running turn and pull the just-sent message back
  // into the composer, dropping it from the chat AND pi's session — as if it was
  // never sent. Captures the original text/attachments and hands them to ChatView
  // via `pendingRestore` (which survives the remount when a new chat is deleted).
  // The turn id may not be stamped yet if Escape lands right after Enter, so we
  // fall back to awaiting the in-flight send to learn it (and the real thread id).
  const onRetractActiveTurn = useCallback(async () => {
    const key = activeThreadIdRef.current ?? DRAFT;
    const pending = core.pendingSends.get(key);
    let turnId = core.store.getThread(key)?.activeTurnId ?? pending?.turnId ?? null;
    if (!turnId && pending) {
      // Escape beat startTurn's resolution — wait for it to learn the turn id.
      // (Sends mint their id client-side now, so this only covers a pending
      // entry without one — e.g. an adopted Quick Chat turn.)
      await pending.promise.catch(() => undefined);
      turnId = pending.turnId;
    }
    // Restore payload comes from the original send (lossless), falling back to the
    // last user bubble's text when there's no pending entry (attachments are lost).
    const restore = pending
      ? { text: pending.text, attachments: pending.attachments }
      : (() => {
          const slice = core.store.getThread(key);
          const last = slice ? [...slice.messages].reverse().find((m) => m.role === 'user') : undefined;
          return last ? { text: last.content, attachments: resendAttachments(last) } : null;
        })();
    const queueRestore = () => {
      if (restore) setPendingRestore({ ...restore, nonce: ++restoreNonceRef.current });
    };

    // Stop the turn (idempotent if a prior Escape already did in two-stage mode).
    // Valid even while startTurn is still in flight — the client-minted id lets
    // the backend cancel the queued start or abort the live turn.
    if (turnId) {
      noteInterruptedTurn(core, turnId);
      try {
        await window.stem.interruptTurn(turnId);
      } catch (e) {
        // The stop never landed; the turn is still live, so let its events run.
        core.interruptedTurns.delete(turnId);
        throw e;
      }
    }

    // How did the (possibly canceled) start actually end? A canceled or failed
    // start never made a backend turn — rolling one back would only error.
    let backendTurnExists = true;
    if (pending) {
      const outcome = await pending.promise.catch(() => null);
      backendTurnExists = !!outcome && !outcome.handled;
    }

    // A new chat's only turn has no earlier history to roll back to — delete the
    // whole chat (which also aborts it backend-side) and return to a fresh draft.
    if (pending?.isNewChat) {
      const realId = pending.threadId ?? activeThreadIdRef.current;
      core.pendingSends.delete(key);
      if (realId) {
        core.pendingSends.delete(realId);
        onDeleteChat(realId);
      } else {
        core.store.replace(DRAFT, EMPTY_STATE);
      }
      queueRestore();
      return;
    }

    const threadId = pending?.threadId ?? activeThreadIdRef.current;
    if (!threadId || !turnId || !backendTurnExists) {
      // No backend turn to roll back; just stop locally and restore the text.
      setThread(key, () => ({ running: false, streamingId: null, activity: null, activeTurnId: null, status: 'idle' }));
      core.pendingSends.delete(key);
      queueRestore();
      return;
    }
    try {
      await window.stem.rollbackToTurn(threadId, turnId);
    } catch (e) {
      // Surface the failure rather than silently dropping the message.
      setThread(threadId, (s) => appendSystemMessage(s, e));
      return;
    }
    // Drop the user message + its partial reply from the visible slice.
    core.store.update((prev) => {
      const slice = prev[threadId];
      if (!slice) return prev;
      const idx = slice.messages.findIndex((m) => m.turnId === turnId && m.role === 'user');
      if (idx === -1) {
        return { ...prev, [threadId]: { ...slice, running: false, streamingId: null, activity: null, activeTurnId: null, status: 'idle' } };
      }
      return {
        ...prev,
        [threadId]: { ...slice, messages: slice.messages.slice(0, idx), running: false, streamingId: null, activity: null, activeTurnId: null, status: 'idle' }
      };
    });
    core.pendingSends.delete(threadId);
    queueRestore();
  }, [core, onDeleteChat, setThread]);

  // Stable callbacks for ManagePanel — inline closures here would defeat its memo.
  const onTogglePreview = useCallback(() => setPreviewActive((v) => !v), []);

  // Unified draggable toolbar wraps every view (window has no native title bar).
  // `toolbar` lets each view supply its own controls; gate/loading show just the title.
  const titleOnly = (
    <div className="toolbar-title">
      <strong>Stem</strong>
    </div>
  );
  const shell = (inner: ReactNode, toolbar: ReactNode = titleOnly) => (
    <div className="root-shell">
      <div className="toolbar">{toolbar}</div>
      {inner}
    </div>
  );

  if (bridgeError) {
    return shell(
      <div className="app gate">
        <div className="gate-card">
          <h1>Stem</h1>
          <p className="error">{bridgeError}</p>
        </div>
      </div>
    );
  }

  if (!status) {
    return shell(<div className="app loading">Starting Stem…</div>);
  }

  if (!status.ok) {
    if (status.authenticated === false) {
      // Wait for settings before picking the wizard variant — the gate mounts its
      // reducer once, so flipping variant after the fact wouldn't re-init it.
      if (onboardingCompleted === null) {
        return shell(<div className="app loading">Starting Stem…</div>);
      }
      // Not signed in: first-run welcome wizard, or the compact re-sign-in
      // variant when onboarding already happened (e.g. auth.json was deleted).
      return shell(
        <OnboardingGate
          variant={onboardingCompleted ? 'reauth' : 'firstRun'}
          onAuthenticated={onAuthenticated}
        />
      );
    }
    return shell(
      <div className="app gate">
        <div className="gate-card">
          <h1>Stem</h1>
          <p className="error">{status.error}</p>
          <button className="push" onClick={refreshStatus}>Retry</button>
        </div>
      </div>
    );
  }

  if (reauthOpen) {
    // The user clicked Reconnect (banner or Settings). Signed-in status but the
    // token is dead; deep-link the gate to that provider, with a way back.
    return shell(
      <OnboardingGate
        variant="reauth"
        reauthMessage={authProblem}
        initialProvider={authProvider ?? undefined}
        onAuthenticated={onAuthenticated}
        onDismissReauth={() => setReauthOpen(false)}
      />
    );
  }

  return shell(
    <>
      {offline && (
        // Said plainly, and said before anything else: what you are looking at
        // is this Mac's copy, and it is not going to change until Stem can reach
        // its server again. No Retry button — the client is already reconnecting
        // on its own, and a button that only restarts a loop that is running is
        // a button that teaches people to press it twice.
        <div className="offline-banner" role="status">
          <span className="offline-banner-msg">
            Stem can’t reach its server. Read-only until it’s back.
          </span>
        </div>
      )}
      {authProblem && (
        <div className="auth-banner" role="alert">
          <span className="auth-banner-msg">
            {authProvider ? `Your ${providerName(authProvider)} session has expired.` : authProblem} Reconnect to
            keep chatting.
          </span>
          <button className="auth-banner-btn" onClick={() => setReauthOpen(true)}>
            Reconnect
          </button>
        </div>
      )}
      {update &&
        onboardingCompleted &&
        !releaseNotes &&
        update.available !== updatePromptedFor &&
        updateOffer(update) !== null && (
          <UpdateModal
            update={update}
            onInstall={() => {
              setUpdatePromptedFor(update.available);
              void window.stem.installUpdate();
            }}
            onLater={() => setUpdatePromptedFor(update.available)}
          />
        )}
      {update &&
        !updateDismissed &&
        updateOffer(update) !== null && (
          // Good news, said once: the update is either sitting downloaded (the
          // AppImage, a mac build in Applications) or sitting on a web page
          // (everywhere else, and an auto install whose download failed).
          // "Later" is a real answer — a ready build installs itself on the
          // next quit anyway, and the row in Settings → App keeps the offer
          // open.
          <div className="update-banner" role="status">
            <span className="update-banner-msg">
              {updateOffer(update) === 'restart'
                ? `Stem ${update.available} is ready; it installs when you restart.`
                : update.state === 'error'
                  ? `Stem ${update.available} is out, but the download failed. Get it from the release page.`
                  : `Stem ${update.available} is out. Update when it suits you.`}
            </span>
            <button className="update-banner-btn" onClick={() => void window.stem.installUpdate()}>
              {updateOffer(update) === 'restart' ? 'Restart now' : 'Get the update'}
            </button>
            <button className="update-banner-later" onClick={() => setUpdateDismissed(true)}>
              Later
            </button>
          </div>
        )}
      <div className={`app${showInspector ? '' : ' no-inspector'}`}>
        <main className="conversation">
          <ApprovalNotice
            approvals={otherApprovals}
            titleFor={approvalChatTitle}
            onOpen={(threadId) => void openChat(threadId)}
          />
          {mailView?.kind === 'compose' && (
            <MailComposeView
              key={mailView.forward ? `forward:${mailView.forward.key}` : 'new'}
              ref={mailPaneRef}
              forward={mailView.forward}
              personas={mailApi.personas}
              onCompose={onComposeSend}
              onCancel={() => setMailView(null)}
            />
          )}
          {mailView?.kind === 'conversation' &&
            (() => {
              const conversation = mail.conversations.find((c) => c.id === mailView.id);
              // Deleted (or not yet loaded) under us — the chat pane below shows.
              if (!conversation) return null;
              return (
                <MailConversationView
                  key={conversation.id}
                  ref={mailPaneRef}
                  conversation={conversation}
                  items={mail.items}
                  currentSys={mail.sys}
                  personas={mailApi.personas}
                  onReply={(body, attachments) => void onMailReply(conversation.id, body, attachments)}
                  pending={mailApi.pending.filter((p) => p.conversationId === conversation.id)}
                  onRetrySend={mailApi.retrySend}
                  onDropSend={mailApi.dropSend}
                  onSetParticipants={(to) =>
                    mailApi.setParticipants(conversation.id, conversation.participants, to)
                  }
                  onStop={() => void mailApi.stop(conversation.id)}
                  onShare={(itemId) =>
                    setShareTarget({ source: { kind: 'mail', conversationId: conversation.id }, anchorId: itemId })
                  }
                  onForward={(forward) => setMailView({ kind: 'compose', forward })}
                />
              );
            })()}
          {/* Kept mounted (hidden) under an open mail view, so the composer's
              draft and the streaming slice survive a trip through the Inbox. */}
          <div className="chatview-host" hidden={mailPaneShowing}>
          <ChatView
            key={activeKey}
          ref={chatViewRef}
          voice={voiceOffered ? voice : undefined}
          messages={cur.messages}
          running={cur.running}
          streamingId={cur.streamingId}
          activeTurnId={cur.activeTurnId}
          activity={cur.activity}
          activities={cur.activities}
          onSend={onSend}
          onInterrupt={onInterrupt}
          escapeAction={escapeAction}
          onRetractActiveTurn={onRetractActiveTurn}
          pendingRestore={pendingRestore}
          onRestoreConsumed={() => setPendingRestore(null)}
          onRetry={onRetry}
          onEdit={onEditMessage}
          onFork={onForkMessage}
          onShare={onShareMessage}
          onDelete={onDeleteFromTurn}
          onRetryFailedSend={onRetryFailedSend}
          onEditFailedSend={onEditFailedSend}
          onDeleteFailedSend={onDeleteFailedSend}
          models={models}
          model={selectedModel}
          effort={effort}
          serviceTier={serviceTier}
          format={activeChatFormat}
          draftFolderName={draftFolderName}
          draftPrivate={activeThreadId === null && draftPrivate}
          onToggleDraftPrivate={activeThreadId === null ? toggleDraftPrivate : undefined}
          threadId={activeThreadId}
          draftKey={activeKey}
          approvals={activeApprovals}
          onChangeEffort={setEffort}
          onSelectModel={onSelectModel}
          onChangeSpeed={setServiceTier}
          onChangeFormat={onChangeFormat}
          webSearch={webSearch}
          onToggleWebSearch={toggleWebSearch}
          reportDraft={previewActive}
          onDraftChange={setPreviewDraft}
          onDraftPause={onDraftPause}
          pinboard
          queue={chatQueue}
        />
        </div>
      </main>
      {showInspector && (
        <aside className="inspector" ref={inspectorScroll.hostRef}>
          <div className="inspector-scroll" ref={inspectorScroll.scrollerRef}>
            <ManagePanel
              data={displayList}
              activeThreadId={activeThreadId}
              tab={manageTab}
              onTabChange={setManageTab}
              chatsTab={chatsTab}
              onChatsTabChange={setChatsTab}
              inboxReturn={inboxReturn.row}
              onDismissInboxReturn={dismissInboxReturn}
              statuses={threadStatuses}
              scheduledThreadIds={scheduledThreadIds}
              approvalThreadIds={approvalThreadIds}
              models={models}
              modelId={modelId}
              onSelectModel={onSelectModel}
              onOpen={openChat}
              sendingDrafts={sendingDraftRows}
              onOpenSendingDraft={openSendingDraft}
              onNewChat={newConversation}
              onCreateFolder={onCreateFolder}
              onRenameFolder={onRenameFolder}
              onUpdateFolder={onUpdateFolder}
              onIncludeOldChats={onIncludeOldChats}
              onDeleteFolder={onDeleteFolder}
              onMoveFolder={onMoveFolder}
              onRenameChat={onRenameChat}
              onDeleteChat={onDeleteChat}
              onMoveChat={onMoveChat}
              onSetRead={onSetRead}
              onSetArchived={onSetArchived}
              chatOrderRef={chatOrderRef}
              onWriteSubject={onWriteSubject}
              mail={mail}
              personas={mailApi.personas}
              activeMailId={mailView?.kind === 'conversation' ? mailView.id : null}
              onOpenMail={openMail}
              onComposeMail={composeMail}
              composeMailOpen={mailView?.kind === 'compose' && !mailView.forward}
              onMailArchive={mailApi.archive}
              onMailSnooze={mailApi.snooze}
              onMailSetRead={mailApi.setRead}
              onMailMarkAllRead={onMailMarkAllRead}
              onMailDelete={onMailDelete}
              mailUnreadCount={inboxUnreadCount}
              inboxUnreadCount={inboxUnreadCount}
              activeRunning={cur.running}
              previewActive={previewActive}
              previewDraft={previewDraft}
              onTogglePreview={onTogglePreview}
              authDeadProvider={authProvider}
            />
          </div>
          <div className="overlay-thumb" ref={inspectorScroll.thumbRef} />
        </aside>
      )}
      <DropOverlay onDropToChat={onDropToChat} target={mailPaneShowing ? 'mail' : 'chat'} />
      <McpApprovalCard />
      <InstructionsApprovalCard />
      <SkillApprovalCard />
      {/* Main window only. The skills migration asks the user to choose a standing
          setting and to accept a deletion — a settings-shaped decision, which the
          Quick Chat overlay is the wrong place for: it is opened for one question
          and dismissed. It waits here until the main window is opened. */}
      <SkillsResetDialog />
      <MissedApprovalDialog />
      {shareTarget && (
        <ShareDialog
          source={shareTarget.source}
          anchorId={shareTarget.anchorId}
          onClose={() => setShareTarget(null)}
          onOpenSettings={() => {
            try {
              localStorage.setItem('stem.settings.tab', 'features');
            } catch {
              // Lands on the remembered settings tab instead.
            }
            setShareTarget(null);
            setShowInspector(true);
            setManageTab('settings');
          }}
        />
      )}
      {pendingDelete && (
        <DeleteThreadDialog
          title={pendingDelete.title}
          onConfirm={confirmDeleteThread}
          onArchive={() => {
            onSetArchived([pendingDelete.threadId], true);
            setPendingDelete(null);
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
      {snoozePicker && (
        <SnoozeMenu
          x={snoozePicker.x}
          y={snoozePicker.y}
          count={snoozePicker.ids.length}
          autoFocus
          onPick={(until) => {
            mailApi.snooze(snoozePicker.ids, until);
            setSnoozePicker(null);
            // Snoozing the conversation you are reading dismisses it — it comes
            // back on its own at the wake time.
            setMailView((v) =>
              v?.kind === 'conversation' && snoozePicker.ids.includes(v.id) ? null : v
            );
          }}
          onClose={() => setSnoozePicker(null)}
        />
      )}
      {taskAlert && (
        <TaskAlertModal
          payload={taskAlert}
          onOpenMail={(conversationId) => {
            setTaskAlerts((queue) => dismissTaskAlert(queue));
            setChatsTab('inbox');
            openMail(conversationId);
          }}
          onDismiss={() => setTaskAlerts((queue) => dismissTaskAlert(queue))}
        />
      )}
      {releaseNotes && (
        <ReleaseNotesModal
          title={
            releaseNotesShowAll ? 'Release notes' : `What's new in Stem ${releaseNotes.appVersion}`
          }
          entries={
            releaseNotesShowAll
              ? releaseNotes.entries
              : releaseNotes.entries.filter((e) => releaseNotes.unseen.includes(e.version))
          }
          showOnUpdate={releaseNotesShowOnUpdate}
          onToggleShowOnUpdate={(value) => {
            setReleaseNotesShowOnUpdate(value);
            void window.stem.updateReleaseNotesSettings({ showOnUpdate: value });
          }}
          onShowAll={releaseNotesShowAll ? undefined : () => setReleaseNotesShowAll(true)}
          recommendation={
            releaseNotesRetrieval && (
              <RecallRecommendation
                retrieval={releaseNotesRetrieval}
                onApply={(patch) => window.stem.updateRetrievalSettings(patch)}
              />
            )
          }
          onClose={() => {
            setReleaseNotes(null);
            setReleaseNotesShowAll(false);
            setReleaseNotesRetrieval(null);
            // Mark read on dismissal, not on display: a popup the user never got
            // to (a crash mid-launch) should still be waiting next time.
            void window.stem.markReleaseNotesSeen();
          }}
        />
      )}
      </div>
    </>,
    <>
      <button
        className="tbtn"
        title={`New conversation (${glyphsFor('new-conversation')})`}
        onClick={() => newConversation()}
        // Always available, with one exception: a DRAFT whose first turn hasn't
        // produced a thread id yet — switching away would orphan it. It used to
        // also disable over an empty chat, but a mail view sits exactly over an
        // empty draft, and a top-left button that greys out for an invisible
        // reason reads as broken; on a blank chat the click is a harmless
        // refocus of the composer.
        disabled={activeThreadId === null && cur.running}
      >
        <SquarePen size={17} />
        <ShortcutHint id="new-conversation" />
      </button>
      <button className="tbtn" title={`New mail (${glyphsFor('new-mail')})`} onClick={() => composeMail()}>
        <MailPlus size={17} />
        <ShortcutHint id="new-mail" />
      </button>
      <div className="toolbar-title">
        <strong>
          Stem
          {activeChatPrivate && !mailView && (
            <span className="private-pill" title="Private: not saved to memory or recalled">
              <Lock size={10} /> Private
            </span>
          )}
        </strong>
        {selectedModel && (
          <span>
            {selectedModel.displayName} · {selectedModel.providerName}
          </span>
        )}
      </div>
      <div className="toolbar-spacer" />
      <ActivityIndicator onOpenMail={openMail} />

      <button
        className={`tbtn${showInspector ? ' active' : ''}`}
        title={`Toggle inspector (${glyphsFor('toggle-inspector')})`}
        onClick={() => setShowInspector((v) => !v)}
      >
        <PanelRight size={17} />
        <ShortcutHint id="toggle-inspector" placement="br" />
      </button>
    </>
  );
}
