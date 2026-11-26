import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, Clock, CornerDownRight, LoaderCircle, Paperclip, Pencil, X } from 'lucide-react';
import type { QueuedChatMessage, TurnAttachment } from '../../shared/types';

/**
 * What the composer needs from the chat queue (server/chat-queue.ts). Present
 * only when the server has the queue and the chat has a real thread; without it
 * the composer keeps the old rule (no sending while a reply runs).
 */
export interface ComposerQueue {
  /** The chat's queued messages, oldest first, as the server last pushed them. */
  items: QueuedChatMessage[];
  /** Queue a message; with `steer`, hand it to the running reply right away. */
  enqueue(text: string, attachments: TurnAttachment[], steer: boolean): Promise<void>;
  update(id: string, text: string): Promise<void>;
  remove(id: string): Promise<void>;
  steer(id: string): Promise<void>;
  /** Send held messages now (after a Stop, or a start that failed). */
  sendNow(): Promise<void>;
  /** Take the queued messages back (Stop puts them in the composer). */
  take(): Promise<{ text: string; attachments: TurnAttachment[] }[]>;
}

const STEER_HINT = 'Waiting for the model to read it — it reads a message at its next tool call';

function QueuedRow({
  item,
  running,
  queue
}: {
  item: QueuedChatMessage;
  running: boolean;
  queue: ComposerQueue;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing !== null) inputRef.current?.focus();
  }, [editing !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  const steering = item.state === 'steering';
  const files = item.attachments?.length ?? 0;
  const save = () => {
    const text = editing ?? '';
    setEditing(null);
    if (text.trim() !== item.text) void queue.update(item.id, text);
  };
  return (
    <div role="listitem" className={`queued-row${steering ? ' steering' : ''}`} data-queue-id={item.id} data-state={item.state}>
      <span className="queued-icon" aria-hidden="true" title={steering ? STEER_HINT : undefined}>
        {steering ? <LoaderCircle size={13} className="queued-spin" /> : <Clock size={13} />}
      </span>
      {editing !== null ? (
        <input
          ref={inputRef}
          className="queued-edit"
          value={editing}
          aria-label="Edit queued message"
          onChange={(e) => setEditing(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              save();
            } else if (e.key === 'Escape') {
              // Keep Escape from stopping the turn or closing Quick Chat.
              e.preventDefault();
              e.stopPropagation();
              setEditing(null);
            }
          }}
          onBlur={save}
        />
      ) : (
        <span className="queued-text" title={steering ? STEER_HINT : item.text}>
          {item.text || (files ? '' : ' ')}
          {steering && <span className="queued-note"> · waiting for its next step</span>}
        </span>
      )}
      {files > 0 && (
        <span className="queued-files" title={item.attachments!.map((a) => a.name ?? a.kind).join(', ')}>
          <Paperclip size={12} />
          {files}
        </span>
      )}
      {!steering && editing === null && (
        <span className="queued-actions">
          {running && item.canSteer && (
            <button
              type="button"
              className="queued-action"
              aria-label="Send into the running reply now"
              title="Send into the running reply now — the model reads it at its next tool call"
              onClick={() => void queue.steer(item.id)}
            >
              <CornerDownRight size={13} />
            </button>
          )}
          {!running && (
            <button
              type="button"
              className="queued-action"
              aria-label="Send now"
              title="Send now"
              onClick={() => void queue.sendNow()}
            >
              <ArrowUp size={13} />
            </button>
          )}
          <button
            type="button"
            className="queued-action"
            aria-label="Edit queued message"
            title="Edit"
            onClick={() => setEditing(item.text)}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className="queued-action"
            aria-label="Remove queued message"
            title="Remove"
            onClick={() => void queue.remove(item.id)}
          >
            <X size={13} />
          </button>
        </span>
      )}
      {editing !== null && (
        <span className="queued-actions">
          <button
            type="button"
            className="queued-action"
            aria-label="Save"
            title="Save (⏎)"
            // mousedown: before the input's blur saves it a second time.
            onMouseDown={(e) => {
              e.preventDefault();
              save();
            }}
          >
            <Check size={13} />
          </button>
        </span>
      )}
    </div>
  );
}

/** The chat's queued messages, as compact rows just above the composer field. */
export function QueuedMessages({ queue, running }: { queue: ComposerQueue; running: boolean }) {
  if (!queue.items.length) return null;
  return (
    <div className="queued-list" role="list" aria-label="Queued messages">
      {queue.items.map((item) => (
        <QueuedRow key={item.id} item={item} running={running} queue={queue} />
      ))}
    </div>
  );
}
