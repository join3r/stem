// While voice chat reads Stem's reply aloud, the passage being spoken is
// highlighted in the chat and the part not read yet is dimmed. The passage
// comes as written (markdown); the chat shows it rendered, so the two are
// matched on their letters and digits alone. Drawn with the CSS Custom
// Highlight API, which marks ranges without touching the message's DOM.
import { useEffect } from 'react';

const READING = 'voice-reading';
const UNREAD = 'voice-unread';
/** How many of the latest assistant bodies to search (a reply can span several around tool rows). */
const SEARCH_BODIES = 6;
const ANCHOR = 40;

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** The passage's letters and digits, lowercased, with link targets and markup left out. */
export function passageKey(passage: string): string {
  const visible = passage
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<https?:[^>]*>/g, '')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '');
  let key = '';
  for (const ch of visible) if (WORD_CHAR.test(ch)) key += ch.toLowerCase();
  return key;
}

interface TextIndex {
  key: string;
  at: Array<{ node: Text; offset: number }>;
}

function indexText(bodies: Element[]): TextIndex {
  const at: TextIndex['at'] = [];
  let key = '';
  for (const body of bodies) {
    const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      // Walk by code point so the offsets stay right around emoji and the like.
      let offset = 0;
      for (const ch of n.data) {
        if (WORD_CHAR.test(ch)) {
          for (const lower of ch.toLowerCase()) {
            key += lower;
            at.push({ node: n, offset });
          }
        }
        offset += ch.length;
      }
    }
  }
  return { key, at };
}

/** Where the passage key sits in the text key: [first, last] positions, or null. */
export function locate(key: string, pkey: string): [number, number] | null {
  if (!pkey) return null;
  const exact = key.lastIndexOf(pkey);
  if (exact >= 0) return [exact, exact + pkey.length - 1];
  // Rendering can drop or add a few characters (code, footnotes): anchor on the ends.
  if (pkey.length < ANCHOR * 2) return null;
  const start = key.lastIndexOf(pkey.slice(0, ANCHOR));
  if (start < 0) return null;
  const tail = pkey.slice(-ANCHOR);
  const end = key.indexOf(tail, start + ANCHOR);
  if (end < 0 || end - start > pkey.length * 1.5) return null;
  return [start, end + tail.length - 1];
}

const supported = (): boolean => typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight !== 'undefined';

function clear(): void {
  if (!supported()) return;
  CSS.highlights.delete(READING);
  CSS.highlights.delete(UNREAD);
}

/** Mark `passage` in the latest reply; returns whether it was found. */
export function markSpoken(passage: string | null, root: ParentNode = document): boolean {
  if (!supported()) return false;
  if (!passage) {
    clear();
    return false;
  }
  const bodies = Array.from(root.querySelectorAll('.message-assistant:not(.activity-row) .message-body')).slice(-SEARCH_BODIES);
  const index = indexText(bodies);
  const found = locate(index.key, passageKey(passage));
  if (!found) {
    clear();
    return false;
  }
  const first = index.at[found[0]];
  const last = index.at[found[1]];
  // Carry the end over the sentence's closing punctuation ("weekend?").
  let endOffset = last.offset + 1;
  while (endOffset < last.node.data.length && /[^\s\p{L}\p{N}]/u.test(last.node.data[endOffset])) endOffset += 1;
  const reading = new Range();
  reading.setStart(first.node, first.offset);
  reading.setEnd(last.node, endOffset);
  CSS.highlights.set(READING, new Highlight(reading));
  const body = last.node.parentElement?.closest('.message-body');
  if (body?.lastChild) {
    const unread = new Range();
    unread.setStart(last.node, endOffset);
    unread.setEndAfter(body.lastChild);
    CSS.highlights.set(UNREAD, new Highlight(unread));
  } else {
    CSS.highlights.delete(UNREAD);
  }
  return true;
}

/** Keep the spoken passage marked while it is read, through the reply's re-renders. */
export function useVoiceHighlight(passage: string | null): void {
  useEffect(() => {
    if (!passage) {
      markSpoken(null);
      return;
    }
    let frame = 0;
    const apply = (): void => {
      frame = 0;
      markSpoken(passage);
    };
    apply();
    // The reply is still streaming: React swaps text nodes, which empties the ranges.
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(apply);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      markSpoken(null);
    };
  }, [passage]);
}
