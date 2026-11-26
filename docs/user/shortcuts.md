# Shortcuts & tricks

← [Stem guide](../README.md)

<!-- Generated from src/shared/shortcut-defs.ts by scripts/gen-shortcuts-doc.mjs.
     Run `npm run gen:shortcuts-doc` after changing a shortcut; a unit test
     fails while this page is stale. Edit the prose in the generator, not here. -->

Everything Stem binds to a key, and a few composer tricks that no keycap advertises.

| Action | Mac | Windows / Linux |
| --- | --- | --- |
| **New chat** — starts a fresh conversation; the current one stays in Chats | ⌘N | Ctrl+N |
| **New mail** — opens a mail compose addressed to your personas | ⌘⇧N | Ctrl+Shift+N |
| **Toggle inspector** — shows or hides the right-hand panel | ⌘\\ | Ctrl+\\ |
| **Cycle effort** — steps through the effort levels the chosen model supports | ⌘E | Ctrl+E |
| **Toggle Fast** — turns the faster service tier on or off, where the model has one | ⌘⇧F | Ctrl+Shift+F |
| **Toggle MDX / Markdown** — switches the open chat (or, on a new chat, the default) between interactive MDX and plain Markdown | ⌘⇧M | Ctrl+Shift+M |
| **Attach files** — opens the file picker for this message | ⌘U | Ctrl+U |
| **Search chats** — opens the chat search box, or refocuses it when it is already open | ⌘F | Ctrl+F |
| **Switch chat** — opens the first to ninth chat in the Chats list, counted from the top; hold ⌘ or Ctrl to see the numbers | ⌘1–9 | Ctrl+1–9 |
| **Archive thread** — archives the selection, or restores it when it is already archived | ⌘⇧A | Ctrl+Shift+A |
| **Snooze thread** — hides the selection until a time you pick, or wakes it again | ⌘⇧S | Ctrl+Shift+S |
| **Mark read or unread** — flips the unread mark on the selection | ⌘⇧D | Ctrl+Shift+D |
| **Stop** — interrupts the answer in progress | ⌘. | Ctrl+. |
| **Delete chat** — asks to delete the open chat; press again to confirm | ⌃X | Ctrl+Shift+X |
| **Settings** — opens Settings in the right-hand panel | ⌘, | Ctrl+, |
| **Send** — sends the message; Shift+Enter starts a new line instead | ⏎ | Enter |
| **Send into the running answer** — while an answer is being written, hands your message to it now instead of queueing it for afterwards; the model reads it at its next step | ⌘⏎ | Ctrl+Enter |

## Tricks

- Hold **⌘** (**Ctrl** on Windows and Linux) for a moment. Stem labels every shortcut
  on screen with its keycap, so you can learn them from the buttons you already use.
- Start a message with `//` to file a note straight into Memory. No chat turn, no
  answer, no quota — just the note. Memory must be on. Paste or attach a picture and it
  is saved with the note; the picture alone is a valid note.
- Send `/learn` in a chat that got something done to save the approach as a skill.
  It reads the whole chat, so corrections you made along the way end up in the
  steps. Add a focus—`/learn the invoice reconciliation steps`—to steer what it keeps.
- Type `/` at the start of a message to list the commands the box understands —
  `/pin`, `/note`, `/learn`, `/compact` and, on the Mac, `/record` — and pick one
  with Enter, Tab or a click. `/compact` condenses a long chat's history to free up
  context; add a focus to say what it must keep.
- ⌘-click (**Ctrl**-click) chats in the list to select several, or Shift-click a
  range, then mark, move or delete them together. **Esc** clears the selection.
- Drop a file on **This chat** to use it for one message. Drop it on **Files** to copy
  it into Stem and reuse it across chats.
- **Enter** sends. **Shift+Enter** starts a new line. In mail, **Enter** starts a new
  line and **⌘↵** (**Ctrl+Enter**) sends.
- Keep typing while Stem answers. **Enter** queues the message above the box and it goes
  out when the answer ends; several queued messages go out together. **⌘↵**
  (**Ctrl+Enter**) hands it to the running answer instead. **Stop** puts queued
  messages back in the box.
- **⌘+** (or **⌘=**), **⌘-** and **⌘0** zoom the main window in, out and back to actual
  size; on Windows and Linux use **Ctrl**. Stem remembers the zoom. Quick Chat keeps its
  own size.
- In an **Ask about this window** panel: **⌘T** opens another tab about the same
  window, **⌘W** closes the tab you are in, **⌘⇧[** and **⌘⇧]** switch tabs, and
  **⌘M** shrinks the panel to a pill beside its window. Use **Ctrl** on Windows and
  Linux.
