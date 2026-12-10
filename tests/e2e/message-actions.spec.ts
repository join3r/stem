// Message-operation e2e — copy, edit, retry, fork, delete on chat messages.
// Runs hermetically against the scripted FakeBackend by default (its echo
// replies contain the prompt's token, so the same assertions hold), and against
// real pi with STEM_E2E_REAL=1 (auth auto-seeded into the throwaway pi-home,
// see real-backend.spec.ts). Either way the per-message actions drive the real
// thread ops (rollbackToTurn/forkThread) through the backend seam. The prompts
// send tiny fixed tokens to keep real-mode assertions stable and quota minimal.
import { test, expect, REAL_BACKEND } from './electron';
import type { Page } from '@playwright/test';

// Type a prompt and send it (Enter sends).
async function send(win: Page, text: string): Promise<void> {
  const composer = win.getByPlaceholder('Ask Stem…');
  await composer.click();
  await composer.fill(text);
  await composer.press('Enter');
}

// Wait for the latest turn's assistant reply to render `token`, then for the turn
// to settle — the per-message action row only renders while !running, so we wait
// for the last user bubble's actions to (re)appear before driving any operation.
async function waitForReply(win: Page, token: RegExp): Promise<void> {
  const reply = win.locator('.message-assistant:not(.activity-row) .message-body').last();
  await expect(reply).toContainText(token, { timeout: 100_000 });
  await expect(win.locator('.message-user').last().locator('.message-actions')).toBeAttached({
    timeout: 20_000
  });
}

test.describe('message actions', () => {
  // In real-backend mode each test spawns pi and takes one or more real turns.
  if (REAL_BACKEND) test.slow();

  test('copies a message and flips the button to the copied state', async ({ mainWindow }) => {
    test.setTimeout(120_000);
    await send(mainWindow, 'Reply with exactly the single word PONG and nothing else.');
    await waitForReply(mainWindow, /pong/i);

    // The action buttons are opacity:0 until the message is hovered.
    const userMsg = mainWindow.locator('.message-user').last();
    await userMsg.hover();
    await userMsg.getByLabel('Copy message').click();

    // The clipboard write is async; the observable signal is the icon/tooltip
    // flipping to "Copied" (the check icon) for ~1.5s.
    await expect(userMsg.getByLabel('Copied')).toBeVisible();
  });

  test('edits a user message: cancel restores, save & run re-runs the turn', async ({ mainWindow }) => {
    test.setTimeout(180_000);
    await send(mainWindow, 'Reply with exactly the single word RED and nothing else.');
    await waitForReply(mainWindow, /red/i);

    const userMsg = mainWindow.locator('.message-user').last();
    await userMsg.hover();
    await userMsg.getByLabel('Edit & re-run').click();

    // The inline editor opens seeded with the original text.
    const editor = mainWindow.locator('.message-edit textarea');
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue(/RED/);

    // Cancel closes the editor and leaves the conversation untouched.
    await mainWindow.getByRole('button', { name: 'Cancel' }).click();
    await expect(mainWindow.locator('.message-edit')).toHaveCount(0);
    await expect(mainWindow.locator('.messages')).toContainText('RED');

    // Re-open, change the text, Save & run → the old turn is rolled back and a
    // fresh turn streams a new reply for the edited prompt.
    await userMsg.hover();
    await userMsg.getByLabel('Edit & re-run').click();
    await mainWindow
      .locator('.message-edit textarea')
      .fill('Reply with exactly the single word GREEN and nothing else.');
    await mainWindow.getByRole('button', { name: 'Save & run' }).click();

    await waitForReply(mainWindow, /green/i);
    // The edited prompt replaced the original — the RED turn is gone.
    await expect(mainWindow.locator('.messages')).not.toContainText('RED');
  });

  test('editing a long message opens a box tall and wide enough to show it', async ({ mainWindow }) => {
    test.setTimeout(180_000);
    const para =
      'This is a deliberately long message that wraps across several lines in the chat so the editor has real text to show. ';
    const long = `${para.repeat(4)}\n\n${para.repeat(3)}\n\nReply with exactly the single word LONG and nothing else.`;
    await send(mainWindow, long);
    await waitForReply(mainWindow, /long/i);

    const userMsg = mainWindow.locator('.message-user').last();
    await userMsg.hover();
    await userMsg.getByLabel('Edit & re-run').click();

    const editor = mainWindow.locator('.message-edit textarea');
    await expect(editor).toBeVisible();
    const m = await editor.evaluate((el) => {
      const ta = el as HTMLTextAreaElement;
      const lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
      return {
        height: ta.clientHeight,
        scroll: ta.scrollHeight,
        lines: ta.clientHeight / lh,
        width: ta.getBoundingClientRect().width,
        pane: ta.closest('.messages')!.getBoundingClientRect().width
      };
    });
    // The whole text fits without an inner scrollbar, spanning many lines…
    expect(m.scroll).toBeLessThanOrEqual(m.height + 1);
    expect(m.lines).toBeGreaterThan(5);
    // …and the box isn't shrunk to a narrow strip.
    expect(m.width).toBeGreaterThan(m.pane * 0.5);
    await mainWindow.screenshot({ path: test.info().outputPath('long-edit.png') });

    // Bubbles layout shrink-wraps the user bubble; the editor must still open wide.
    await mainWindow.evaluate(() => document.documentElement.setAttribute('data-chat-layout', 'bubbles'));
    await mainWindow.waitForTimeout(100); // let the resize observer re-fit
    const bw = await editor.evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      pane: el.closest('.messages')!.getBoundingClientRect().width,
      height: el.clientHeight,
      scroll: el.scrollHeight
    }));
    expect(bw.width).toBeGreaterThan(bw.pane * 0.5);
    expect(bw.scroll).toBeLessThanOrEqual(bw.height + 1);
    await mainWindow.screenshot({ path: test.info().outputPath('long-edit-bubbles.png') });
  });

  test('retries an assistant reply without duplicating the turn', async ({ mainWindow }) => {
    test.setTimeout(180_000);
    await send(mainWindow, 'Reply with exactly the single word OKAY and nothing else.');
    await waitForReply(mainWindow, /okay/i);

    const assistant = mainWindow.locator('.message-assistant:not(.activity-row)').last();
    await assistant.hover();
    await assistant.getByLabel('Retry — regenerate this reply').click();

    // Retry truncates the turn and re-sends the SAME prompt, so after it settles
    // there is still exactly one user bubble and one assistant reply (no dup).
    await waitForReply(mainWindow, /okay/i);
    await expect(mainWindow.locator('.message-user')).toHaveCount(1);
    await expect(mainWindow.locator('.message-assistant:not(.activity-row)')).toHaveCount(1);
  });

  test('forks the conversation into a new chat from a turn', async ({ mainWindow }) => {
    test.setTimeout(120_000);
    await send(mainWindow, 'Reply with exactly the single word BLUE and nothing else.');
    await waitForReply(mainWindow, /blue/i);

    // One chat row exists for the conversation we just started (chats live
    // under the Chats tab now — the Inbox is mail).
    await mainWindow.locator('.chats-modes').getByRole('button', { name: 'Chats', exact: true }).click();
    await expect(mainWindow.locator('.chat-row')).toHaveCount(1);

    const userMsg = mainWindow.locator('.message-user').last();
    await userMsg.hover();
    await userMsg.getByLabel('Fork into a new chat from here').click();

    // Fork branches into a new chat that opens with the history up to this turn
    // replayed (the BLUE exchange). The new chat is written lazily — it only joins
    // the sidebar list once a turn runs in it — so we assert on the replayed
    // history, not on a row count. The original chat is left untouched.
    await expect(mainWindow.locator('.messages')).toContainText('BLUE');
    await expect(mainWindow.locator('.message-user')).toHaveCount(1);
    await expect(mainWindow.locator('.chat-row')).toHaveCount(1);
  });

  test('delete-from-here arms on first click and truncates on the second', async ({ mainWindow }) => {
    test.setTimeout(180_000);
    await send(mainWindow, 'Reply with exactly the single word ALPHA and nothing else.');
    await waitForReply(mainWindow, /alpha/i);
    await send(mainWindow, 'Reply with exactly the single word BETA and nothing else.');
    await waitForReply(mainWindow, /beta/i);

    const secondUser = mainWindow.locator('.message-user').last();
    await secondUser.hover();
    await secondUser.getByLabel('Delete from here').click();

    // First click only arms the delete (changed tooltip / red danger state) —
    // nothing is removed yet.
    await expect(
      secondUser.getByLabel('Click again to delete this turn and everything after it')
    ).toBeVisible();
    await expect(mainWindow.locator('.messages')).toContainText('BETA');

    // Second click truncates the second turn and everything after it; the first
    // turn survives.
    await secondUser.getByLabel('Click again to delete this turn and everything after it').click();
    await expect(mainWindow.locator('.messages')).not.toContainText('BETA');
    await expect(mainWindow.locator('.messages')).toContainText('ALPHA');
    await expect(mainWindow.locator('.message-user')).toHaveCount(1);
  });
});
