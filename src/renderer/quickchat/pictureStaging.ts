import type { QuickChatWindow, TurnAttachment } from '../../shared/types';

// "Ask about this window" sends a picture of the window with the question. On
// a slow uplink that upload was most of the wait after Send, so the picture
// goes up to a remote server the moment the chip shows, while the question is
// still being typed, and Send carries only the upload handle.
//
// One picture at a time: the chip's. The rules:
// - Send before the upload finishes waits for that same upload; it never starts
//   a second one.
// - A picture retaken (a new summon, ⌘N) or removed, a reset, or the window
//   going away drops the staged upload and asks the server to forget it.
// - An upload that failed is not retried: Send carries the picture's bytes the
//   way it always did, and the chip says the early upload failed.
// Send itself always hands main the bytes, so the question and its thumbnail
// show at once; main swaps in the staged upload (waiting for it if needed) and
// handles Stop during that wait (desktop/quickchat/staged-pictures.ts).
// Against the built-in server stageAttachment answers the attachment unchanged,
// so all of this costs nothing there.

export type PictureStageState = 'uploading' | 'done' | 'failed';

export interface PictureStagerDeps {
  /** The chip's picture as attachments (windowPictureAttachments: WebP when smaller, else the JPEG). */
  prepare(chip: QuickChatWindow): Promise<TurnAttachment[]>;
  /** Upload one attachment now; answers the attachment that stands for it on the server. */
  stage(att: TurnAttachment): Promise<TurnAttachment>;
  /** Ask the server to forget a staged attachment that never went out. */
  discard(att: TurnAttachment): Promise<void>;
}

/** What a send of the chip carries. */
export interface TakenPicture {
  /**
   * The picture as bytes: shown in the chat at once, and what a retry
   * re-sends. Main swaps them for the staged upload (desktop/quickchat/staged-pictures.ts).
   */
  attachments: TurnAttachment[];
  /** Settles when an upload still running at Send lands (or fails); null when none is running. */
  uploading: Promise<void> | null;
}

interface Entry {
  source: string;
  prepared: Promise<TurnAttachment[]>;
  staged: Promise<TurnAttachment[]>;
  state: PictureStageState;
  error?: string;
  /** Went out with a question: the turn owns the handles now. */
  taken: boolean;
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export function createPictureStager(deps: PictureStagerDeps) {
  let current: Entry | null = null;
  const listeners = new Set<() => void>();
  let version = 0;

  function changed(): void {
    version += 1;
    for (const l of listeners) l();
  }

  function drop(entry: Entry): void {
    if (entry.taken) return;
    entry.taken = true; // never discarded twice, never sent after this
    // An upload still running is forgotten once it lands.
    void entry.staged.then(
      (atts) => {
        for (const att of atts) if (att.path) void deps.discard(att).catch(() => undefined);
      },
      () => undefined
    );
  }

  function start(chip: QuickChatWindow & { imageBase64: string }): Entry {
    const entry: Entry = {
      source: chip.imageBase64,
      prepared: deps.prepare(chip),
      staged: Promise.resolve([]),
      state: 'uploading',
      taken: false
    };
    entry.staged = entry.prepared
      .then((atts) => Promise.all(atts.map((att) => deps.stage(att))))
      .then(
        (staged) => {
          entry.state = 'done';
          if (current === entry) changed();
          return staged;
        },
        (err: unknown) => {
          entry.state = 'failed';
          entry.error = errorText(err);
          if (current === entry) changed();
          throw err;
        }
      );
    // Nobody may be waiting yet; a failure is shown on the chip and the bytes go at Send.
    entry.staged.catch(() => undefined);
    return entry;
  }

  return {
    /**
     * The chip on screen now (null when there is none). A new picture starts
     * its upload; whatever was staged for a different picture is dropped.
     */
    show(chip: QuickChatWindow | null): void {
      const source = chip?.imageBase64 || null;
      if (current && current.source === source && !current.taken) return;
      if (current) drop(current);
      current = chip && source ? start({ ...chip, imageBase64: source }) : null;
      changed();
    },

    /**
     * The chip's picture for a send. Marks the staged upload as used so the chip
     * going away does not discard it. Falls back to the bytes when the chip was
     * never staged, the upload failed, or the handle is too old to trust.
     */
    async take(chip: QuickChatWindow): Promise<TakenPicture> {
      const entry = current && !current.taken && current.source === chip.imageBase64 ? current : null;
      if (entry) entry.taken = true;
      const attachments = entry ? await entry.prepared.catch(() => deps.prepare(chip)) : chip.imageBase64 ? await deps.prepare(chip) : [];
      const uploading =
        entry?.state === 'uploading'
          ? entry.staged.then(
              () => undefined,
              () => undefined
            )
          : null;
      return { attachments, uploading };
    },

    /** The window is going away: forget whatever was staged and not sent. */
    dispose(): void {
      if (current) drop(current);
      current = null;
      changed();
    },

    /** The current picture's upload, for the chip. */
    status(): { state: PictureStageState; error?: string } | null {
      if (!current || current.taken) return null;
      return { state: current.state, ...(current.error ? { error: current.error } : {}) };
    },

    /** Bumped on every change; the snapshot for useSyncExternalStore. */
    version(): number {
      return version;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}

export type PictureStager = ReturnType<typeof createPictureStager>;
