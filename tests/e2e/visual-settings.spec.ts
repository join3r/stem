// Visual matrix, area "settings": every Settings sub-tab at its top and its
// bottom, every disclosure group opened, one ⓘ popover per sub-tab, search
// followed to its row, a theme and a model-role change that survive a reopen,
// the Quick Chat overlay and status HUD, and the first-run wizard — each state
// asserted on screen, then captured in Light and Dark at every size in SIZES
// (see visual-kit.ts). Also walks the keyboard through Settings and times
// sub-tab switches and searches. Skipped unless STEM_VISUAL_MATRIX_DIR is set:
//
//   STEM_E2E_SKIP_BUILD=1 STEM_VISUAL_MATRIX_DIR=/tmp/stem-visual-matrix STEM_VISUAL_MATRIX_TAG=round3 \
//     npx playwright test tests/e2e/visual-settings.spec.ts --output=/tmp/stem-visual-matrix/pw-settings
//
// Failure paths use the fake backend's seams (src/server/ipc/auth.ts): a key
// containing "e2e-reject" is refused like a provider refuses a bad key, and a
// local-server address containing "e2e-unreachable" fails like a server that is
// not running. Each failure is captured, then recovered from through the UI.
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { closeApp, launchApp, mainWindowOf, type LaunchedApp } from './electron';
import { MATRIX_DIR, SIZES, VisualKit, resizeMain, scrollInspector, tabWalk } from './visual-kit';

test.skip(!MATRIX_DIR, 'set STEM_VISUAL_MATRIX_DIR to run the visual matrix');

type Sub = 'App' | 'Features' | 'Server' | 'Models';
const SUBS: Sub[] = ['App', 'Features', 'Server', 'Models'];

/** What each sub-tab starts and ends with, so a top/bottom shot can prove where it is. */
const TAB_SHAPE: Record<Sub, { first: string; last: string; lastRow: (w: Page) => Locator; tip: string }> = {
  App: {
    first: 'Appearance',
    last: 'About',
    lastRow: (w) => w.getByRole('button', { name: 'View release notes', exact: true }),
    tip: 'About themes'
  },
  Features: {
    first: 'Mail',
    last: 'Browser control',
    lastRow: (w) => w.getByRole('switch', { name: /control this .*browser/ }),
    tip: 'How command approval works'
  },
  Server: {
    first: 'Server',
    last: 'Devices',
    lastRow: (w) => w.getByRole('button', { name: 'Get a code', exact: true }),
    tip: 'About devices'
  },
  Models: {
    first: 'AI Providers',
    last: 'Web search',
    lastRow: (w) => w.locator('.role-group-head', { hasText: 'Backend' }),
    tip: 'About model roles'
  }
};

/** Disclosures that must exist (and be opened) per sub-tab; others found are opened too. */
const REQUIRED_DISCLOSURES: Record<Sub, string[]> = {
  App: ['Standing instructions', 'Extra instructions'],
  Features: ['Always allow', 'Never allow', 'About my setup', 'Always-allowed commands', 'Scratch files'],
  Server: [],
  Models: ['Judgment work', 'Quick tasks', 'Finding relevant facts', 'Backend', 'Show all backend keys']
};

/** Search query → the result row it must show → the place it must land. */
const SEARCHES: { q: string; hit: string; place: string; sub: Sub; key: 'Enter' | 'click' }[] = [
  { q: 'theme', hit: 'Theme', place: 'App › Appearance', sub: 'App', key: 'Enter' },
  { q: 'yolo', hit: 'Approval mode', place: 'Features › Commands', sub: 'Features', key: 'click' },
  { q: 'passphrase', hit: 'Move or back up this Stem', place: 'Server › Server', sub: 'Server', key: 'click' }
];

// A filled-in install, so the disclosures open onto real content rather than empty boxes.
const SEED = {
  onboarding: { completed: true },
  releaseNotes: { showOnUpdate: false, lastSeenVersion: null },
  customInstructions: {
    main: 'Reply briefly. Use plain Markdown. Prefer metric units and 24-hour times.',
    quickChat: 'One short paragraph unless I ask for more.'
  },
  exec: {
    enabled: true,
    approvalMode: 'assisted',
    judgeModel: null,
    judgeAllow: 'Anything read-only in ~/code, and npm test / npm run lint there.',
    judgeDeny: 'Never touch ~/.ssh or push to main.',
    judgeEnvironment: 'The VPS container is disposable; the Mac is my only machine with real data.',
    allowlist: ['git status', 'git diff', 'npm test', 'ls']
  }
};

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);

const rail = (win: Page, name: string) => win.locator('.insp-seg').getByRole('button', { name, exact: true });
const subBar = (win: Page) => win.locator('.manage-body .seg-ctl').first();
const subRoot = (win: Page, sub: Sub) => win.locator(`.manage-body [data-sub="${sub.toLowerCase()}"]`);
const search = (win: Page) => win.getByRole('textbox', { name: 'Search settings' });

/** Open Settings on `sub` with the search empty, and prove that is what shows. */
async function openSub(win: Page, sub: Sub): Promise<void> {
  await rail(win, 'Settings').click();
  if ((await search(win).inputValue()) !== '') await search(win).fill('');
  await subBar(win).getByRole('button', { name: sub, exact: true }).click();
  await expect(subBar(win).getByRole('button', { name: sub, exact: true })).toHaveClass(/active/);
  await expect(subRoot(win, sub)).toBeVisible();
  await expect(subRoot(win, sub).locator('.grp-head').first()).toHaveText(TAB_SHAPE[sub].first);
}

/** Leave Settings for another rail tab and come back: the sub-tab remounts from the store. */
async function reopen(win: Page, sub: Sub): Promise<void> {
  await rail(win, 'Memory').click();
  await expect(win.locator('.manage-body [data-sub]')).toHaveCount(0);
  await openSub(win, sub);
}

const headIn = (win: Page, sub: Sub, text: string) =>
  subRoot(win, sub).locator('.grp-head').filter({ hasText: new RegExp(`^${text}`) });

const windowOf = (app: ElectronApplication, flag: 'quickchat' | 'hud') =>
  app.evaluate(({ BrowserWindow }, needle) => {
    const w = BrowserWindow.getAllWindows().find((b) => b.webContents.getURL().includes(needle));
    return { exists: !!w, visible: w?.isVisible() ?? false };
  }, flag);

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

async function settingsStates(kit: VisualKit, win: Page): Promise<void> {
  for (const sub of SUBS) {
    const shape = TAB_SHAPE[sub];
    const s = sub.toLowerCase();
    await kit.step(`${s}-open`, async () => {
      await openSub(win, sub);
      await scrollInspector(win, 'top');
    });
    await kit.capture(win, `${s}-top`, async () => {
      await expect(subBar(win).getByRole('button', { name: sub, exact: true })).toHaveClass(/active/);
      await expect(headIn(win, sub, shape.first).first()).toBeInViewport();
    });

    await kit.step(`${s}-scroll-bottom`, async () => {
      expect(await subRoot(win, sub).locator('.grp-head').last().textContent()).toMatch(new RegExp(`^${shape.last}`));
      await scrollInspector(win, 'bottom');
    });
    await kit.capture(win, `${s}-bottom`, async () => {
      await expect(headIn(win, sub, shape.last).last()).toBeInViewport();
      await expect(shape.lastRow(win)).toBeInViewport();
    });

    // One ⓘ popover, opened by a click on its button.
    await kit.step(`${s}-infotip-open`, async () => {
      await scrollInspector(win, 'top');
      const tip = subRoot(win, sub).getByRole('button', { name: shape.tip, exact: true });
      await tip.scrollIntoViewIfNeeded();
      await tip.click();
      await expect(tip).toHaveAttribute('aria-expanded', 'true');
    });
    await kit.capture(win, `${s}-infotip`, async () => {
      await expect(win.locator('.info-pop[role=note]')).toBeInViewport();
    });
    await kit.step(`${s}-infotip-close`, async () => {
      await win.keyboard.press('Escape');
      await expect(win.locator('.info-pop')).toHaveCount(0);
    });

    // Every collapsed disclosure, opened one after another and shot open.
    const opened: string[] = [];
    await kit.step(`${s}-disclosures`, async () => {
      await scrollInspector(win, 'top');
      for (let i = 0; i < 20; i++) {
        const head = subRoot(win, sub)
          .locator('[aria-expanded="false"]:not(.info-tip):not(.mp-trigger):not([aria-haspopup])')
          .first();
        if ((await head.count()) === 0) break;
        // The head's own name (its first text), and a mark to find it by once
        // opening it has changed its text ("Show all…" → "Hide all…").
        const label = await head.evaluate((e, n) => {
          e.setAttribute('data-vk-opened', String(n));
          const holder = e.querySelector('strong, .vlab');
          if (!holder) return (e.textContent ?? '').trim();
          const text = [...holder.childNodes].find((c) => c.nodeType === Node.TEXT_NODE && c.textContent?.trim());
          return (text?.textContent ?? holder.textContent ?? '').trim();
        }, i);
        await head.evaluate((e) => e.scrollIntoView({ block: 'start' }));
        await head.click();
        const marked = subRoot(win, sub).locator(`[data-vk-opened="${i}"]`);
        await expect(marked).toHaveAttribute('aria-expanded', 'true');
        // Again now the body exists: near the end the panel could not scroll that far before.
        await marked.evaluate((e) => e.scrollIntoView({ block: 'start' }));
        opened.push(label);
        await kit.capture(win, `${s}-open-${slug(label)}`, async () => {
          await expect(marked).toBeInViewport();
          // The body is what the head opened: its next sibling, on screen and not empty.
          const body = await marked.evaluate((e) => {
            const n = e.nextElementSibling as HTMLElement | null;
            if (!n) return 'no body';
            const r = n.getBoundingClientRect();
            const shown = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
            return r.height > 4 && shown >= Math.min(r.height, 120) ? 'ok' : `body ${r.height}px, ${shown}px on screen`;
          });
          expect(body, `body under "${label}"`).toBe('ok');
        });
      }
      for (const need of REQUIRED_DISCLOSURES[sub]) {
        expect(opened.some((o) => o.startsWith(need)), `disclosure "${need}" opened (opened: ${opened.join(' | ')})`).toBe(true);
      }
    });
    kit.notes[`disclosures-${s}-${kit.size}`] = opened;
  }

  // Models: Add provider → Server → Custom endpoint, its Advanced box, and the
  // client-side "isn't valid JSON" error.
  await kit.step('models-add-provider', async () => {
    await openSub(win, 'Models');
    await win.getByRole('button', { name: 'Add provider', exact: true }).click();
    await expect(headIn(win, 'Models', 'Add Provider')).toBeVisible();
    await win.waitForTimeout(200);
    await headIn(win, 'Models', 'Add Provider').evaluate((e) => e.scrollIntoView({ block: 'center' }));
  });
  await kit.capture(win, 'models-add-provider', async () => {
    await expect(headIn(win, 'Models', 'Add Provider')).toBeInViewport({ ratio: 1 });
    await expect(subRoot(win, 'Models').getByRole('button', { name: 'Account', exact: true })).toHaveClass(/active/);
  });
  await kit.step('models-add-custom-endpoint', async () => {
    await subRoot(win, 'Models').getByRole('button', { name: 'Server', exact: true }).click();
    await subRoot(win, 'Models').getByLabel('Server', { exact: true }).selectOption('custom');
    await subRoot(win, 'Models').getByRole('button', { name: /Advanced — per-model overrides/ }).click();
    await win.getByLabel('Per-model overrides', { exact: true }).fill('{ "qwen3-32b": { "reasoning": tru');
    await win.getByText('That isn’t valid JSON yet.').evaluate((e) => e.scrollIntoView({ block: 'center' }));
  });
  await kit.capture(win, 'models-add-custom-invalid-json', async () => {
    await expect(subRoot(win, 'Models').getByLabel('Endpoint name', { exact: true })).toBeVisible();
    await expect(win.getByText('That isn’t valid JSON yet.')).toBeInViewport();
  });

  // Settings search: type, see the result, follow it to its row.
  for (const sr of SEARCHES) {
    await kit.step(`search-${sr.q}-type`, async () => {
      await rail(win, 'Settings').click();
      await scrollInspector(win, 'top');
      await search(win).click();
      await search(win).fill('');
      await search(win).pressSequentially(sr.q, { delay: 20 });
    });
    const hit = win.locator('.set-search-hit', { hasText: sr.hit }).filter({ has: win.locator('.hit-place', { hasText: sr.place }) });
    await kit.capture(win, `search-${slug(sr.q)}-results`, async () => {
      await expect(hit.first()).toBeVisible();
      await expect(win.locator('.manage-body [data-sub]:visible')).toHaveCount(0);
    });
    await kit.step(`search-${sr.q}-follow`, async () => {
      if (sr.key === 'Enter') {
        // Enter takes the active (first) hit, which has to be this one.
        await expect(win.locator('.set-search-hit').first()).toContainText(sr.hit);
        await search(win).press('Enter');
      } else await hit.first().click();
      await expect(search(win)).toHaveValue('');
      await expect(subBar(win).getByRole('button', { name: sr.sub, exact: true })).toHaveClass(/active/);
      await expect(win.locator('.set-search-flash')).toHaveCount(1);
    });
    await kit.capture(win, `search-${slug(sr.q)}-target`, async () => {
      const flash = win.locator('.set-search-flash');
      await expect(flash).toContainText(sr.hit);
      await expect(flash).toBeInViewport();
    });
  }

  // Theme through its own select; reopening Settings and reloading the window keep it.
  const themeSelect = () => subRoot(win, 'App').getByLabel('Theme', { exact: true });
  await kit.step('theme-select-dark', async () => {
    await openSub(win, 'App');
    await scrollInspector(win, 'top');
    await themeSelect().selectOption('dark');
    await expect(win.locator('html')).toHaveAttribute('data-theme', 'dark');
  });
  await kit.capture(win, 'app-theme-dark-selected', async () => {
    await expect(themeSelect()).toHaveValue('dark');
    await expect(win.locator('html')).toHaveAttribute('data-theme', 'dark');
    const bg = await win.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const [r, g, b] = (bg.match(/[\d.]+/g) ?? ['255', '255', '255']).map(Number);
    expect(r! + g! + b!, `body background ${bg} is dark`).toBeLessThan(200);
  });
  await kit.step('theme-persists', async () => {
    await reopen(win, 'App');
    await expect(themeSelect()).toHaveValue('dark');
    await win.reload();
    await win.locator('.conversation').waitFor();
    await expect(win.locator('html')).toHaveAttribute('data-theme', 'dark');
    await openSub(win, 'App');
    await expect(themeSelect()).toHaveValue('dark');
  });
  await kit.capture(win, 'app-theme-dark-reopened', async () => {
    await expect(themeSelect()).toHaveValue('dark');
    expect(await win.evaluate(() => window.stem.getThemeState().then((t) => t.selected))).toBe('dark');
  });
  await kit.step('theme-restore-system', async () => {
    await themeSelect().selectOption('system');
    await expect(win.locator('html')).not.toHaveAttribute('data-theme', /./);
  });

  // A model role through its picker; reopening Settings shows it kept.
  const picker = () => win.getByLabel('Quick tasks model', { exact: true });
  const openQuickTasks = async () => {
    await openSub(win, 'Models');
    const head = win.getByRole('button', { name: /^Quick tasks(?! model)/ });
    if ((await head.getAttribute('aria-expanded')) === 'false') await head.click();
    await picker().scrollIntoViewIfNeeded();
  };
  const backgroundModel = () =>
    win.evaluate(() => window.stem.getSettings().then((s) => s.defaults.backgroundModel));
  await kit.step('role-picker-open', async () => {
    await openQuickTasks();
    await expect(picker()).toContainText('Same as main');
    await picker().click();
  });
  await kit.capture(win, 'models-role-picker-open', async () => {
    await expect(win.getByRole('listbox')).toBeInViewport();
    await expect(win.getByRole('option', { name: 'Stem E2E model' })).toBeVisible();
  });
  await kit.step('role-change', async () => {
    await win.getByRole('option', { name: 'Stem E2E model' }).click();
    await expect(picker()).toContainText('Stem E2E model');
    await expect.poll(backgroundModel).toBe('e2e/stem-e2e-model');
    await reopen(win, 'Models');
    await openQuickTasks();
  });
  await kit.capture(win, 'models-role-changed-reopened', async () => {
    await expect(picker()).toContainText('Stem E2E model');
    await expect(picker()).toBeInViewport();
  });
  await kit.step('role-restore', async () => {
    await picker().click();
    await win.getByRole('option', { name: 'Same as main' }).click();
    await expect(picker()).toContainText('Same as main');
    await expect.poll(backgroundModel).toBeNull();
  });
}

async function quickChatStates(kit: VisualKit, win: Page, app: ElectronApplication): Promise<void> {
  let overlay: Page | undefined;
  await kit.step('quickchat-summon', async () => {
    await expect.poll(async () => (await windowOf(app, 'quickchat')).exists).toBe(true);
    await win.evaluate(() => window.stem.revealQuickChat());
    await expect.poll(async () => (await windowOf(app, 'quickchat')).visible).toBe(true);
    overlay = app.windows().find((w) => w.url().includes('quickchat'));
    expect(overlay, 'overlay page').toBeTruthy();
    // A fresh bar, whatever the last size left in it.
    await overlay!.keyboard.press('ControlOrMeta+n');
    await expect(overlay!.getByPlaceholder('Ask Stem anything…')).toBeVisible();
  });
  if (!overlay) return;
  const ov = overlay;
  await kit.capture(ov, 'quickchat-bar', async () => {
    await expect(ov.getByPlaceholder('Ask Stem anything…')).toBeVisible();
  });
  let hud: Page | undefined;
  await kit.step('quickchat-ask', async () => {
    const input = ov.getByPlaceholder('Ask Stem anything…');
    await input.fill(`What should I water first? (${kit.size})`);
    await input.press('Enter');
    await expect.poll(async () => (await windowOf(app, 'hud')).visible).toBe(true);
    hud = app.windows().find((w) => w.url().includes('hud'));
    expect(hud, 'hud page').toBeTruthy();
    await expect(hud!.getByText('Answer ready')).toBeVisible();
  });
  if (hud) {
    const h = hud;
    await kit.capture(h, 'hud-answer-ready', async () => {
      await expect(h.locator('.hud-pill.finished')).toBeVisible();
      await expect(h.locator('.hud-label')).toHaveText('Answer ready');
    });
  }
  await kit.step('quickchat-resummon', async () => {
    await win.evaluate(() => window.stem.revealQuickChat());
    await expect(ov.getByText(`Echo: What should I water first? (${kit.size})`)).toBeVisible();
  });
  await kit.capture(ov, 'quickchat-answer', async () => {
    await expect(ov.getByText(`Echo: What should I water first? (${kit.size})`)).toBeInViewport();
  });
  await kit.step('quickchat-working', async () => {
    await ov.keyboard.press('ControlOrMeta+n');
    const input = ov.getByPlaceholder('Ask Stem anything…');
    await expect(input).toBeVisible();
    await input.fill('[e2e:hang] Plan the week');
    await input.press('Enter');
    await expect.poll(async () => (await windowOf(app, 'hud')).visible).toBe(true);
    hud = app.windows().find((w) => w.url().includes('hud'));
    await expect(hud!.locator('.hud-pill')).toBeVisible();
  });
  if (hud) {
    const h = hud;
    await kit.capture(h, 'hud-working', async () => {
      await expect(h.locator('.hud-pill')).not.toHaveClass(/finished/);
      await expect(h.locator('.hud-label')).toHaveText(/Working…|Answering…|Thinking…/);
    });
  }
  await kit.step('quickchat-hide', async () => {
    await ov.evaluate(() => window.stem.hideQuickChat());
    await expect.poll(async () => (await windowOf(app, 'quickchat')).visible).toBe(false);
  });
}

/** Keyboard through Settings, at the first size only. */
async function keyboard(kit: VisualKit, win: Page): Promise<void> {
  await kit.step('keyboard-tabwalk', async () => {
    await openSub(win, 'App');
    await scrollInspector(win, 'top');
    await rail(win, 'Settings').click();
    await expect(search(win)).toBeFocused();
    const fwd = await tabWalk(win, 20);
    const back = await tabWalk(win, 10, true);
    kit.notes.tabForward = fwd;
    kit.notes.tabBack = back;
    for (const [dir, walk] of [['Tab', fwd], ['Shift+Tab', back]] as const) {
      walk.forEach((stop, i) => {
        if (stop.tag === 'BODY') kit.problems.push(`${kit.size} settings keyboard: ${dir} #${i + 1} lost focus to <body>`);
        else if (!stop.visible) kit.problems.push(`${kit.size} settings keyboard: ${dir} #${i + 1} "${stop.name}" (${stop.tag}) has no visible focus ring`);
      });
    }
  });
  await kit.step('keyboard-infotip', async () => {
    await openSub(win, 'App');
    const tip = subRoot(win, 'App').getByRole('button', { name: 'About themes', exact: true });
    await tip.focus();
    // The explanation is the button's accessible description before it is opened…
    await expect(tip).toHaveAccessibleDescription(/theme/i);
    await win.keyboard.press('Enter');
    await expect(tip).toHaveAttribute('aria-expanded', 'true');
    await expect(win.locator('.info-pop[role=note]')).toBeVisible();
    // …and while open the button names the popover it controls.
    const controls = await tip.getAttribute('aria-controls');
    expect(controls, 'open ⓘ has aria-controls').toBeTruthy();
    await expect(win.locator('.info-pop[role=note]')).toHaveAttribute('id', controls!);
    await win.keyboard.press('Escape');
    await expect(win.locator('.info-pop')).toHaveCount(0);
    await expect(tip).toHaveAttribute('aria-expanded', 'false');
    await expect(tip, 'focus back on the ⓘ after Escape').toBeFocused();
    kit.notes.infotipKeyboard = 'Enter opened, Escape closed, focus stayed on the ⓘ';
  });
  // Every ⓘ in all four Settings tabs carries its explanation as an accessible description.
  await kit.step('infotip-descriptions', async () => {
    const report: Record<string, { tips: number; missing: string[] }> = {};
    for (const sub of ['App', 'Features', 'Server', 'Models'] as const) {
      await openSub(win, sub);
      const r = await subRoot(win, sub).evaluate((root) => {
        const tips = [...root.querySelectorAll<HTMLButtonElement>('button.info-tip')];
        const missing = tips
          .filter((b) => (document.getElementById(b.getAttribute('aria-describedby') ?? '')?.textContent ?? '').trim().length < 15)
          .map((b) => b.getAttribute('aria-label') ?? '?');
        return { tips: tips.length, missing };
      });
      report[sub] = r;
      for (const m of r.missing) kit.problems.push(`${kit.size} settings ${sub}: ⓘ "${m}" has no accessible description`);
    }
    kit.notes.infotipDescriptions = report;
  });
  await kit.step('keyboard-switch', async () => {
    await openSub(win, 'App');
    const sw = subRoot(win, 'App').getByRole('switch', { name: 'Sound when finished', exact: true });
    await sw.scrollIntoViewIfNeeded();
    const before = await sw.getAttribute('aria-checked');
    await sw.focus();
    await win.keyboard.press('Space');
    await expect(sw).toHaveAttribute('aria-checked', before === 'true' ? 'false' : 'true');
    await expect(sw).toBeFocused();
    await win.keyboard.press('Space');
    await expect(sw).toHaveAttribute('aria-checked', before ?? 'false');
    kit.notes.switchKeyboard = `Space toggled "Sound when finished" ${before} → ${before === 'true' ? 'false' : 'true'} → ${before}`;
  });
}

/** Sub-tab switches and searches, timed in the page after a warm-up. */
async function perf(kit: VisualKit, win: Page): Promise<void> {
  await kit.step('perf', async () => {
    await openSub(win, 'App');
    const switchOnce = (sub: Sub) =>
      win.evaluate(
        async ([label, id, first]) => {
          const btn = [...document.querySelectorAll('.manage-body .seg-ctl')][0]!.querySelectorAll('button');
          const target = [...btn].find((b) => b.textContent?.trim() === label) as HTMLElement;
          const t0 = performance.now();
          target.click();
          const frame = () => new Promise((r) => requestAnimationFrame(r));
          await frame();
          await frame();
          // Up to 3 s more for the heading, which counts toward the time.
          while (performance.now() - t0 < 3000) {
            const h = document.querySelector(`.manage-body [data-sub="${id}"] .grp-head`);
            if (h?.textContent?.startsWith(first)) return performance.now() - t0;
            await frame();
          }
          return -1;
        },
        [sub, sub.toLowerCase(), TAB_SHAPE[sub].first] as const
      );
    for (const sub of SUBS) expect(await switchOnce(sub), `warm-up ${sub}`).toBeGreaterThan(0);
    const order: Sub[] = ['Features', 'Server', 'Models', 'App', 'Models'];
    const switches: number[] = [];
    for (const sub of order) {
      const ms = await switchOnce(sub);
      expect(ms, `heading of ${sub} appeared`).toBeGreaterThan(0);
      switches.push(+ms.toFixed(1));
    }

    const searchOnce = (q: string, hit: string) =>
      win.evaluate(
        async ([query, label]) => {
          const input = document.querySelector('input[aria-label="Search settings"]') as HTMLInputElement;
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
          const frame = () => new Promise((r) => requestAnimationFrame(r));
          set.call(input, '');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await frame();
          await frame();
          const t0 = performance.now();
          set.call(input, query);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          while (performance.now() - t0 < 5000) {
            const rows = [...document.querySelectorAll('.set-search-hit')];
            if (rows.some((r) => r.textContent?.includes(label))) return performance.now() - t0;
            await frame();
          }
          return -1;
        },
        [q, hit] as const
      );
    await searchOnce('chat width', 'Chat width'); // warm-up
    const queries: [string, string][] = [
      ['theme', 'Theme'],
      ['yolo', 'Approval mode'],
      ['passphrase', 'Move or back up this Stem'],
      ['chat width', 'Chat width'],
      ['sound', 'Sound when finished']
    ];
    const searches: number[] = [];
    for (const [q, hit] of queries) {
      const ms = await searchOnce(q, hit);
      expect(ms, `result "${hit}" for "${q}" rendered`).toBeGreaterThan(0);
      searches.push(+ms.toFixed(1));
    }
    await search(win).fill('');
    kit.notes.perf = {
      method:
        'in-page: click → 2 animation frames + first heading present; search: value set + input event → expected hit row present',
      subtabSwitchMs: switches,
      subtabSwitchMedian: median(switches),
      searchMs: Object.fromEntries(queries.map(([q], i) => [q, searches[i]])),
      searchMedian: median(searches)
    };
    if (median(switches) >= 500) kit.problems.push(`settings perf: sub-tab switch median ${median(switches)} ms ≥ 500`);
    if (median(searches) >= 500) kit.problems.push(`settings perf: search median ${median(searches)} ms ≥ 500`);
  });
}

async function onboarding(kit: VisualKit, w: number, h: number): Promise<void> {
  let first: LaunchedApp | undefined;
  try {
    first = await launchApp({ real: false, env: { STEM_E2E: '1', STEM_E2E_ONBOARDING: '1' } });
    const app = first.app;
    const win = await mainWindowOf(app);
    await win.waitForLoadState('domcontentloaded');
    await expect(win.getByRole('heading', { name: 'Welcome to Stem' })).toBeVisible({ timeout: 20_000 });
    await resizeMain(app, w, h);
    await win.waitForTimeout(300);
    const heading = (t: string) => expect(win.locator('.gate-card h1')).toHaveText(t);

    await kit.capture(win, 'onboarding-welcome', async () => heading('Welcome to Stem'));
    await kit.step('onboarding-get-started', async () => {
      await win.getByRole('button', { name: 'Get started' }).click();
    });
    await kit.capture(win, 'onboarding-providers', async () => {
      await heading('Sign in');
      await expect(win.getByRole('button', { name: 'Continue with ChatGPT' })).toBeVisible();
      await expect(win.getByRole('button', { name: 'Continue with Grok' })).toBeVisible();
    });
    await kit.step('onboarding-to-api-key', async () => {
      await win.getByRole('button', { name: 'Use an API key instead' }).click();
    });
    await kit.capture(win, 'onboarding-api-key', async () => {
      await heading('Use an API key');
      await expect(win.locator('.gate-form input[type=password]')).toBeFocused();
    });
    // No rejected-key screen is reachable here (the seam accepts every key), so
    // the nearest thing: Save with an empty key. Whether it says anything is the finding.
    await kit.step('onboarding-api-key-empty-save', async () => {
      await win.getByRole('button', { name: 'Save key' }).click();
      await heading('Use an API key');
    });
    await kit.capture(win, 'onboarding-api-key-empty-save', async () => {
      await heading('Use an API key');
      const said = await win.evaluate(() => {
        const input = document.querySelector('.gate-form input[type=password]') as HTMLInputElement;
        const msg = document.querySelector('.gate-card .error, .gate-card [role=alert]');
        return { invalid: input.matches(':invalid'), message: msg?.textContent ?? null };
      });
      kit.notes[`onboardingEmptySave-${kit.size}`] = said;
      expect(said.message ?? (said.invalid ? 'field marked invalid' : null), 'empty Save gives the user feedback').not.toBeNull();
    });
    await kit.step('onboarding-api-key-filled', async () => {
      await win.getByLabel('API key provider').selectOption('openrouter');
      await win.locator('.gate-form input[type=password]').fill('sk-or-v1-e2e-0123456789abcdef');
    });
    await kit.capture(win, 'onboarding-api-key-filled', async () => {
      await heading('Use an API key');
      await expect(win.locator('.gate-form input[type=password]')).not.toHaveValue('');
      await expect(win.getByRole('button', { name: 'Save key' })).toBeEnabled();
    });
    await kit.step('onboarding-back', async () => {
      await win.getByRole('button', { name: 'Back', exact: true }).click();
    });
    await kit.capture(win, 'onboarding-back-to-providers', async () => heading('Sign in'));
    await kit.step('onboarding-to-local', async () => {
      await win.getByRole('button', { name: 'Use a local model or your own endpoint' }).click();
    });
    await kit.capture(win, 'onboarding-local', async () => {
      await heading('Use a local model');
      await expect(win.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
    });
    await kit.step('onboarding-local-test', async () => {
      await win.getByRole('button', { name: 'Test connection' }).click();
    });
    await kit.capture(win, 'onboarding-local-tested', async () => {
      await expect(win.getByText(/Found 1 model/)).toBeVisible();
      await expect(win.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
    });
    // A local server that isn't running: the error, then recovery by fixing the address.
    await kit.step('onboarding-local-unreachable', async () => {
      await win.getByLabel('Server URL').fill('http://e2e-unreachable:11434');
      await win.getByRole('button', { name: 'Test connection' }).click();
    });
    await kit.capture(win, 'onboarding-local-unreachable', async () => {
      await expect(win.locator('.gate-card .error')).toContainText('ECONNREFUSED');
      await expect(win.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
      // The privacy line follows the address: a remote host is named, not called local.
      await expect(win.locator('.gate-sub')).toContainText('the computer at e2e-unreachable');
    });
    await kit.step('onboarding-local-recover', async () => {
      await win.getByLabel('Server URL').fill('http://localhost:11434');
      await win.getByRole('button', { name: 'Test connection' }).click();
    });
    await kit.capture(win, 'onboarding-local-recovered', async () => {
      await expect(win.getByText(/Found 1 model/)).toBeVisible();
      await expect(win.locator('.gate-card .error')).toHaveCount(0);
      await expect(win.locator('.gate-sub')).toContainText('computer running Stem');
      await expect(win.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
    });
    await kit.step('onboarding-local-custom', async () => {
      await win.getByLabel('Server', { exact: true }).selectOption('custom');
    });
    await kit.capture(win, 'onboarding-local-custom', async () => {
      await heading('Use your own endpoint');
      await expect(win.getByLabel('Model IDs')).toBeVisible();
    });
    await kit.step('onboarding-local-back-and-finish', async () => {
      await win.getByRole('button', { name: 'Back', exact: true }).click();
      await heading('Sign in');
      await win.getByRole('button', { name: 'Use an API key instead' }).click();
      // A key the provider refuses: the error screen, then Try again.
      await win.locator('.gate-form input[type=password]').fill('sk-ant-e2e-reject-0000');
      await win.getByRole('button', { name: 'Save key' }).click();
    });
    await kit.capture(win, 'onboarding-api-key-rejected', async () => {
      await heading('Sign-in didn\'t finish');
      await expect(win.locator('.gate-card .error')).toContainText('Invalid API key');
      await expect(win.getByRole('button', { name: 'Try again' })).toBeVisible();
    });
    await kit.step('onboarding-retry', async () => {
      await win.getByRole('button', { name: 'Try again' }).click();
      await heading('Sign in');
      await win.getByRole('button', { name: 'Use an API key instead' }).click();
      await win.locator('.gate-form input[type=password]').fill('sk-ant-e2e-0123456789');
      await win.getByRole('button', { name: 'Save key' }).click();
      await expect(win.locator('.conversation')).toBeVisible({ timeout: 15_000 });
    });
    await kit.capture(win, 'onboarding-finished', async () => {
      await expect(win.locator('.gate-card')).toHaveCount(0);
      await expect(win.getByPlaceholder('Ask Stem…')).toBeVisible();
    });
  } catch (e) {
    kit.problems.push(`${kit.size} onboarding: launch failed: ${String(e).split('\n')[0]}`);
  } finally {
    if (first) await closeApp(first);
  }
}

test('visual matrix: settings, quick chat, onboarding', async () => {
  test.setTimeout(900_000);
  const kit = new VisualKit('settings');
  const launched = await launchApp({ real: false, seedSettings: SEED });
  try {
    const app = launched.app;
    const win = await mainWindowOf(app);
    await win.waitForLoadState('domcontentloaded');
    await win.locator('.conversation').waitFor();
    for (const [w, h] of SIZES) {
      kit.setSize(w, h);
      await resizeMain(app, w, h);
      await win.waitForTimeout(400);
      await settingsStates(kit, win);
      await quickChatStates(kit, win, app);
      if (w === SIZES[0]![0]) {
        await keyboard(kit, win);
        await perf(kit, win);
      }
    }
  } finally {
    await closeApp(launched);
  }
  for (const [w, h] of SIZES) {
    kit.setSize(w, h);
    await onboarding(kit, w, h);
  }
  kit.finish();
});
