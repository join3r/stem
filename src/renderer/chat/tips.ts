import { IS_MAC } from '../accel';

// The tip deck for the new-chat screen. One tip shows at a time: a list would
// out-weigh the starter cards and turn the calmest screen in the app into a
// manual, whereas a single rotating line teaches the same set over many new
// chats and costs one row of height.
//
// The deck teaches what Stem *can do*, not which key does it. Shortcuts have
// their own places to be found — tooltips, menus, and the hold-to-reveal hint
// mode the first tip points at — and a deck of keycaps only taught the keys to
// people who already knew the features. So no tip here names a key, and the
// rest are mined from docs/user: one capability each, and where it lives.
//
// Data + selection live here as pure functions so the eligibility rules are
// unit-testable without React; EmptyTips.tsx is just the rendering.

export interface TipContext {
  format: 'md' | 'mdx';
  /** Shortcuts are live in this window — false in Quick Chat, which has no provider. */
  bound: boolean;
  /** Stem's server is on another machine, so "which computer runs it" is a real question here. */
  remote: boolean;
}

export interface Tip {
  id: string;
  /** Literal keycap, for the one tip that is about a key (the hold-to-reveal mod key). */
  keys?: string;
  text: string;
  /** Hidden when the thing the tip talks about isn't available right now. */
  when?: (ctx: TipContext) => boolean;
}

export const TIPS: Tip[] = [
  {
    id: 'hint-mode',
    keys: IS_MAC ? '⌘' : 'Ctrl',
    text: 'Hold this key to label every shortcut on screen.',
    // Nothing to reveal in a window where no shortcut is bound.
    when: (c) => c.bound
  },
  {
    id: 'ask-about-stem',
    text: 'Ask how any part of Stem works; it reads its own guide.'
  },
  {
    id: 'note',
    text: 'Start a message with // to save a note to memory, with no reply.'
  },
  {
    id: 'memory-facts',
    text: 'Stem learns details from your chats. Edit them under Memory.'
  },
  {
    id: 'memory-recall',
    text: 'Ask what you decided weeks ago; Stem finds it in earlier chats.'
  },
  {
    id: 'learn',
    text: 'Send /learn to save what a chat did as a reusable skill.',
    // Quick Chat wires neither /learn nor the shortcut provider.
    when: (c) => c.bound
  },
  {
    id: 'skills',
    text: 'Skills, under Tools, let Stem repeat what worked.'
  },
  {
    id: 'scheduled-tasks',
    text: 'Ask for a weekly job and it becomes a task that reports to the Inbox.'
  },
  {
    id: 'connected-folders',
    text: 'Connect a folder and Stem reads it in place, without copying.'
  },
  {
    id: 'mcp-servers',
    text: 'MCP servers under Tools let Stem act in apps like mail, calendar and issues.'
  },
  {
    id: 'mcp-elsewhere',
    text: 'Tools that need your computer can run there while Stem runs on a server.',
    // Only a real choice once there is more than one machine; on an ordinary
    // install the tip below is the truthful version of the same capability.
    when: (c) => c.remote
  },
  {
    id: 'mcp-on-a-server',
    text: 'Run Stem on a server to use it from your phone; local tools still run here.',
    when: (c) => !c.remote
  },
  {
    id: 'commands-on-this-computer',
    text: 'Settings → Features → Commands lets the assistant run commands on this computer.',
    // The switch it points at only exists when the server is elsewhere.
    when: (c) => c.remote
  },
  {
    id: 'quick-chat',
    text: 'Quick Chat opens over any app, then gets out of the way.'
  },
  {
    id: 'drop-files',
    text: 'Drop a file on This chat to use it once, or on Files to keep it.'
  },
  {
    id: 'search',
    text: 'Search above the chat list covers titles and messages.'
  },
  {
    id: 'message-actions',
    text: 'Hover a message to retry, edit or fork from there.'
  },
  {
    id: 'snooze',
    text: 'Snooze a chat to hide it until a time you pick.'
  },
  {
    id: 'archive',
    text: 'Right-click a chat to archive it; it stays under Archived.'
  },
  {
    id: 'unread',
    text: 'Right-click a chat to mark it unread for later.'
  },
  {
    id: 'context-meter',
    text: 'The composer’s meter shows how full the chat is.',
    // The composer is too narrow for the meter in Quick Chat, so it isn't there.
    when: (c) => c.bound
  },
  {
    id: 'standing-instructions',
    text: 'Standing instructions in Settings apply to every chat.'
  },
  {
    id: 'backups',
    text: 'Settings can pack all of Stem into one file to back it up or move it.'
  },
  {
    id: 'rich-replies',
    text: 'Replies can include live charts, quizzes and forms. Just ask.',
    when: (c) => c.format === 'mdx'
  }
];

/**
 * The tips worth showing right now. A tip is dropped when the thing it talks
 * about isn't there — Markdown mode has no rich replies, and Quick Chat has
 * neither /learn nor a bound shortcut to reveal — since pointing at something
 * the window doesn't have is worse than saying nothing.
 */
export function eligibleTips(ctx: TipContext): Tip[] {
  return TIPS.filter((t) => (t.when ? t.when(ctx) : true));
}

/**
 * The tip at `seq` in the deck. Stepping a counter rather than picking at random
 * is what makes the deck a deck: random repeats itself and never promises to get
 * through the set, while a counter shows every tip before repeating any.
 */
export function tipAt(seq: number, ctx: TipContext): Tip | null {
  const list = eligibleTips(ctx);
  if (list.length === 0) return null;
  // seq only ever grows, but a corrupted stored value shouldn't blank the screen.
  const s = Number.isFinite(seq) ? Math.trunc(seq) : 0;
  return list[((s % list.length) + list.length) % list.length];
}
