// Keyboard focus for every modal dialog (any element with aria-modal="true"),
// in one place instead of in each of the app's dialogs:
//
// - when a modal opens and focus is outside it, focus moves into it (its
//   autofocus field if any, else its first control, else the dialog itself);
// - Tab and Shift+Tab cycle inside the topmost modal instead of walking the
//   app behind it;
// - when the modal closes, focus goes back to whatever had it before (the
//   button that opened the dialog), if that is still on the page.
//
// Escape stays with each dialog, which knows what closing means for it; it
// now works for all of them because focus is inside.

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function visible(el: HTMLElement): boolean {
  if (el.closest('[hidden], [inert]')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
}

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible);
}

function topModal(): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].filter(visible);
  return all.length ? all[all.length - 1]! : null;
}

/** Where focus was before each open modal took it, and a fallback for when
 *  that was a menu item that closed with its menu (Add → Folder…). */
const returnTo = new WeakMap<HTMLElement, HTMLElement[]>();
let known = new Set<HTMLElement>();
let lastStable: HTMLElement | null = null;

function transient(el: Element): boolean {
  return !!el.closest('[role="menu"], [role="listbox"], [aria-modal="true"]');
}

function enter(modal: HTMLElement, from: Element | null): void {
  const back: HTMLElement[] = [];
  if (from instanceof HTMLElement && from !== document.body && !modal.contains(from)) back.push(from);
  if (lastStable && !modal.contains(lastStable)) back.push(lastStable);
  returnTo.set(modal, back);
  if (modal.contains(document.activeElement)) return;
  const auto = modal.querySelector<HTMLElement>('[autofocus], [data-autofocus]');
  const target = (auto && visible(auto) ? auto : null) ?? focusables(modal)[0] ?? modal;
  if (target === modal && !modal.hasAttribute('tabindex')) modal.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
}

function sync(): void {
  const now = new Set([...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')]);
  const active = document.activeElement;
  for (const m of now) if (!known.has(m)) enter(m, active);
  for (const m of known) {
    if (now.has(m)) continue;
    // Back to the opener, unless closing put the person into a text field on
    // purpose (e.g. a reply box the dialog opened) or into another dialog.
    const at = document.activeElement;
    const typing = !!at && at !== document.body && (at.matches('input, textarea, [contenteditable="true"]') || transient(at));
    const back = (returnTo.get(m) ?? []).find((el) => el.isConnected && visible(el));
    if (back && !typing) restoreLater(back);
  }
  known = now;
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Tab' || e.defaultPrevented) return;
  const modal = topModal();
  if (!modal) return;
  const items = focusables(modal);
  if (!items.length) {
    e.preventDefault();
    modal.focus();
    return;
  }
  const first = items[0]!;
  const last = items[items.length - 1]!;
  const at = document.activeElement as HTMLElement | null;
  const inside = !!at && modal.contains(at);
  if (e.shiftKey && (!inside || at === first)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (!inside || at === last)) {
    e.preventDefault();
    first.focus();
  }
}

/** Keys held right now. Focus handed back while Enter or Space is still down
 *  would let that same key press the opener and reopen the dialog. */
const held = new Set<string>();

function restoreLater(el: HTMLElement): void {
  const now = () => {
    const at = document.activeElement;
    const settled = !!at && at !== document.body && (at.matches('input, textarea, [contenteditable="true"]') || transient(at));
    if (el.isConnected && !settled) el.focus({ preventScroll: true });
  };
  // Only Enter and Space activate a focused button; anything else (Escape, a
  // click) hands focus back at once.
  if (!held.has('Enter') && !held.has(' ')) return now();
  const go = () => setTimeout(now, 0);
  const onUp = () => {
    if (held.has('Enter') || held.has(' ')) return;
    document.removeEventListener('keyup', onUp, true);
    go();
  };
  document.addEventListener('keyup', onUp, true);
}

let installed = false;

export function installModalFocus(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  // The opener is recorded when the dialog appears; when it goes, focus inside
  // it goes with it (activeElement falls back to body) and is handed back.
  new MutationObserver(() => sync()).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-modal']
  });
  document.addEventListener('keydown', (e) => held.add(e.key), true);
  // Registered first, so on keyup it clears the key before any waiting restoreLater checks.
  document.addEventListener('keyup', (e) => held.delete(e.key), true);
  window.addEventListener('blur', () => held.clear());
  document.addEventListener('keydown', onKeyDown, true);
  // On macOS a clicked button does not take focus, so the control that was
  // pressed is the opener to come back to.
  document.addEventListener(
    'pointerdown',
    (e) => {
      const t = e.target instanceof Element ? e.target.closest<HTMLElement>('button, a[href], [role="button"], [role="tab"], select, input') : null;
      if (t && !transient(t)) lastStable = t;
    },
    true
  );
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (t instanceof HTMLElement && t !== document.body && !transient(t)) lastStable = t;
  });
  sync();
}
