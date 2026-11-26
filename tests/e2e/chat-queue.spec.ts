// Sending while a reply runs (server/chat-queue.ts + session/chatQueue.ts):
// Enter queues the message above the composer and it goes out as the next turn
// when the reply ends; the row's steer button (or ⌘Enter) hands it to the
// running reply instead; Stop puts what waited back into the composer. Typed
// and clicked through the visible composer, against the scripted FakeBackend
// ([e2e:slow] ≈ 3 s turns, [e2e:hang] until stopped, a steer "read" 500 ms on).
import { test, expect } from './electron';
import type { Page } from '@playwright/test';

const composerOf = (win: Page) => win.getByPlaceholder('Ask Stem…');
const replies = (win: Page) => win.locator('.message-assistant:not(.activity-row) .message-body');

async function send(win: Page, text: string, key = 'Enter'): Promise<void> {
  const composer = composerOf(win);
  await composer.click();
  await composer.fill(text);
  await composer.press(key);
}

/** Start a slow (or hanging) reply and wait until the chat has its thread. */
async function startRunning(win: Page, text: string): Promise<void> {
  await send(win, text);
  await expect(win.getByTitle('Stop', { exact: false }).first()).toBeVisible();
  await expect(replies(win).last()).toContainText('Echo:');
}

test('a message sent while the reply runs waits, then goes out as the next turn', async ({ mainWindow: win }) => {
  await startRunning(win, '[e2e:slow] tell me a long story');

  // Typing while it answers: Send shows beside Stop, Enter queues.
  await composerOf(win).fill('and then a short one');
  await expect(win.getByRole('button', { name: 'Queue message' })).toBeVisible();
  await composerOf(win).press('Enter');
  await expect(composerOf(win)).toHaveValue('');
  const row = win.locator('.queued-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('and then a short one');
  // Nothing was sent yet: still one user message.
  await expect(win.locator('.message-user')).toHaveCount(1);

  // The reply ends; the queued message is sent as the next turn and streams.
  await expect(row).toHaveCount(0, { timeout: 15_000 });
  await expect(win.locator('.message-user')).toHaveCount(2);
  await expect(win.locator('.message-user').last()).toContainText('and then a short one');
  await expect(replies(win).last()).toContainText('Echo: and then a short one');
  await expect(win.getByTitle('Stop')).toHaveCount(0);
});

test('a queued message can be edited, and steered into the running reply', async ({ mainWindow: win }) => {
  await startRunning(win, '[e2e:slow] research this for a while');

  await send(win, 'also check pricess');
  const row = win.locator('.queued-row');
  await expect(row).toContainText('also check pricess');

  // Fix the typo in place.
  await row.getByRole('button', { name: 'Edit queued message' }).click();
  const edit = row.getByRole('textbox', { name: 'Edit queued message' });
  await edit.fill('also check prices');
  await edit.press('Enter');
  await expect(row).toContainText('also check prices');
  await expect(row).not.toContainText('pricess');

  // Steer it: the row waits for the model, then the message shows in the reply.
  await row.getByRole('button', { name: 'Send into the running reply now' }).click();
  await expect(win.locator('.message-user .message-steered')).toBeVisible();
  await expect(row).toHaveCount(0);
  const steered = win.locator('.message-user', { has: win.locator('.message-steered') });
  await expect(steered).toContainText('also check prices');

  // It was read by the running turn, so no extra turn follows it, and the
  // saved transcript marks it the same way.
  await expect(win.getByTitle('Stop')).toHaveCount(0, { timeout: 15_000 });
  await expect(win.locator('.message-user')).toHaveCount(2);
  await expect(steered.locator('.message-steered')).toBeVisible();
});

test('⌘Enter while the reply runs steers the message straight in', async ({ mainWindow: win }) => {
  await startRunning(win, '[e2e:slow] keep going');
  await send(win, 'one more thing', 'ControlOrMeta+Enter');
  await expect(win.locator('.message-user', { has: win.locator('.message-steered') })).toContainText('one more thing');
  await expect(win.locator('.queued-row')).toHaveCount(0);
});

test('Stop puts queued messages back into the composer instead of sending them', async ({ mainWindow: win }) => {
  await startRunning(win, '[e2e:hang] wait for me');

  await send(win, 'first follow-up');
  await send(win, 'second follow-up');
  await expect(win.locator('.queued-row')).toHaveCount(2);

  await win.getByRole('button', { name: 'Stop' }).click();
  await expect(win.locator('.queued-row')).toHaveCount(0);
  await expect(composerOf(win)).toHaveValue('first follow-up\n\nsecond follow-up');
  await expect(win.getByTitle('Stop')).toHaveCount(0);
  // Held, not sent: still only the one user message.
  await expect(win.locator('.message-user')).toHaveCount(1);

  // Sending it now works as an ordinary send.
  await composerOf(win).press('Enter');
  await expect(replies(win).last()).toContainText('Echo: first follow-up');
  await expect(win.locator('.message-user')).toHaveCount(2);
});
