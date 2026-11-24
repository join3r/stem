import type { TurnAttachment } from '../../shared/types';

// Quick Chat uploads the window picture while the question is typed
// (renderer/quickchat/pictureStaging.ts starts it through quickchat:stagePicture).
// Main owns the upload from there on:
//
// - Send. The renderer sends the picture's bytes with the question, exactly as
//   before, so its bubble and thumbnail show at once and the panel lays out
//   for the answer. quickchat:run then claims the upload staged for those same
//   bytes and sends its handle instead, waiting first if it is still running.
//   An upload that failed, or one too old to trust, leaves the bytes in place.
// - Stop during that wait. quickchat:run gives up before any turn starts, and
//   the upload it had claimed is discarded (as it lands, if still running).
// - The panel closing unsent. Closing a tab destroys its window outright, with
//   no unload for the page to act on, so what a destroyed panel staged and
//   never sent is discarded here.
// The renderer itself discards a picture it replaces or removes.

/** Comfortably inside the server's 60-minute staging TTL (STAGED_TTL_MS). */
export const STAGED_FRESH_MS = 45 * 60_000;

/** The slice of a webContents this needs. */
export interface StagingWindow {
  id: number;
  isDestroyed(): boolean;
  once(event: 'destroyed', listener: () => void): unknown;
}

interface Entry {
  /** The picture's bytes (base64): what a send is matched by. */
  source: string;
  /** Settles with the staged attachment, or null when the upload failed. */
  landed: Promise<TurnAttachment | null>;
  staged: TurnAttachment | null;
  at: number;
  /** panel: waiting for a send. turn: claimed by one. gone: discarded or abandoned. */
  owner: 'panel' | 'turn' | 'gone';
}

/** What quickchat:run claimed for one send. */
export interface PictureClaim {
  /** The attachments to send: handles where an upload is ready, else the bytes. */
  ready: Promise<TurnAttachment[]>;
  /** True while an upload this send needs has not landed yet. */
  waiting(): boolean;
  /** The send will not happen (Stop): discard what was claimed. */
  abandon(): void;
}

export function createStagedPictures(discard: (att: TurnAttachment) => Promise<unknown>, now: () => number = Date.now) {
  const byWindow = new Map<number, Map<string, Entry>>();

  function forget(att: TurnAttachment | null): void {
    // quiet: discarding is best effort; the server's age sweep is the fallback.
    if (att?.path) void discard(att).catch(() => undefined);
  }

  /** Discard an entry now, or as soon as its upload lands. */
  function drop(entry: Entry): void {
    if (entry.owner === 'gone') return;
    entry.owner = 'gone';
    if (entry.staged) forget(entry.staged);
    // An upload still running: its landing (below) sees `gone` and discards it.
  }

  function entriesOf(win: StagingWindow): Map<string, Entry> {
    let mine = byWindow.get(win.id);
    if (!mine) {
      const set = new Map<string, Entry>();
      mine = set;
      byWindow.set(win.id, set);
      win.once('destroyed', () => {
        byWindow.delete(win.id);
        for (const entry of set.values()) if (entry.owner === 'panel') drop(entry);
      });
    }
    return mine;
  }

  return {
    /**
     * Upload the picture now for this panel. Answers what the upload answers
     * (the renderer shows a failure on the chip); one upload per picture.
     */
    stage(win: StagingWindow, att: TurnAttachment, upload: (att: TurnAttachment) => Promise<TurnAttachment>): Promise<TurnAttachment> {
      const source = att.dataBase64;
      if (!source) return upload(att);
      const mine = win.isDestroyed() ? null : entriesOf(win);
      const run = upload(att);
      const entry: Entry = { source, landed: Promise.resolve(null), staged: null, at: 0, owner: 'panel' };
      entry.landed = run.then(
        (staged) => {
          if (!staged.path || staged.dataBase64) return null; // nothing was uploaded (built-in server)
          entry.staged = staged;
          entry.at = now();
          if (entry.owner === 'gone' || win.isDestroyed()) {
            entry.owner = 'gone';
            forget(staged);
          }
          return staged;
        },
        () => null
      );
      if (mine) {
        const previous = mine.get(source);
        if (previous && previous.owner === 'panel') drop(previous);
        mine.set(source, entry);
      } else {
        entry.owner = 'gone';
      }
      return run;
    },

    /**
     * The attachments a send carries: each picture this panel staged swapped for
     * its handle (waiting for the upload if it is still running), the rest as given.
     */
    claim(win: StagingWindow, atts: readonly TurnAttachment[]): PictureClaim {
      const mine = byWindow.get(win.id);
      const claimed: Entry[] = [];
      const pending = new Set<Entry>();
      const parts = atts.map((att) => {
        const entry = att.dataBase64 ? mine?.get(att.dataBase64) : undefined;
        if (!entry || entry.owner !== 'panel') return Promise.resolve(att);
        entry.owner = 'turn';
        mine!.delete(entry.source);
        claimed.push(entry);
        if (!entry.staged) pending.add(entry);
        return entry.landed.then((staged) => {
          pending.delete(entry);
          if (!staged || entry.owner === 'gone') return att;
          if (now() - entry.at > STAGED_FRESH_MS) return att;
          return staged;
        });
      });
      return {
        ready: Promise.all(parts),
        waiting: () => pending.size > 0,
        abandon: () => {
          for (const entry of claimed) drop(entry);
        }
      };
    },

    /** The renderer discarded this one itself: forget it here without a second discard. */
    release(att: TurnAttachment): void {
      for (const mine of byWindow.values()) {
        for (const [source, entry] of mine) {
          if (entry.staged?.path && entry.staged.path === att.path) {
            entry.owner = 'gone';
            mine.delete(source);
          }
        }
      }
    },

    /** How many pictures are held for panels, for tests. */
    size(): number {
      let n = 0;
      for (const mine of byWindow.values()) for (const e of mine.values()) if (e.owner === 'panel') n += 1;
      return n;
    }
  };
}

export type StagedPictures = ReturnType<typeof createStagedPictures>;

let discardStaged: (att: TurnAttachment) => Promise<unknown> = async () => undefined;

/** Where an unsent picture goes (set by the local IPC layer, which has the server's credentials). */
export function setStagedPictureDiscard(discard: (att: TurnAttachment) => Promise<unknown>): void {
  discardStaged = discard;
}

/** The app's one tracker: staged by local/index.ts, claimed by quickchat:run. */
export const quickChatPictures = createStagedPictures((att) => discardStaged(att));
