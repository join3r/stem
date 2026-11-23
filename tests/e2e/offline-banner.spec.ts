// "Stem can't reach its server" goes up when the server is gone, and only then.
//
// It used to go up whenever one request died in transport. On a slow uplink a
// mirrored folder's 12 MB manifest ran out its ten-minute deadline every round,
// so the banner came back every ten minutes while chats were answering fine.
// Here a slow link drops one in-flight request while the server is up — the
// banner must not appear — and then the network is really taken away, where it
// must.

import { expect, closeApp, launchApp, mainWindowOf, test, type LaunchedApp } from './electron';
import type { Page } from '@playwright/test';

async function send(win: Page, text: string): Promise<void> {
  const composer = win.getByPlaceholder('Ask Stem…');
  await composer.click();
  await composer.fill(text);
  await composer.press('Enter');
}

test.describe.configure({ mode: 'serial' });

test.describe('the offline banner', () => {
  let launched: LaunchedApp;
  let win: Page;

  test.beforeAll(async () => {
    launched = await launchApp({
      externalServer: true,
      seedSettings: {
        onboarding: { completed: true },
        releaseNotes: { showOnUpdate: false, lastSeenVersion: null }
      }
    });
    win = await mainWindowOf(launched.app);
    await expect(win.getByPlaceholder('Ask Stem…')).toBeVisible({ timeout: 30_000 });
  });

  test.afterAll(async () => {
    await closeApp(launched);
  });

  test('stays down when one request dies on a slow link but the server answers', async () => {
    // Watch the DOM for the banner the whole time, not just at the end: the old
    // failure was a banner that came and went.
    await win.evaluate(() => {
      const w = window as unknown as { __bannerSeen: boolean };
      w.__bannerSeen = false;
      new MutationObserver(() => {
        if (document.querySelector('.offline-banner')) w.__bannerSeen = true;
      }).observe(document.body, { childList: true, subtree: true });
    });

    launched.server!.setLatency(1_500);
    await win.getByTitle('New conversation').click();
    await send(win, 'first over a slow link');
    // The send is on the wire, held up by the latency: drop every socket under it.
    await new Promise((r) => setTimeout(r, 400));
    launched.server!.cutConnections();
    // Long enough for the old behaviour to show (the stream's reconnect alone
    // takes a few latency round trips), and for the probe to answer.
    await new Promise((r) => setTimeout(r, 8_000));
    launched.server!.setLatency(0);

    expect(await win.evaluate(() => (window as unknown as { __bannerSeen: boolean }).__bannerSeen)).toBe(false);
    await win.screenshot({ path: test.info().outputPath('slow-link-no-banner.png') });

    // And the app is plainly connected: the next message goes out and comes back.
    await send(win, 'still connected?');
    await expect(win.locator('.message-assistant:not(.activity-row) .message-body').last()).toContainText(
      'Echo: still connected?',
      { timeout: 30_000 }
    );
  });

  test('goes up when the server really cannot be reached, and comes down after', async () => {
    launched.server!.setReachable(false);
    await expect(win.locator('.offline-banner')).toBeVisible({ timeout: 40_000 });
    await win.screenshot({ path: test.info().outputPath('really-offline-banner.png') });
    launched.server!.setReachable(true);
    await expect(win.locator('.offline-banner')).toHaveCount(0, { timeout: 40_000 });
  });
});
