// Visual matrix, area "chat": the chat surface and everything reached from it
// (composer menus, failed turns, the chat list with folders, search and the
// archive, the mail Inbox and compose, share dialog and share page, activity
// panel, approval card, release notes, shortcut hints), each captured in Light
// and Dark at every size in SIZES with a check that the state is really on
// screen. Fixtures are made through the visible UI against the fake backend in
// a throwaway profile; see tests/e2e/visual-kit.ts for what is measured.
//
//   STEM_E2E_SKIP_BUILD=1 STEM_VISUAL_MATRIX_DIR=/tmp/stem-visual-matrix STEM_VISUAL_MATRIX_TAG=round3 \
//     npx playwright test tests/e2e/visual-chat.spec.ts --output=/tmp/stem-visual-matrix/pw-chat
import { createServer, type Server } from 'node:http';
import { writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { closeApp, launchApp, mainWindowOf } from './electron';
import { MATRIX_DIR, SIZES, VisualKit, resizeMain, setTheme, tabWalk, zoomMain } from './visual-kit';
import { keyFragment, sealShare } from '../../src/server/share/seal';
import type { SharePreview } from '../../src/shared/share';

test.skip(!MATRIX_DIR, 'set STEM_VISUAL_MATRIX_DIR to run the visual matrix');

const ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const VIEWER = join(ROOT, 'dist', 'share');
const SHARE_ID = 'AAAAAAAAAAAAAAAAAAAAAA';

// Markers after the first three words, so the fake's "About <three words>"
// subject reads like a person's chat title.
const RICH = [
  'Garden plan for spring [e2e:tools] [e2e:sources]',
  '',
  '| Bed | Crop | Sow |',
  '|---|---|---|',
  '| A | Tomatoes | April |',
  '| B | Beans | May |',
  '',
  '```ts',
  'const beds = 2;',
  '```',
  '',
  '- water daily',
  '- **mulch** in June',
  '',
  '<Chart type="line" title="Harvest by month" unit="kg">',
  '```json',
  '[{"month":"Jun","tomatoes":4,"beans":2},{"month":"Jul","tomatoes":9,"beans":6},{"month":"Aug","tomatoes":12,"beans":5}]',
  '```',
  '</Chart>'
].join('\n');

// Playwright colours its messages; the run log wants them plain.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

const LONG_TITLE = 'Quarterly renovation budget for the old farmhouse kitchen and the leaking bathroom';

const reply = (win: Page) => win.locator('.message-assistant:not(.activity-row) .message-body').last();
/** The chat list's Inbox/Chats switch, bringing the side panel back to the list first. */
const tab = (win: Page, name: 'Inbox' | 'Chats') => ({
  click: async () => {
    if (!(await win.locator('.chats-modes').isVisible())) {
      await win.locator('.insp-seg').getByRole('button', { name: /^Chats/ }).click();
    }
    // The Inbox button carries its unread count ("Inbox 1").
    await win.locator('.chats-modes').getByRole('button', { name: new RegExp(`^${name}`) }).click();
  }
});
const chatRow = (win: Page, text: string) => win.locator('.chat-row').filter({ hasText: text });
const archivedToggle = (win: Page) => win.getByRole('button', { name: /^Archived \(\d+\)$/ });

async function send(win: Page, text: string, expectEcho: string | RegExp): Promise<void> {
  const composer = win.getByPlaceholder('Ask Stem…');
  await composer.click();
  await composer.fill(text);
  await composer.press('Enter');
  await expect(reply(win)).toContainText(expectEcho, { timeout: 20_000 });
  await expect(win.getByTitle('Stop')).toHaveCount(0, { timeout: 20_000 });
}

async function newChat(win: Page): Promise<void> {
  await win.keyboard.press('ControlOrMeta+n');
  await expect(win.locator('.message-user')).toHaveCount(0);
}

async function openChat(win: Page, text: string): Promise<void> {
  await tab(win, 'Chats').click();
  const row = chatRow(win, text).first();
  if ((await row.count()) === 0 && (await archivedToggle(win).count()) > 0) await archivedToggle(win).click();
  await row.click();
}

async function escapeUntil(win: Page, gone: Locator): Promise<void> {
  for (let i = 0; i < 3 && (await gone.count()) > 0 && (await gone.first().isVisible()); i++) {
    await win.keyboard.press('Escape');
    await win.waitForTimeout(150);
  }
  await expect(gone).toBeHidden();
}

/** The share page and one share's blob, as Caddy and the relay serve them (CSP left out). */
async function serveViewer(blob: Buffer): Promise<{ server: Server; origin: string }> {
  const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2'
  };
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (path === `/v1/shares/${SHARE_ID}`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': blob.length });
        res.end(blob);
        return;
      }
      const file = path.startsWith('/s/') ? 'index.html' : normalize(path).replace(/^[/\\]+/, '');
      try {
        const body = await readFile(join(VIEWER, file));
        res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
        res.end(body);
      } catch {
        res.writeHead(404).end();
      }
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  return { server, origin: `http://127.0.0.1:${addr.port}` };
}

/** Where focus is, and whether it sits inside `scope`. */
function focusInfo(win: Page, scope: string): Promise<{ name: string; inside: boolean }> {
  return win.evaluate((sel) => {
    const el = document.activeElement as HTMLElement | null;
    const name = el
      ? (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.tagName).trim().slice(0, 40)
      : '(none)';
    return { name, inside: !!el && !!el.closest(sel) };
  }, scope);
}

test('visual matrix: chat', async () => {
  test.setTimeout(900_000);
  const kit = new VisualKit('chat');
  const launched = await launchApp({
    real: false,
    seedSettings: {
      onboarding: { completed: true },
      releaseNotes: { showOnUpdate: false, lastSeenVersion: null },
      exec: { enabled: true, approvalMode: 'manual', judgeModel: null, allowlist: [] }
    }
  });
  const app: ElectronApplication = launched.app;
  try {
    const win = await mainWindowOf(app);
    await win.waitForLoadState('domcontentloaded');
    // A missed target fails in seconds, not the 30 s default, so one miss can't eat the run.
    win.setDefaultTimeout(8_000);
    /** kit.step, with the full error in the run log (the kit keeps only its first line). */
    const step = (name: string, fn: () => Promise<void>) =>
      kit.step(name, async () => {
        try {
          await fn();
        } catch (e) {
          console.log(`[${kit.size} ${name}] ${String(e).replace(ANSI, '').slice(0, 700)}`);
          throw e;
        }
      });
    const logged = (name: string, check: () => Promise<void>) => async () => {
      try {
        await check();
      } catch (e) {
        console.log(`[${kit.size} ${name} check] ${String(e).replace(ANSI, '').slice(0, 700)}`);
        throw e;
      }
    };
    await expect(win.getByPlaceholder('Ask Stem…')).toBeVisible({ timeout: 20_000 });
    const [w0, h0] = SIZES[0]!;
    await resizeMain(app, w0, h0);
    kit.setSize(w0, h0);

    /** One state at every size: enter it (a throw is a problem), then capture with its check. */
    const matrix = async (state: string, enter: () => Promise<void>, check: () => Promise<void>) => {
      for (const [w, h] of SIZES) {
        await resizeMain(app, w, h);
        kit.setSize(w, h);
        await win.waitForTimeout(350);
        await step(state, enter);
        await win.waitForTimeout(200);
        await kit.capture(win, state, logged(state, check));
      }
    };

    // ---------------------------------------------------------------- empty
    await step('setup-new-chat', () => newChat(win));
    await matrix(
      'empty-new-chat',
      async () => {
        if ((await win.locator('.message-user').count()) > 0) await newChat(win);
      },
      async () => {
        await expect(win.getByPlaceholder('Ask Stem…')).toBeVisible();
        await expect(win.locator('.message-user')).toHaveCount(0);
        await expect(win.locator('.empty-tip')).toBeVisible();
      }
    );

    // --------------------------------------------- fixtures through the UI
    await step('setup-rich-chat', async () => {
      await send(win, RICH, 'Echo: Garden plan for spring');
      await expect(reply(win).locator('.chart svg')).toBeVisible({ timeout: 15_000 });
    });
    await step('setup-failed-chat', async () => {
      await newChat(win);
      const composer = win.getByPlaceholder('Ask Stem…');
      await composer.fill('Order the seed catalogue\n[e2e:fail]');
      await composer.press('Enter');
      await expect(win.locator('.message-system')).toContainText('E2E scripted failure', { timeout: 15_000 });
    });
    await step('setup-renovation-chat', async () => {
      await newChat(win);
      await send(win, 'Kitchen renovation quotes from three builders', 'Echo: Kitchen renovation');
    });
    await step('setup-old-chat', async () => {
      await newChat(win);
      await send(win, 'Old holiday packing list', 'Echo: Old holiday');
    });
    await step('setup-long-title', async () => {
      await tab(win, 'Chats').click();
      const row = chatRow(win, 'Kitchen renovation').first();
      await expect(row).toBeVisible({ timeout: 10_000 });
      await row.click({ button: 'right' });
      await win.locator('.ctx-menu').getByRole('button', { name: 'Rename', exact: true }).click();
      const input = win.locator('.chat-row input');
      await expect(input).toBeVisible();
      await input.fill(LONG_TITLE);
      await input.press('Enter');
      await expect(chatRow(win, LONG_TITLE)).toBeVisible();
    });

    // ------------------------------------------------------ populated chat
    const rich = reply(win);
    const richChecks = async () => {
      await expect(win.locator('.message-user').first()).toContainText('Garden plan for spring');
      await expect(rich.locator('table')).toBeVisible();
      await expect(rich.locator('pre code').first()).toBeAttached();
      await expect(rich.locator('li').first()).toBeAttached();
      await expect(rich.locator('.chart svg')).toBeAttached();
    };
    await matrix(
      'populated-top',
      async () => {
        await openChat(win, 'Garden plan');
        await win.locator('.message-user').first().scrollIntoViewIfNeeded();
      },
      async () => {
        await richChecks();
        const tools = win.locator('.activity-rows-summary:not(.sources-summary)');
        await expect(tools).toBeVisible();
        await expect(tools).toHaveText(/Used 2 tools/);
        await expect(rich.locator('table')).toBeInViewport();
      }
    );
    await matrix(
      'populated-chart-sources',
      async () => {
        await openChat(win, 'Garden plan');
        const sources = win.locator('.sources-summary').last();
        const cards = win.locator('.source-card');
        if ((await cards.count()) === 0) await sources.click();
        await win.locator('.sources').last().scrollIntoViewIfNeeded();
      },
      async () => {
        await richChecks();
        await expect(rich.locator('.chart svg')).toBeInViewport();
        await expect(win.locator('.sources-summary').last()).toContainText('Sources (2)');
        await expect(win.locator('.source-card')).toHaveCount(2);
        await expect(win.locator('.source-card').first()).toBeInViewport();
      }
    );

    // --------------------------------------------------- composer menus
    const pickerPop = win.locator('.mp-pop');
    await matrix(
      'model-picker-open',
      async () => {
        await openChat(win, 'Garden plan');
        if (!(await pickerPop.isVisible())) await win.getByRole('button', { name: 'Model for this chat' }).click();
      },
      async () => {
        await expect(pickerPop).toBeVisible();
        await expect(pickerPop.getByRole('option').first()).toBeVisible();
        await expect(pickerPop.getByPlaceholder('Filter models…')).toBeFocused();
      }
    );
    await step('close-model-picker', () => escapeUntil(win, pickerPop));

    const slash = win.getByRole('listbox', { name: 'Commands' });
    await matrix(
      'slash-menu-open',
      async () => {
        if (await slash.isVisible()) return;
        const composer = win.getByPlaceholder('Ask Stem…');
        await composer.click();
        await composer.fill('');
        await composer.pressSequentially('/');
      },
      async () => {
        await expect(slash).toBeVisible();
        await expect(slash.getByRole('option').first()).toBeVisible();
        expect(await slash.getByRole('option').count()).toBeGreaterThanOrEqual(4);
      }
    );
    await step('close-slash-menu', async () => {
      await win.getByPlaceholder('Ask Stem…').press('Escape');
      await expect(slash).toBeHidden();
      await win.getByPlaceholder('Ask Stem…').fill('');
    });

    // ---------------------------------------------------------- failed turn
    await matrix(
      'failed-turn-retry',
      async () => {
        await openChat(win, 'Order the seed');
        await win.locator('.message-system').last().hover();
      },
      async () => {
        const sys = win.locator('.message-system').last();
        await expect(sys).toContainText('E2E scripted failure');
        await expect(sys.getByRole('button', { name: /^Retry/ })).toBeVisible();
      }
    );

    // ---------------------------------------------------------- chat list
    await matrix(
      'list-long-title',
      async () => {
        await openChat(win, LONG_TITLE);
      },
      async () => {
        const row = chatRow(win, LONG_TITLE);
        await expect(row).toBeVisible();
        await expect(row).toHaveClass(/selected/);
        await expect(win.locator('.message-user').first()).toContainText('Kitchen renovation quotes');
        expect(LONG_TITLE.length).toBeGreaterThanOrEqual(60);
      }
    );

    const searchBox = win.getByPlaceholder('Search chats…');
    await matrix(
      'search-results',
      async () => {
        await tab(win, 'Chats').click();
        if (!(await searchBox.isVisible())) await win.getByTitle(/^Search chats/).click();
        if ((await win.locator('.chat-row.search-result').count()) === 0) {
          await searchBox.fill('garden');
          await searchBox.press('Enter');
        }
      },
      async () => {
        await expect(searchBox).toHaveValue('garden');
        await expect(win.locator('.chat-row.search-result').first()).toBeVisible({ timeout: 10_000 });
        await expect(win.locator('.chat-row.search-result').first()).toContainText(/garden/i);
      }
    );
    await step('close-search', async () => {
      await searchBox.press('Escape');
      await expect(searchBox).toBeHidden();
    });

    // Folder, then the chat moved into it, through the dialog and the row menu.
    await step('setup-folder', async () => {
      await tab(win, 'Chats').click();
      await win.getByTitle('New folder', { exact: true }).click();
      const dialog = win.getByRole('dialog', { name: 'New folder' });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Folder name').fill('Home projects');
      await dialog.getByLabel('Folder name').press('Enter');
      await expect(dialog).toBeHidden();
      await expect(win.locator('.group-row').filter({ hasText: 'Home projects' })).toBeVisible();
      await chatRow(win, LONG_TITLE).first().click({ button: 'right' });
      await win.locator('.ctx-menu').getByRole('button', { name: 'Home projects', exact: true }).click();
      await expect(win.locator('.ctx-menu')).toHaveCount(0);
    });
    const folderRow = win.locator('.group-row:not(.chat-row)').filter({ hasText: 'Home projects' });
    await matrix(
      'folder-with-chat',
      async () => {
        await tab(win, 'Chats').click();
        if (!(await chatRow(win, LONG_TITLE).isVisible())) await folderRow.first().click();
      },
      async () => {
        await expect(folderRow.first()).toBeVisible();
        await expect(chatRow(win, LONG_TITLE)).toBeVisible();
        const inFolder = await win.evaluate(async (title) => {
          const stem = (
            window as unknown as {
              stem: { listChats(): Promise<{ folders: { id: string; name: string }[]; chats: { title: string; subject?: string; folderId?: string | null }[] }> };
            }
          ).stem;
          const { folders, chats } = await stem.listChats();
          const f = folders.find((x) => x.name === 'Home projects');
          const c = chats.find((x) => (x.subject ?? x.title) === title || x.title === title);
          return !!f && !!c && c.folderId === f.id;
        }, LONG_TITLE);
        expect(inFolder, 'the long-titled chat is stored in Home projects').toBe(true);
      }
    );

    // Archive by the row menu, find it under Archived, reopen it.
    await step('setup-archive', async () => {
      await tab(win, 'Chats').click();
      await chatRow(win, 'Old holiday').first().click({ button: 'right' });
      await win.locator('.ctx-menu').getByRole('button', { name: /^Archive/ }).click();
      await expect(archivedToggle(win)).toHaveText('Archived (1)');
      await expect(win.locator('.chats-group .chat-row').filter({ hasText: 'Old holiday' })).toHaveCount(0);
    });
    await matrix(
      'archive-section-open',
      async () => {
        await tab(win, 'Chats').click();
        if (!(await chatRow(win, 'Old holiday').isVisible())) await archivedToggle(win).click();
        await chatRow(win, 'Old holiday').scrollIntoViewIfNeeded();
      },
      async () => {
        await expect(archivedToggle(win)).toHaveText('Archived (1)');
        await expect(chatRow(win, 'Old holiday')).toBeVisible();
      }
    );
    await matrix(
      'archived-chat-reopened',
      async () => {
        await tab(win, 'Chats').click();
        if (!(await chatRow(win, 'Old holiday').isVisible())) await archivedToggle(win).click();
        await chatRow(win, 'Old holiday').click();
      },
      async () => {
        await expect(chatRow(win, 'Old holiday')).toHaveClass(/selected/);
        await expect(win.locator('.message-user').first()).toContainText('Old holiday packing list');
        await expect(reply(win)).toContainText('Echo: Old holiday packing list');
      }
    );

    // ------------------------------------------------------------------ mail
    await step('setup-mail', async () => {
      await tab(win, 'Inbox').click();
      await win.getByTitle('New mail', { exact: true }).click();
      await win.getByPlaceholder(/Stem names it/).fill('Seed order for spring');
      await win.getByPlaceholder(/Write the task/).fill('Find three suppliers for heirloom tomato seeds and compare shipping.');
      await win.getByRole('button', { name: /^Send/ }).click();
      await expect(win.locator('.mail-row').filter({ hasText: 'Seed order' })).toBeVisible({ timeout: 20_000 });
    });
    const mailRow = win.locator('.mail-row').filter({ hasText: 'Seed order' });
    await matrix(
      'inbox-mail-open',
      async () => {
        await tab(win, 'Inbox').click();
        if (!(await win.locator('.mail-view').isVisible())) await mailRow.click();
      },
      async () => {
        await expect(mailRow).toBeVisible();
        await expect(win.locator('.mail-view')).toBeVisible();
        await expect(win.locator('.mail-view .mail-item').filter({ hasText: 'Echo: Find three suppliers' })).toBeVisible();
      }
    );
    await matrix(
      'mail-compose',
      async () => {
        await tab(win, 'Inbox').click();
        if (!(await win.getByPlaceholder(/Write the task/).isVisible())) await win.getByTitle('New mail', { exact: true }).click();
      },
      async () => {
        await expect(win.getByPlaceholder(/Stem names it/)).toBeVisible();
        await expect(win.getByPlaceholder(/Write the task/)).toBeVisible();
        await expect(win.getByRole('button', { name: /^Send/ })).toBeVisible();
      }
    );

    // -------------------------------------------------------- share dialog
    const share = win.getByRole('dialog', { name: 'Share as a link' });
    const openShare = async () => {
      if (await share.isVisible()) return;
      await openChat(win, 'Garden plan');
      const answer = win.locator('.message-assistant:not(.activity-row)').last();
      await answer.hover();
      await answer.getByLabel('Share this answer as a link').click();
      await expect(share).toBeVisible();
    };
    await matrix('share-dialog', openShare, async () => {
      await expect(share).toBeVisible();
      await expect(share.getByRole('radio', { name: 'Question and answer' })).toHaveAttribute('aria-checked', 'true');
      await expect(share.locator('.share-preview')).toContainText('Garden plan');
      await expect(share).toContainText('Sharing needs a verified email address');
    });
    await matrix(
      'share-dialog-invalid',
      async () => {
        await openShare();
        await share.getByRole('radio', { name: 'Only people I choose' }).click();
        await share.getByLabel('Email addresses').fill('martin@gmail.com, nope');
      },
      async () => {
        await expect(share).toContainText('Not an email address: nope');
        await expect(share.getByRole('button', { name: 'Create link' })).toBeDisabled();
      }
    );

    // Keyboard: open Share from its button with the keyboard, walk, Escape, focus back.
    await step('keyboard-share', async () => {
      await resizeMain(app, w0, h0);
      kit.setSize(w0, h0);
      if (await share.isVisible()) await share.getByRole('button', { name: 'Cancel' }).click();
      await expect(share).toBeHidden();
      await openChat(win, 'Garden plan');
      const answer = win.locator('.message-assistant:not(.activity-row)').last();
      await answer.hover();
      const opener = answer.getByLabel('Share this answer as a link');
      await opener.focus();
      await win.keyboard.press('Enter');
      await expect(share).toBeVisible();
      const walk: { name: string; visible: boolean; inside: boolean }[] = [];
      for (const shift of [false, true]) {
        for (let i = 0; i < 10; i++) {
          const [stop] = await tabWalk(win, 1, shift);
          const { inside } = await focusInfo(win, '[role=dialog][aria-label="Share as a link"]');
          walk.push({ ...stop!, inside, ...(shift ? { shift: true } : {}) });
          if (!stop!.visible) kit.problems.push(`keyboard share dialog: no visible focus on "${stop!.name}" (${stop!.tag})`);
          if (!inside) kit.problems.push(`keyboard share dialog: Tab left the dialog to "${stop!.name}"`);
        }
      }
      await win.keyboard.press('Escape');
      const closed = await share.isHidden();
      const after = await win.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return { label: el?.getAttribute('aria-label') ?? null, tag: el?.tagName ?? null };
      });
      kit.notes.keyboardShare = { walk, closedOnEscape: closed, focusAfter: after };
      if (!closed) kit.problems.push('keyboard share dialog: Escape did not close it');
      if (after.label !== 'Share this answer as a link')
        kit.problems.push(`keyboard share dialog: focus did not return to the Share button (now ${after.tag} "${after.label}")`);
      if (await share.isVisible()) await share.getByRole('button', { name: 'Cancel' }).click();
      await expect(share).toBeHidden();
    });

    // --------------------------------------------------------- share page
    await step('share-view-page', async () => {
      const preview = await win.evaluate(async () => {
        const stem = (
          window as unknown as {
            stem: {
              listChats(): Promise<{ chats: Array<{ threadId: string; title: string; subject?: string }> }>;
              previewShare(source: { kind: 'chat'; threadId: string }, opts: { scope: 'thread' }): Promise<SharePreview>;
            };
          }
        ).stem;
        const { chats } = await stem.listChats();
        const chat = chats.find((c) => /Garden plan/.test(`${c.subject ?? ''} ${c.title}`));
        if (!chat) throw new Error('no Garden plan chat to share');
        return stem.previewShare({ kind: 'chat', threadId: chat.threadId }, { scope: 'thread' });
      });
      const { blob, key } = sealShare(JSON.stringify(preview.snapshot));
      const { server, origin } = await serveViewer(blob);
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width: w0, height: h0 } });
        await page.goto(`${origin}/s/${SHARE_ID}#${keyFragment(key)}`);
        for (const [w, h] of SIZES) {
          await page.setViewportSize({ width: w, height: h });
          kit.setSize(w, h);
          await page.waitForTimeout(250);
          await kit.capture(page, 'share-view-page', async () => {
            const shared = page.locator('.share-view .message-assistant').last();
            await expect(shared).toBeVisible({ timeout: 10_000 });
            await expect(shared.locator('table')).toBeVisible();
            await expect(shared.locator('.chart svg')).toBeAttached();
            await expect(shared.locator('.sources-summary')).toContainText('Sources (2)');
          });
        }
      } finally {
        await browser.close();
        server.close();
      }
    });

    // ---------------------------------------------------------- activity
    const activity = win.getByRole('dialog', { name: 'Background activity' });
    await matrix(
      'activity-panel',
      async () => {
        // The indicator pulses while the embedding model loads (never "stable" for a
        // mouse click), so open it the keyboard way: focus it and press Enter.
        if (!(await activity.isVisible())) {
          await win.getByRole('button', { name: 'Background activity' }).focus();
          await win.keyboard.press('Enter');
        }
      },
      async () => {
        await expect(activity).toBeVisible();
        const rows = await activity.locator('.activity-row').count();
        if (rows === 0) await expect(activity.getByText('Nothing has run yet', { exact: false })).toBeVisible();
      }
    );
    await step('close-activity', () => escapeUntil(win, activity));

    // ---------------------------------------------------- shortcut hints
    await matrix(
      'shortcut-hints',
      async () => {
        await openChat(win, 'Garden plan');
        await win.locator('.conversation').click({ position: { x: 5, y: 5 } }).catch(() => {});
        await win.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control');
        await win.waitForTimeout(1500);
      },
      async () => {
        await expect(win.locator('.sc-hint').first()).toBeVisible();
        expect(await win.locator('.sc-hint').count()).toBeGreaterThanOrEqual(3);
        await expect(win.locator('.chat-row-kbd').first()).toBeVisible();
      }
    );
    await win.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control');

    // ------------------------------------------------------ release notes
    const notes = win.getByRole('dialog', { name: 'Release notes' });
    const openNotes = async () => {
      if (await notes.isVisible()) return;
      await win.getByRole('button', { name: 'Settings', exact: true }).click();
      await win.getByRole('button', { name: 'App', exact: true }).click();
      await win.getByRole('button', { name: 'View release notes' }).click();
      await expect(notes).toBeVisible();
    };
    await matrix('release-notes', openNotes, async () => {
      await expect(notes).toBeVisible();
      await expect(notes.locator('.release-notes-section').first()).toBeVisible();
      expect(await notes.locator('.release-notes-section').count()).toBeGreaterThan(1);
    });

    // Keyboard: open from its button by keyboard, walk both ways, Escape, focus back.
    await step('keyboard-release-notes', async () => {
      await resizeMain(app, w0, h0);
      kit.setSize(w0, h0);
      await escapeUntil(win, notes);
      const opener = win.getByRole('button', { name: 'View release notes' });
      await opener.focus();
      await win.keyboard.press('Enter');
      await expect(notes).toBeVisible();
      const start = await focusInfo(win, '[role=dialog][aria-label="Release notes"]');
      const walk: { name: string; visible: boolean; inside: boolean }[] = [];
      for (const shift of [false, true]) {
        for (let i = 0; i < 6; i++) {
          const [stop] = await tabWalk(win, 1, shift);
          const { inside } = await focusInfo(win, '[role=dialog][aria-label="Release notes"]');
          walk.push({ ...stop!, inside, ...(shift ? { shift: true } : {}) });
          if (!stop!.visible) kit.problems.push(`keyboard release notes: no visible focus on "${stop!.name}" (${stop!.tag})`);
          if (!inside) kit.problems.push(`keyboard release notes: Tab left the dialog to "${stop!.name}"`);
        }
      }
      await win.keyboard.press('Escape');
      const closed = await notes.isHidden();
      const after = await win.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return el ? (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 50) : null;
      });
      kit.notes.keyboardReleaseNotes = { focusOnOpen: start, walk, closedOnEscape: closed, focusAfter: after };
      if (!start.inside) kit.problems.push(`keyboard release notes: focus did not move into the dialog on open (on "${start.name}")`);
      if (!closed) kit.problems.push('keyboard release notes: Escape did not close it');
      if (after !== 'View release notes')
        kit.problems.push(`keyboard release notes: focus did not return to "View release notes" (now "${after}")`);
      await escapeUntil(win, notes);
    });

    // ------------------------------------------------------------- zoom
    await step('zoom-pass', async () => {
      const [zw, zh] = SIZES.find(([w]) => w === 1000) ?? SIZES[1]!;
      await resizeMain(app, zw, zh);
      kit.setSize(zw, zh);
      await zoomMain(app, 1.25);
      kit.zoom = 1.25;
      // Playwright's page screenshot under a zoom factor sizes the shot from the
      // zoomed CSS viewport and crops the right of the window, so each zoomed
      // state also gets the window as Electron paints it: *-zoom125-<theme>-window.png.
      const windowShot = async (state: string) => {
        for (const theme of ['light', 'dark']) {
          await setTheme(win, theme);
          const png = await app.evaluate(async ({ BrowserWindow }) => {
            const b = BrowserWindow.getAllWindows().find((x) => !/quickchat|hud/.test(x.webContents.getURL()))!;
            return (await b.webContents.capturePage()).toPNG().toString('base64');
          });
          writeFileSync(join(kit.out, kit.size, `chat-${state}-zoom125-${theme}-window.png`), Buffer.from(png, 'base64'));
        }
        await setTheme(win, 'light');
      };
      try {
        await openChat(win, 'Garden plan');
        await win.waitForTimeout(300);
        await kit.capture(win, 'populated-top', async () => {
          await richChecks();
          await expect(rich.locator('table')).toBeVisible();
        });
        await windowShot('populated-top');
        await tab(win, 'Inbox').click();
        await mailRow.click();
        await kit.capture(win, 'inbox-mail-open', async () => {
          await expect(mailRow).toBeVisible();
          await expect(win.locator('.mail-view .mail-item').filter({ hasText: 'Echo: Find three suppliers' })).toBeVisible();
        });
        await windowShot('inbox-mail-open');
      } finally {
        await zoomMain(app, 1);
        kit.zoom = 1;
      }
    });

    // --------------------------------------------- approval card (last)
    // Last because a pending ask puts a notice bar over every other chat.
    await step('setup-approval', async () => {
      await resizeMain(app, w0, h0);
      kit.setSize(w0, h0);
      await tab(win, 'Chats').click();
      await newChat(win);
      const composer = win.getByPlaceholder('Ask Stem…');
      await composer.fill('Tidy the downloads folder\n[e2e:exec]');
      await composer.press('Enter');
      await expect(win.locator('.chat-approval')).toBeVisible({ timeout: 20_000 });
    });
    await matrix(
      'approval-card',
      async () => {
        if (!(await win.locator('.chat-approval').isVisible())) await openChat(win, 'Tidy the downloads');
      },
      async () => {
        await expect(win.locator('.chat-approval')).toBeVisible();
        await expect(win.getByText('Run this command?')).toBeVisible();
        await expect(win.getByRole('button', { name: 'Allow once' })).toBeVisible();
      }
    );
    await step('answer-approval', async () => {
      await win.getByRole('button', { name: 'Allow once' }).click();
      await expect(win.locator('.chat-approval')).toHaveCount(0);
    });
  } finally {
    await closeApp(launched);
  }
  kit.finish();
});
