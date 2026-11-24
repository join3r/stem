import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Info } from 'lucide-react';
import { useSearchHarvest } from './searchHarvest';

// Fixed positioning (so the manage panel's scroll pane can't clip the popup),
// portalled to <body> (so a later sibling with its own stacking context, such as
// the composer's effort dots, can't paint over it),
// centered under the anchor, edge-clamped, flipped above when the window runs
// out — the ModelPicker popup pattern.
function useClampedPop(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  popRef: RefObject<HTMLElement | null>
) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current) {
      setPos(null);
      return;
    }
    const anchor = anchorRef.current.getBoundingClientRect();
    const pad = 8;
    const pop = popRef.current?.getBoundingClientRect();
    const width = pop?.width ?? 280;
    const height = pop?.height ?? 80;
    let top = anchor.bottom + 6;
    if (top + height + pad > window.innerHeight) top = Math.max(pad, anchor.top - 6 - height);
    const left = Math.max(pad, Math.min(anchor.left + anchor.width / 2 - width / 2, window.innerWidth - width - pad));
    setPos({ left, top });
  }, [open, anchorRef, popRef]);

  return pos;
}

function popStyle(pos: { left: number; top: number } | null) {
  return pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' as const };
}

// A quiet ⓘ beside a label that opens a small explainer popover on click.
// Static how-it-works prose lives here so settings panels stay dense and
// scannable; dynamic status lines and pre-action warnings stay inline.
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const pos = useClampedPop(open, btnRef, popRef);
  const harvest = useSearchHarvest();
  const descId = useId();
  const popId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="info-tip"
        aria-label={label}
        aria-expanded={open}
        // The explanation is this button's accessible description (read on
        // focus, popover open or not); while open it also names the popover it controls.
        aria-describedby={descId}
        aria-controls={open ? popId : undefined}
        title={open ? undefined : label}
        onClick={(e) => {
          // Stops a wrapping row/toggle from also handling the click.
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        <Info size={13} />
      </button>
      {/* The settings search matches this text too: its hidden copy of Settings
          keeps the text in the DOM, where the popover is not. */}
      {harvest && (
        <span data-stip="" hidden>
          {children}
        </span>
      )}
      {/* The button's accessible description: hidden, and portalled out of the
          row so the heading or label it sits in keeps its own text. */}
      {createPortal(
        <span id={descId} hidden>
          {children}
        </span>,
        document.body
      )}
      {open &&
        createPortal(
          <span
            ref={popRef}
            id={popId}
            className="info-pop"
            role="note"
            style={popStyle(pos)}
            // The tip may sit inside a <label> (the persona capability rows):
            // without this, clicking its text forwards to the labelled checkbox
            // and toggles a setting the user was only reading about.
            onClick={(e) => e.preventDefault()}
          >
            {children}
          </span>,
          document.body
        )}
    </>
  );
}

/** How long a hover tip stays after the pointer leaves, so it can be reached. */
const HOVER_CLOSE_GRACE_MS = 200;

interface HoverTipProps {
  /** Explainer shown in the popover. */
  tip: ReactNode;
  /** Class for the wrapper span — the anchor itself (e.g. "chip"). */
  className?: string;
  ariaLabel?: string;
  /** Hold-off before the popup shows. 0 (default) explains on approach (chips);
   *  a few hundred ms suits action buttons, where instant popups would flash as
   *  the pointer crosses the row. */
  delayMs?: number;
  /** The anchor is itself the thing explained (a chip, an icon), not a wrapper
   *  around a control: it joins the Tab order so the tip is reachable without a
   *  mouse. Off for wrappers around buttons, which are focusable already. */
  focusable?: boolean;
  children: ReactNode;
}

// Hover variant for content that explains itself on approach (e.g. icon chips):
// same styled popup as InfoTip, but shown on hover instead of the slow native
// title tooltip. Keyboard: it also opens while the anchor (or the control it
// wraps) has focus, Escape closes it, and the tip text is the anchor's
// accessible description, so screen readers announce it without the popup.
export function HoverTip({ tip, className, ariaLabel, delayMs = 0, focusable = false, children }: HoverTipProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<number | null>(null);
  const pos = useClampedPop(open, anchorRef, popRef);
  const descId = useId();

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const clear = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  // Leaving the anchor (or the popup) closes after a short grace, so the
  // pointer can cross the gap into the popup — to read a long tip, select its
  // text — without it vanishing; entering either one cancels the close.
  const closeSoon = () => {
    clear();
    timerRef.current = window.setTimeout(() => setOpen(false), HOVER_CLOSE_GRACE_MS);
  };

  return (
    <span
      ref={anchorRef}
      className={className}
      aria-label={ariaLabel}
      role={focusable ? 'note' : undefined}
      tabIndex={focusable ? 0 : undefined}
      aria-describedby={focusable ? descId : undefined}
      onMouseEnter={() => {
        if (delayMs <= 0) {
          clear();
          setOpen(true);
          return;
        }
        clear();
        timerRef.current = window.setTimeout(() => setOpen(true), delayMs);
      }}
      onMouseLeave={closeSoon}
      // Only keyboard focus opens it: a mouse click on a wrapped button already
      // has the hover popup, and must not leave one stuck open afterwards.
      onFocus={(e) => {
        if ((e.target as HTMLElement).matches(':focus-visible')) setOpen(true);
      }}
      onBlur={() => {
        clear();
        setOpen(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      {children}
      {focusable && (
        <span id={descId} className="sr-only">
          {tip}
        </span>
      )}
      {open &&
        createPortal(
          <span ref={popRef} className="info-pop" role="tooltip" style={popStyle(pos)} onMouseEnter={clear} onMouseLeave={closeSoon}>
            {tip}
          </span>,
          document.body
        )}
    </span>
  );
}
