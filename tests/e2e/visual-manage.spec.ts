// Visual matrix, area "manage": the side panel's Memory, Tools, Personas &
// people, Sources and Scheduled tasks tabs, driven through the visible UI
// against the hermetic fake backend in a throwaway profile, with every state
// captured in Light and Dark at each window size (see visual-kit.ts).
//
//   STEM_E2E_SKIP_BUILD=1 STEM_VISUAL_MATRIX_DIR=/tmp/stem-matrix STEM_VISUAL_MATRIX_TAG=after \
//     npx playwright test tests/e2e/visual-manage.spec.ts --output=/tmp/stem-matrix/pw-manage
//
// Every state is reached by explicit clicks (rail tab, then the sub-tab, then
// the editor tab) and asserted before it is captured: the panel remembers the
// last sub-tab per rail icon, so "open the Tools tab" alone can land on Skills.
// Fixtures are real data: facts saved through the composer's `//` note mode and
// the memory bridge, a chat turn for Past chats, seeded skills, Files and
// scheduled tasks, and a connected folder added through the wizard.
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeApp, launchApp, mainWindowOf, type LaunchedApp } from './electron';
import { MATRIX_DIR, SIZES, VisualKit, resizeMain, scrollInspector, tabWalk, zoomMain } from './visual-kit';
import type { ScheduledTask } from '../../src/shared/types';

test.skip(!MATRIX_DIR, 'set STEM_VISUAL_MATRIX_DIR to run the visual matrix');

const LONG_FILE = 'Northwind quarterly revenue reconciliation and audit notes FY2026 final draft.pdf';
const LONG_TASK_PROMPT =
  'Every weekday morning, read my unread mail from clients, summarise anything that needs an answer today, and draft replies I can approve';
const FOLDER_LEAF = 'Northwind Traders quarterly reporting working folder 2026';
const NEW_PERSONA = 'Research assistant for quarterly reporting';
const NEW_PERSONA_PROMPT = 'You collect figures from the connected reporting folder and answer with a short table first.';
const PERSON = 'Jana Kováčová';

const FACTS = [
  'Prefers metric units and 24-hour time in every reply',
  'Runs a small bakery called Northwind Bread with two employees',
  'Staging database runs PostgreSQL 16 on a Hetzner box in Falkenstein',
  'Prefers short answers with the command first and the explanation after it',
  'Garden has two raised beds: tomatoes in bed A, beans in bed B',
  `${PERSON} is the accountant who files the quarterly VAT return`,
  'Quarterly VAT return is due on the 25th day after each quarter ends, and late filing costs a fixed fee plus interest, so reminders should go out a week early',
  'Allergic to penicillin; mention it whenever a health or medication topic comes up'
];

function task(id: string, prompt: string, extra: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id,
    threadId: `thread-${id}`,
    prompt,
    schedule: { kind: 'cron', expr: '0 8 * * 1-5' },
    enabled: true,
    createdAt: new Date('2026-01-01T00:00:00').toISOString(),
    title: prompt,
    runsAs: { kind: 'default' },
    nextRunAt: new Date('2030-01-01T08:00:00').toISOString(),
    ...extra
  };
}

const SEED_TASKS: ScheduledTask[] = [
  task('long', LONG_TASK_PROMPT, {
    lastRunAt: new Date('2026-11-20T08:00:00').toISOString(),
    lastStatus: 'ok',
    recentRuns: [
      { at: new Date('2026-11-20T08:00:00').toISOString(), status: 'ok' },
      { at: new Date('2026-11-19T08:00:00').toISOString(), status: 'failed', error: 'The model provider timed out after 120 s.' },
      { at: new Date('2026-11-18T08:00:00').toISOString(), status: 'ok' }
    ]
  }),
  task('failed', 'Check the release page for a new version', {
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    lastRunAt: new Date('2026-11-21T09:00:00').toISOString(),
    lastStatus: 'failed',
    lastError: 'The page could not be reached.'
  }),
  task('paused', 'Water the garden reminder', { enabled: false, nextRunAt: null })
];

function seedSkills(root: string): void {
  // Mark the library as written for the current skills schema, or the one-time
  // "Skills have been rebuilt" migration dialog covers the app (skills/reset.ts).
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, '.skills-schema'), '2\n');
  const skills: [string, string, string][] = [
    ['weekly-review', 'Weekly review', 'Walk through the week, open tasks, mail waiting for an answer and next week’s calendar.'],
    [
      'invoice-from-timesheet',
      'Invoice from a timesheet',
      'Turn a CSV timesheet into an invoice draft with the client’s rate, VAT line and payment terms, then ask before sending it anywhere.'
    ],
    ['release-checklist', 'Release checklist', 'Steps for cutting a desktop release, from notes and tag to build and smoke test.']
  ];
  for (const [slug, name, description] of skills) {
    mkdirSync(join(root, slug), { recursive: true });
    writeFileSync(
      join(root, slug, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\nsource: user\n---\n\n# ${name}\n\n1. First step.\n2. Second step.\n`
    );
  }
}

const body = (win: Page) => win.locator('.manage-body');

/** Click a rail tab and prove it is the open one. */
async function rail(win: Page, label: string): Promise<void> {
  const b = win.locator('.insp-seg').getByRole('button', { name: label, exact: true });
  await b.click();
  await expect(b).toHaveClass(/active/);
}

/** The panel's top sub-tab strip (first .seg-ctl in the body; filters further down are separate). */
const subStrip = (win: Page) => body(win).locator('.seg-ctl').first();

async function sub(win: Page, name: string): Promise<void> {
  const b = subStrip(win).getByRole('button', { name, exact: true });
  await b.click();
  await expect(b).toHaveClass(/active/);
}

async function expectSub(win: Page, name: string): Promise<void> {
  await expect(subStrip(win).getByRole('button', { name, exact: true })).toHaveClass(/active/);
}

async function editorTab(win: Page, name: string | RegExp): Promise<void> {
  const t = body(win).getByRole('tab', { name });
  await t.click();
  await expect(t).toHaveAttribute('aria-selected', 'true');
}

const focusInfo = (win: Page) =>
  win.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return '(body)';
    return (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 40);
  });

test('visual matrix: manage panel', async () => {
  test.setTimeout(600_000);
  const kit = new VisualKit('manage');

  // One profile, prepared before launch: Files with a long name, seeded skills,
  // and a deep folder to connect later through the wizard.
  const userDataDir = mkdtempSync(join(tmpdir(), 'stem-visual-manage-'));
  const filesDir = join(userDataDir, 'files');
  mkdirSync(join(filesDir, 'Recipes'), { recursive: true });
  mkdirSync(join(filesDir, 'Client contracts and signed statements of work'), { recursive: true });
  writeFileSync(join(filesDir, LONG_FILE), 'pdf placeholder');
  writeFileSync(join(filesDir, 'notes.txt'), 'top level');
  writeFileSync(join(filesDir, 'Recipes', 'sourdough.md'), '# sourdough');
  writeFileSync(join(filesDir, 'Recipes', 'rye bread with caraway and honey glaze for the weekend market.md'), '# rye');
  writeFileSync(join(filesDir, 'Client contracts and signed statements of work', 'Northwind SOW 2026.docx'), 'docx');
  seedSkills(join(userDataDir, 'pi-home', 'skills'));
  const folderPath = join(userDataDir, 'connected', 'Client engagements and shared research archive', FOLDER_LEAF);
  mkdirSync(folderPath, { recursive: true });
  writeFileSync(join(folderPath, 'README.md'), '# Northwind reporting\n\nQuarterly figures and notes.');

  let launched: LaunchedApp | null = null;
  try {
    launched = await launchApp({ real: false, userDataDir, seedTasks: SEED_TASKS });
    const app = launched.app;
    const win = await mainWindowOf(app);
    await win.waitForLoadState('domcontentloaded');
    await resizeMain(app, 1440, 900);

    /** Capture the current state at every size, re-asserting it at each. */
    const shoot = async (state: string, check: () => Promise<void>) => {
      for (const [w, h] of SIZES) {
        await resizeMain(app, w, h);
        kit.setSize(w, h);
        await win.waitForTimeout(350);
        await kit.capture(win, state, check);
      }
      await resizeMain(app, 1440, 900);
      kit.setSize(1440, 900);
      await win.waitForTimeout(250);
    };

    // ---------------- Fixtures through the real UI ----------------
    // Fixtures are not a kit.step: without them nothing after is worth capturing, so a failure ends the run.
    await test.step('fixtures', async () => {
      // Nothing modal may sit over the panel (a stray first-run dialog would make every shot meaningless).
      await expect(win.getByPlaceholder('Ask Stem…')).toBeVisible();
      await win.waitForTimeout(1000);
      await expect(win.locator('.mcp-approval-backdrop, [role=dialog][aria-modal=true]')).toHaveCount(0);
      // A chat turn so Past chats has captured messages.
      const composer = win.getByPlaceholder('Ask Stem…');
      await composer.click();
      await composer.fill('Plan the garden beds for spring');
      await composer.press('Enter');
      await expect(win.locator('.message-assistant:not(.activity-row) .message-body').last()).toContainText('Echo:');
      // One fact the way a user saves it: `//` note mode in the composer.
      const input = win.getByPlaceholder(/Ask Stem…|Save a note to memory…/);
      await input.pressSequentially(`//${FACTS[0]}`);
      await expect(win.getByText('Note to memory')).toBeVisible();
      await input.press('Enter');
      await expect(win.getByText('Saved to memory')).toBeVisible();
      // The rest through the same bridge the note mode calls.
      // The last one carries a picture, so its row shows the image chip whose
      // explanation is a HoverTip (checked by keyboard below).
      const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
      for (const [i, f] of FACTS.slice(1).entries()) {
        const withImage = i === FACTS.length - 2;
        await win.evaluate(
          ([t, img]) => (window as any).stem.addMemoryNote(t, img ? [{ name: 'receipt.png', mime: 'image/png', dataBase64: img }] : undefined),
          [f, withImage ? PNG_1PX : null] as const
        );
      }
      await expect
        .poll(() =>
          win.evaluate(() =>
            (window as any).stem.readMemory().then((c: any) => (c.files ?? []).filter((f: any) => f.kind === 'note').length)
          )
        )
        .toBe(FACTS.length);
      await expect
        .poll(() => win.evaluate(() => (window as any).stem.getEpisodicStats().then((s: any) => s.messageCount)))
        .toBeGreaterThan(0);
      await expect
        .poll(() => win.evaluate(() => (window as any).stem.listTasks().then((t: unknown[]) => t.length)))
        .toBe(SEED_TASKS.length);
    });

    // ---------------- Memory ----------------
    const notes = () => body(win).locator('.memory-note');
    await kit.step('memory-open', async () => {
      await rail(win, 'Memory');
      await sub(win, 'Facts');
      await scrollInspector(win, 'top');
    });
    await shoot('memory-top', async () => {
      await expectSub(win, 'Facts');
      await expect(body(win).getByText('Summary of you')).toBeInViewport();
    });
    // The fact rows sit below the Memory, summary and deep-check cards: bring the list into view.
    await kit.step('memory-facts-scroll', async () => {
      await body(win).locator('.memory-facts-tools').scrollIntoViewIfNeeded();
      await body(win).locator('.memory-facts-tools').evaluate((e) => e.scrollIntoView({ block: 'start' }));
    });
    await shoot('memory-facts', async () => {
      await body(win).locator('.memory-facts-tools').evaluate((e) => e.scrollIntoView({ block: 'start' }));
      await expect(notes().first()).toBeInViewport();
      await expectSub(win, 'Facts');
      await expect(notes()).toHaveCount(FACTS.length);
      await expect(body(win).getByText(FACTS[1]!, { exact: true })).toBeVisible();
    });

    // Keyboard access to the fact chips' explanations (HoverTip): Tab reaches the
    // chip, its tip opens on focus and is its accessible description, Escape closes it.
    const imageChip = body(win).locator('.chip[tabindex]').filter({ hasText: 'image' }).first();
    await kit.step('memory-chip-focus', async () => {
      await imageChip.scrollIntoViewIfNeeded();
      // Focus the control just before the chip in Tab order, then press Tab like a person.
      await imageChip.evaluate((chip) => {
        const all = [...document.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(
          (e) => !(e as HTMLButtonElement).disabled && e.getBoundingClientRect().width > 0
        );
        const i = all.indexOf(chip as HTMLElement);
        (all[i - 1] ?? document.body).focus();
      });
      await win.keyboard.press('Tab');
      await expect(imageChip).toBeFocused();
    });
    await shoot('memory-chip-tip-keyboard', async () => {
      await expect(imageChip).toBeFocused();
      await expect(win.getByRole('tooltip')).toContainText('Saved with an image');
      const described = await imageChip.evaluate((el) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent ?? '');
      expect(described).toContain('Saved with an image');
      await expect(imageChip).toHaveAttribute('aria-label', /image/);
    });
    await kit.step('memory-chip-escape', async () => {
      await win.keyboard.press('Escape');
      await expect(win.getByRole('tooltip')).toHaveCount(0);
      await expect(imageChip).toBeFocused();
      kit.notes.memoryChipKeyboard = { reachedByTab: true, tipOnFocus: true, describedBy: true, escapeCloses: true };
    });
    // Pointer: the tip stays while the pointer travels from the chip into it,
    // and closes once the pointer leaves both.
    await kit.step('memory-chip-hover-travel', async () => {
      await imageChip.evaluate((el) => (el as HTMLElement).blur());
      await imageChip.hover();
      const tip = win.getByRole('tooltip');
      await expect(tip).toBeVisible();
      const box = (await tip.boundingBox())!;
      // Step across the gap in a few moves, like a hand would.
      await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
      await win.waitForTimeout(500);
      await expect(tip, 'tip stays while the pointer is on it').toBeVisible();
      await win.mouse.move(5, 5, { steps: 4 });
      await expect(tip, 'tip closes once the pointer leaves').toHaveCount(0);
      kit.notes.memoryChipHover = { staysWhileOverTip: true, closesOnLeave: true };
    });

    await kit.step('memory-pin', async () => {
      const row = notes().filter({ hasText: FACTS[3]! });
      await row.hover();
      await row.getByRole('button', { name: 'Pin this memory' }).click();
      await expect(row.getByText('pinned')).toBeVisible();
      const pinned = body(win).locator('.memory-facts-tools .seg-ctl').getByRole('button', { name: 'Pinned', exact: true });
      await pinned.click();
      await expect(pinned).toHaveClass(/active/);
    });
    await shoot('memory-filter-pinned', async () => {
      await body(win).locator('.memory-facts-tools').evaluate((e) => e.scrollIntoView({ block: 'start' }));
      await expect(body(win).locator('.memory-facts-tools .seg-ctl').getByRole('button', { name: 'Pinned', exact: true })).toHaveClass(/active/);
      await expect(notes()).toHaveCount(1);
      await expect(notes().first()).toContainText(FACTS[3]!);
    });

    await kit.step('memory-search', async () => {
      const all = body(win).locator('.memory-facts-tools .seg-ctl').getByRole('button', { name: 'All', exact: true });
      await all.click();
      await expect(all).toHaveClass(/active/);
      await body(win).getByRole('searchbox', { name: 'Search facts' }).fill('VAT');
    });
    await shoot('memory-search', async () => {
      await body(win).locator('.memory-facts-tools').evaluate((e) => e.scrollIntoView({ block: 'start' }));
      await expect(body(win).getByRole('searchbox', { name: 'Search facts' })).toHaveValue('VAT');
      await expect(notes()).toHaveCount(2);
    });

    await kit.step('memory-fact-details', async () => {
      await body(win).getByRole('searchbox', { name: 'Search facts' }).fill('');
      await expect(notes()).toHaveCount(FACTS.length);
      await notes().filter({ hasText: FACTS[6]! }).locator('.memory-statement').click();
      await expect(notes().filter({ hasText: FACTS[6]! }).locator('.memory-evidence')).toBeVisible();
      await notes().filter({ hasText: FACTS[6]! }).scrollIntoViewIfNeeded();
    });
    await shoot('memory-fact-details', async () => {
      await notes().filter({ hasText: FACTS[6]! }).evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await expect(notes().filter({ hasText: FACTS[6]! }).locator('.memory-evidence')).toBeVisible();
      await expect(notes().filter({ hasText: FACTS[6]! }).locator('.memory-evidence')).toContainText('Confidence');
    });

    // Facts themselves have no edit form (forget / pin / confirm only); the
    // editable text on this tab is the "Summary of you" card.
    kit.notes.factEditing = 'Facts have no inline edit; captured the expanded fact and the Summary-of-you editor instead.';
    await kit.step('memory-summary-edit', async () => {
      await scrollInspector(win, 'top');
      const sw = body(win).getByRole('switch', { name: 'Summary of you' });
      if ((await sw.getAttribute('aria-checked')) !== 'true') await sw.click();
      await expect(sw).toHaveAttribute('aria-checked', 'true');
      await body(win).getByRole('button', { name: /^(Edit|Write it yourself)$/ }).click();
      const ta = body(win).getByRole('textbox', { name: 'Summary of you' });
      await ta.fill('Runs Northwind Bread.\nPrefers metric units and short answers.');
    });
    await shoot('memory-summary-edit', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Summary of you' })).toHaveValue(/Northwind Bread/);
      await expect(body(win).locator('.user-summary-card').getByRole('button', { name: 'Save', exact: true })).toBeVisible();
    });
    await kit.step('memory-summary-cancel', async () => {
      await body(win).locator('.user-summary-card').getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(body(win).getByRole('textbox', { name: 'Summary of you' })).toHaveCount(0);
    });

    await kit.step('memory-bottom', async () => {
      const hk = body(win).getByRole('button', { name: /Housekeeping/ });
      await hk.click();
      await expect(hk).toHaveAttribute('aria-expanded', 'true');
      await scrollInspector(win, 'bottom');
    });
    await shoot('memory-bottom', async () => {
      await scrollInspector(win, 'bottom');
      await expect(body(win).getByRole('button', { name: /Housekeeping/ })).toBeInViewport();
      await expect(body(win).getByText('Erase all facts')).toBeInViewport();
    });

    await kit.step('memory-past-chats', async () => {
      await scrollInspector(win, 'top');
      await sub(win, 'Past chats');
    });
    await shoot('memory-past-chats', async () => {
      await expectSub(win, 'Past chats');
      await expect(body(win).getByText(/\d+ messages? · /)).toBeVisible();
      await expect(body(win).getByText('Conversation summaries')).toBeVisible();
    });

    // Keyboard: Enter and Space on a focused sub-tab switch it.
    await kit.step('keyboard-subtab', async () => {
      const facts = subStrip(win).getByRole('button', { name: 'Facts', exact: true });
      await facts.focus();
      await win.keyboard.press('Enter');
      await expect(facts).toHaveClass(/active/);
      const past = subStrip(win).getByRole('button', { name: 'Past chats', exact: true });
      await past.focus();
      await win.keyboard.press('Space');
      await expect(past).toHaveClass(/active/);
      kit.notes.subtabKeyboard = 'Enter on Facts and Space on Past chats each switched the sub-tab';
      await facts.focus();
      await win.keyboard.press('Space');
      await expect(facts).toHaveClass(/active/);
    });

    // ---------------- Tools ----------------
    await kit.step('tools-mcp', async () => {
      await rail(win, 'Tools — MCP & skills');
      // Visit Skills first so the remembered sub-tab is Skills; the MCP shots
      // must then come from clicking MCP servers, not from memory.
      await sub(win, 'Skills');
      await sub(win, 'MCP servers');
      await scrollInspector(win, 'top');
    });
    await shoot('tools-mcp-empty', async () => {
      await expectSub(win, 'MCP servers');
      await expect(body(win).getByText('No MCP servers yet', { exact: false })).toBeVisible();
    });

    await kit.step('tools-mcp-menu', async () => {
      await body(win).getByRole('button', { name: 'New', exact: true }).click();
      await expect(win.getByRole('menuitem', { name: /From a URL/ })).toBeVisible();
    });
    await shoot('tools-mcp-new-menu', async () => {
      await expect(win.getByRole('menu')).toBeVisible();
      await expect(win.getByRole('menuitem')).toHaveCount(3);
    });

    await kit.step('tools-mcp-url-editor', async () => {
      await win.getByRole('menuitem', { name: /From a URL/ }).click();
      await expect(body(win).getByRole('textbox', { name: 'Server name' })).toBeVisible();
    });
    await shoot('tools-mcp-editor-url-blank', async () => {
      await expect(body(win).getByRole('tab', { name: 'Connection' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).getByRole('textbox', { name: 'Server URL' })).toBeVisible();
      await expect(body(win).getByRole('button', { name: 'Add server', exact: true })).toBeVisible();
    });
    await kit.step('tools-mcp-url-cancel', async () => {
      await body(win).getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(body(win).getByText('No MCP servers yet', { exact: false })).toBeVisible();
    });

    await kit.step('tools-mcp-paste', async () => {
      await body(win).getByRole('button', { name: 'New', exact: true }).click();
      await win.getByRole('menuitem', { name: /Paste JSON/ }).click();
      await body(win)
        .getByRole('textbox', { name: 'Server JSON' })
        .fill(
          '"northwind-reporting-files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/srv/northwind/reports/2026"], "env": { "DEBUG": "1" } },'
        );
    });
    await shoot('tools-mcp-paste-json', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Server JSON' })).toHaveValue(/northwind-reporting-files/);
      await expect(body(win).getByRole('button', { name: 'Fill in', exact: true })).toBeEnabled();
    });

    await kit.step('tools-mcp-fill', async () => {
      await body(win).getByRole('button', { name: 'Fill in', exact: true }).click();
      await expect(body(win).getByRole('textbox', { name: 'Server name' })).toHaveValue('northwind-reporting-files');
    });
    await shoot('tools-mcp-editor-filled', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Command' })).toHaveValue('npx');
      await expect(body(win).getByRole('textbox', { name: 'Arguments' })).toHaveValue(/server-filesystem/);
      await expect(body(win).getByText('Unsaved changes')).toBeVisible();
    });

    await kit.step('tools-mcp-save', async () => {
      await body(win).getByRole('button', { name: 'Add server', exact: true }).click();
      await expect(body(win).locator('.ld-name-static')).toHaveText('northwind-reporting-files');
    });
    await kit.step('tools-mcp-status', async () => editorTab(win, 'Status'));
    await shoot('tools-mcp-editor-status', async () => {
      await expect(body(win).getByRole('tab', { name: 'Status' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).locator('.ld-name-static')).toHaveText('northwind-reporting-files');
    });

    await kit.step('tools-mcp-list', async () => {
      await body(win).getByRole('button', { name: 'Back to MCP servers' }).click();
      await expect(body(win).getByText('northwind-reporting-files', { exact: true })).toBeVisible();
    });
    await shoot('tools-mcp-list', async () => {
      await expectSub(win, 'MCP servers');
      await expect(body(win).locator('.ld-row-name', { hasText: 'northwind-reporting-files' })).toBeVisible();
    });

    await kit.step('tools-skills', async () => sub(win, 'Skills'));
    await shoot('tools-skills', async () => {
      await expectSub(win, 'Skills');
      await expect(body(win).getByText('Invoice from a timesheet', { exact: false }).first()).toBeVisible();
      await expect(body(win).getByText('Weekly review', { exact: false }).first()).toBeVisible();
    });

    // ---------------- Personas ----------------
    await kit.step('personas', async () => {
      await rail(win, 'Personas & people');
      await sub(win, 'People');
      await sub(win, 'Personas');
      await scrollInspector(win, 'top');
    });
    await shoot('personas-list', async () => {
      await expectSub(win, 'Personas');
      await expect(body(win).locator('.ld-row-name', { hasText: 'Secretary' })).toBeVisible();
    });

    let secretaryPrompt = '';
    await kit.step('persona-builtin-role', async () => {
      await body(win).getByText('Secretary', { exact: true }).click();
      await expect(body(win).getByRole('textbox', { name: 'Persona name' })).toHaveValue('Secretary');
      await editorTab(win, 'Role');
      secretaryPrompt = await body(win).getByRole('textbox', { name: 'Role prompt' }).inputValue();
    });
    await shoot('persona-builtin-role', async () => {
      await expect(body(win).getByRole('tab', { name: 'Role' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).getByRole('textbox', { name: 'Role prompt' })).toBeVisible();
      await expect(body(win).getByText('Built-in · can be edited, not deleted')).toBeVisible();
    });
    await kit.step('persona-builtin-runs', async () => editorTab(win, 'Runs as'));
    await shoot('persona-builtin-runs', async () => {
      await expect(body(win).getByRole('tab', { name: 'Runs as' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).getByRole('radiogroup', { name: 'What this persona runs as' })).toBeVisible();
    });
    await kit.step('persona-builtin-access', async () => editorTab(win, 'Access'));
    await shoot('persona-builtin-access', async () => {
      await expect(body(win).getByRole('tab', { name: 'Access' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).getByRole('switch', { name: 'Can start helpers' })).toBeVisible();
    });
    await kit.step('persona-access-bottom', async () => scrollInspector(win, 'bottom'));
    await shoot('persona-builtin-access-bottom', async () => {
      await scrollInspector(win, 'bottom');
      await expect(body(win).getByRole('spinbutton', { name: 'Send budget: mails it may start between yours' })).toBeInViewport();
      await expect(body(win).getByRole('button', { name: 'Save', exact: true })).toBeInViewport();
    });

    // Keyboard walk inside the persona editor.
    await kit.step('persona-tabwalk', async () => {
      await scrollInspector(win, 'top');
      await body(win).getByRole('textbox', { name: 'Persona name' }).focus();
      const fwd = await tabWalk(win, 15);
      const back = await tabWalk(win, 5, true);
      kit.notes.personaTabForward = fwd;
      kit.notes.personaTabBack = back;
      for (const [dir, stops] of [['Tab', fwd], ['Shift+Tab', back]] as const) {
        stops.forEach((s, i) => {
          if (s.tag === 'BODY') kit.problems.push(`persona editor ${dir} stop ${i + 1}: focus fell to <body>`);
          else if (!s.visible) kit.problems.push(`persona editor ${dir} stop ${i + 1}: no visible focus ring on ${s.tag} "${s.name}"`);
        });
      }
    });

    // Edit → Cancel leaves the built-in unchanged.
    await kit.step('persona-edit', async () => {
      await win.keyboard.press('Escape');
      await editorTab(win, 'Role');
      await body(win).getByRole('textbox', { name: 'Role prompt' }).fill(`${secretaryPrompt}\nAlways answer in Slovak.`);
    });
    await shoot('persona-builtin-dirty', async () => {
      await expect(body(win).getByText('Unsaved changes')).toBeVisible();
      await expect(body(win).getByRole('textbox', { name: 'Role prompt' })).toHaveValue(/Always answer in Slovak\.$/);
    });
    await kit.step('persona-cancel', async () => {
      await body(win).getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(body(win).locator('.ld-row-name', { hasText: 'Secretary' })).toBeVisible();
      await body(win).getByText('Secretary', { exact: true }).click();
      await editorTab(win, 'Role');
      await expect(body(win).getByRole('textbox', { name: 'Role prompt' })).toHaveValue(secretaryPrompt);
      await expect(body(win).getByText('Unsaved changes')).toHaveCount(0);
      const stored = await win.evaluate(() =>
        (window as any).stem.listPersonas().then((l: any[]) => l.find((p: any) => p.name === 'Secretary')?.prompt)
      );
      expect(stored).toBe(secretaryPrompt);
      await body(win).getByRole('button', { name: 'Back to Personas' }).click();
    });

    // New persona → fill → Save → reopen.
    await kit.step('persona-new-menu', async () => {
      await body(win).getByRole('button', { name: 'New', exact: true }).click();
      await expect(win.getByRole('menuitem', { name: /Assistant/ })).toBeVisible();
    });
    await shoot('personas-new-menu', async () => {
      await expect(win.getByRole('menu')).toBeVisible();
      await expect(win.getByRole('menuitem', { name: /Coding agent/ })).toBeVisible();
    });
    await kit.step('persona-new-fill', async () => {
      await win.getByRole('menuitem', { name: /Assistant/ }).click();
      await expect(body(win).getByText('Not saved yet')).toBeVisible();
      await body(win).getByRole('textbox', { name: 'Persona name' }).fill(NEW_PERSONA);
      await editorTab(win, 'Role');
      await body(win).getByRole('textbox', { name: 'Role prompt' }).fill(NEW_PERSONA_PROMPT);
      await editorTab(win, 'Access');
      await body(win).getByRole('spinbutton', { name: 'Send budget: mails it may start between yours' }).fill('5');
      await editorTab(win, 'Role');
    });
    await shoot('persona-new-filled', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Persona name' })).toHaveValue(NEW_PERSONA);
      await expect(body(win).getByText('Not saved yet')).toBeVisible();
      await expect(body(win).getByText('Unsaved changes')).toBeVisible();
    });
    await kit.step('persona-new-save', async () => {
      await body(win).getByRole('button', { name: 'Save', exact: true }).click();
      await expect(body(win).getByText(`Mail it as “${NEW_PERSONA}”`)).toBeVisible();
      await body(win).getByRole('button', { name: 'Back to Personas' }).click();
      await expect(body(win).locator('.ld-row-name', { hasText: NEW_PERSONA })).toBeVisible();
    });
    await shoot('personas-list-with-new', async () => {
      await expectSub(win, 'Personas');
      await expect(body(win).locator('.ld-row-name', { hasText: NEW_PERSONA })).toBeVisible();
    });
    await kit.step('persona-new-reopen', async () => {
      await body(win).getByText(NEW_PERSONA, { exact: true }).click();
      await editorTab(win, 'Role');
      await expect(body(win).getByRole('textbox', { name: 'Persona name' })).toHaveValue(NEW_PERSONA);
      await expect(body(win).getByRole('textbox', { name: 'Role prompt' })).toHaveValue(NEW_PERSONA_PROMPT);
      await editorTab(win, 'Access');
      await expect(body(win).getByRole('spinbutton', { name: 'Send budget: mails it may start between yours' })).toHaveValue('5');
      await editorTab(win, 'Role');
    });
    await shoot('persona-new-reopened', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Persona name' })).toHaveValue(NEW_PERSONA);
      await expect(body(win).getByText(`Mail it as “${NEW_PERSONA}”`)).toBeVisible();
      await expect(body(win).getByText('Unsaved changes')).toHaveCount(0);
    });

    // Delete confirm: Escape should back out of it and keep focus on the opener.
    await kit.step('persona-delete-escape', async () => {
      const del = body(win).getByRole('button', { name: 'Delete persona', exact: true });
      await del.focus();
      await win.keyboard.press('Enter');
      const confirm = body(win).getByRole('button', { name: 'Delete persona?' });
      await expect(confirm).toBeVisible();
      const afterOpen = await focusInfo(win);
      await win.keyboard.press('Escape');
      await win.waitForTimeout(200);
      const stillArmed = await confirm.isVisible();
      const afterEsc = await focusInfo(win);
      kit.notes.personaDeleteConfirm = { focusAfterArming: afterOpen, armedAfterEscape: stillArmed, focusAfterEscape: afterEsc };
      if (afterOpen === '(body)') kit.problems.push('persona Delete: arming the in-place confirm drops focus to <body>');
      if (stillArmed) kit.problems.push('persona Delete: Escape does not cancel the armed "Delete persona?" confirm');
      if (afterEsc !== 'Delete persona' && afterEsc !== 'Delete persona?')
        kit.problems.push(`persona Delete: after Escape focus is on "${afterEsc}", not the Delete button`);
      // Let it disarm on its own (4 s) so nothing is deleted.
      await expect(body(win).getByRole('button', { name: 'Delete persona', exact: true })).toBeVisible({ timeout: 6000 });
      await body(win).getByRole('button', { name: 'Back to Personas' }).click();
    });

    // ---------------- People ----------------
    await kit.step('people', async () => {
      await sub(win, 'People');
      await expect(body(win).getByText('No people yet', { exact: false })).toBeVisible();
    });
    await shoot('people-empty', async () => {
      await expectSub(win, 'People');
      await expect(body(win).getByText('No people yet', { exact: false })).toBeVisible();
    });
    await kit.step('person-new', async () => {
      await body(win).getByRole('button', { name: 'New person' }).click();
      await body(win).getByRole('textbox', { name: 'Name', exact: true }).fill(PERSON);
      await body(win).getByLabel('Who they are to you').fill('Accountant at Kováčová & partners, handles VAT and payroll');
      await body(win).getByLabel('Also called').fill('Janka, pani Kováčová');
      await body(win).getByLabel('Notes').fill('Prefers mail over calls. Needs the quarterly figures by the 15th.');
    });
    await shoot('person-new-filled', async () => {
      await expect(body(win).getByText('Not saved yet')).toBeVisible();
      await expect(body(win).getByLabel('Also called')).toHaveValue('Janka, pani Kováčová');
    });
    await kit.step('person-save', async () => {
      await body(win).getByRole('button', { name: 'Save', exact: true }).click();
      await expect
        .poll(() => win.evaluate(() => (window as any).stem.listPeople()))
        .toMatchObject([{ name: PERSON, aliases: ['Janka', 'pani Kováčová'] }]);
      await body(win).getByRole('button', { name: 'Back to People' }).click();
    });
    await shoot('people-list', async () => {
      await expectSub(win, 'People');
      await expect(body(win).locator('.ld-row-name', { hasText: PERSON })).toBeVisible();
    });
    await kit.step('person-reopen', async () => {
      await body(win).getByText(PERSON, { exact: true }).click();
      await expect(body(win).getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(PERSON);
      await expect(body(win).getByLabel('Also called')).toHaveValue('Janka, pani Kováčová');
      await expect(body(win).getByLabel('Notes')).toHaveValue('Prefers mail over calls. Needs the quarterly figures by the 15th.');
    });
    await shoot('person-reopened', async () => {
      await expect(body(win).getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).getByLabel('Who they are to you')).toHaveValue(/Accountant/);
    });
    await kit.step('person-facts', async () => editorTab(win, /^Facts/));
    await shoot('person-facts', async () => {
      await expect(body(win).getByRole('tab', { name: /^Facts/ })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).getByText(FACTS[5]!, { exact: false })).toBeVisible();
    });
    await kit.step('person-back', async () => body(win).getByRole('button', { name: 'Back to People' }).click());

    // ---------------- Sources ----------------
    await kit.step('sources-files', async () => {
      await rail(win, 'Sources — files & connected folders');
      await sub(win, 'Connected folders');
      await sub(win, 'Files');
      await scrollInspector(win, 'top');
    });
    await shoot('sources-files', async () => {
      await expectSub(win, 'Files');
      await expect(body(win).getByText(LONG_FILE, { exact: true })).toBeVisible();
      await expect(body(win).getByText('Top level', { exact: true })).toBeVisible();
      await expect(body(win).getByText('Recipes', { exact: true })).toBeVisible();
    });

    await kit.step('sources-folders', async () => sub(win, 'Connected folders'));
    await shoot('sources-folders-empty', async () => {
      await expectSub(win, 'Connected folders');
      await expect(body(win).getByText('Connect a folder, like an Obsidian vault', { exact: false })).toBeVisible();
    });

    // Keyboard: the Add folder menu closes on Escape and focus goes back to it.
    await kit.step('folders-menu-escape', async () => {
      const add = body(win).getByRole('button', { name: 'Add folder' });
      await add.focus();
      await win.keyboard.press('Enter');
      await expect(win.getByRole('menu')).toBeVisible();
      await win.keyboard.press('Escape');
      await expect(win.getByRole('menu')).toHaveCount(0);
      const f = await focusInfo(win);
      kit.notes.addFolderMenuEscape = { focusAfterEscape: f };
      if (f !== 'Add folder') kit.problems.push(`Add folder menu: after Escape focus is on "${f}", not the Add folder button`);
    });

    // Wizard Escape: closes and focus returns to the opener.
    await kit.step('wizard-escape', async () => {
      await body(win).getByRole('button', { name: 'Add folder' }).click();
      await win.getByRole('menuitem', { name: /Something else/ }).click();
      const wizard = win.getByRole('dialog', { name: 'Connect a folder' });
      await expect(wizard).toBeVisible();
      await win.keyboard.press('Escape');
      await expect(wizard).toHaveCount(0);
      const f = await focusInfo(win);
      kit.notes.wizardEscape = { closed: true, focusAfterEscape: f };
      if (f !== 'Add folder') kit.problems.push(`Connect-a-folder wizard: after Escape focus is on "${f}", not the Add folder button`);
    });

    await kit.step('folders-add-menu', async () => {
      await body(win).getByRole('button', { name: 'Add folder' }).click();
      await expect(win.getByRole('menuitem', { name: /Something else/ })).toBeVisible();
    });
    await shoot('folders-add-menu', async () => {
      await expect(win.getByRole('menu')).toBeVisible();
      await expect(win.getByRole('menuitem', { name: /Notes vault/ })).toBeVisible();
    });

    const wizard = win.getByRole('dialog', { name: 'Connect a folder' });
    const wizardStep = (n: string) => wizard.locator('.wizard-steps li[aria-current="step"]', { hasText: n });
    await kit.step('wizard-open', async () => {
      await win.getByRole('menuitem', { name: /Something else/ }).click();
      await expect(wizard).toBeVisible();
    });
    await shoot('wizard-1-folder-empty', async () => {
      await expect(wizardStep('Folder')).toBeVisible();
      await expect(wizard.getByRole('textbox', { name: 'Folder path' })).toHaveValue('');
      await expect(wizard.getByRole('button', { name: 'Next' })).toBeDisabled();
    });
    await kit.step('wizard-fill', async () => {
      await wizard.getByRole('textbox', { name: 'Folder path' }).fill(folderPath);
      await expect(wizard.getByRole('textbox', { name: 'Folder name' })).toHaveValue(FOLDER_LEAF);
      await wizard.getByRole('textbox', { name: 'What the folder holds' }).fill('Quarterly figures, VAT workings and the client’s signed reports.');
      await wizard.getByRole('button', { name: /Documents/ }).click();
      await expect(wizard.getByRole('button', { name: /Documents/ })).toHaveAttribute('aria-pressed', 'true');
    });
    await shoot('wizard-1-folder-filled', async () => {
      await expect(wizard.getByRole('textbox', { name: 'Folder path' })).toHaveValue(folderPath);
      await expect(wizard.getByRole('button', { name: 'Next' })).toBeEnabled();
    });
    await kit.step('wizard-next-1', async () => {
      await wizard.getByRole('button', { name: 'Next' }).click();
      await expect(wizardStep('Access')).toBeVisible();
    });
    await shoot('wizard-2-access', async () => {
      await expect(wizardStep('Access')).toBeVisible();
      await expect(wizard.getByRole('button', { name: /Read-only/ })).toHaveAttribute('aria-pressed', 'true');
    });
    await kit.step('wizard-next-2', async () => {
      await wizard.getByRole('button', { name: 'Next' }).click();
      await expect(wizardStep('Memory')).toBeVisible();
    });
    await shoot('wizard-3-memory', async () => {
      await expect(wizardStep('Memory')).toBeVisible();
      await expect(wizard.getByText('Should Stem remember what it reads here?')).toBeVisible();
      await expect(wizard.getByRole('button', { name: 'Connect' })).toBeVisible();
    });
    await kit.step('wizard-connect', async () => {
      await wizard.getByRole('button', { name: 'Connect' }).click();
      await expect(wizard).toHaveCount(0);
      await expect
        .poll(() => win.evaluate(() => (window as any).stem.listConnectedFolders().then((l: any[]) => l.map((f) => f.label))))
        .toContain(FOLDER_LEAF);
      // The stored path is the folder we typed (macOS may resolve /var to /private/var).
      const stored = await win.evaluate(() => (window as any).stem.listConnectedFolders().then((l: any[]) => l[0].path as string));
      expect(stored.endsWith(folderPath.replace(/^\/private/, ''))).toBe(true);
    });

    // A freshly connected folder may land straight in its editor; normalise to the list.
    await kit.step('folders-list', async () => {
      const back = body(win).getByRole('button', { name: 'Back to Connected folders' });
      if (await back.isVisible()) await back.click();
      await expect(body(win).locator('.ld-row-name', { hasText: FOLDER_LEAF })).toBeVisible();
    });
    await shoot('folders-list', async () => {
      await expectSub(win, 'Connected folders');
      await expect(body(win).locator('.ld-row-name', { hasText: FOLDER_LEAF })).toBeVisible();
    });

    await kit.step('folder-editor', async () => {
      await body(win).locator('.ld-row-name', { hasText: FOLDER_LEAF }).click();
      await editorTab(win, 'About');
    });
    await shoot('folder-editor-about', async () => {
      await expect(body(win).getByRole('tab', { name: 'About' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).getByLabel('Kind')).toHaveValue('docs');
    });
    await kit.step('folder-edit', async () => {
      await body(win).getByLabel('Kind').selectOption('notes');
      await editorTab(win, 'Access');
      await body(win).getByRole('switch', { name: 'Writable' }).click();
    });
    await shoot('folder-editor-access-dirty', async () => {
      await expect(body(win).getByRole('switch', { name: 'Writable' })).toHaveAttribute('aria-checked', 'true');
      await expect(body(win).getByText('Unsaved changes')).toBeVisible();
    });
    await kit.step('folder-save-reopen', async () => {
      await body(win).getByRole('button', { name: 'Save', exact: true }).click();
      await expect
        .poll(() => win.evaluate(() => (window as any).stem.listConnectedFolders().then((l: any[]) => l[0])))
        .toMatchObject({ mode: 'readwrite', kind: 'notes' });
      await body(win).getByRole('button', { name: 'Back to Connected folders' }).click();
      await body(win).locator('.ld-row-name', { hasText: FOLDER_LEAF }).click();
      await editorTab(win, 'About');
      await expect(body(win).getByLabel('Kind')).toHaveValue('notes');
      await editorTab(win, 'Access');
      await expect(body(win).getByRole('switch', { name: 'Writable' })).toHaveAttribute('aria-checked', 'true');
    });
    await shoot('folder-editor-saved-access', async () => {
      await expect(body(win).getByRole('switch', { name: 'Writable' })).toHaveAttribute('aria-checked', 'true');
      await expect(body(win).getByText('Unsaved changes')).toHaveCount(0);
    });
    await kit.step('folder-search-tab', async () => editorTab(win, 'Search & learning'));
    await shoot('folder-editor-search', async () => {
      await expect(body(win).getByRole('tab', { name: 'Search & learning' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).locator('.ld-toggle', { hasText: 'Search index' }).getByRole('switch')).toBeVisible();
    });
    await kit.step('folder-back', async () => body(win).getByRole('button', { name: 'Back to Connected folders' }).click());

    // ---------------- Scheduled tasks ----------------
    await kit.step('tasks', async () => {
      await rail(win, 'Scheduled tasks');
      await scrollInspector(win, 'top');
    });
    await shoot('tasks-list', async () => {
      await expect(body(win).getByText(LONG_TASK_PROMPT)).toBeVisible();
      await expect(body(win).getByText('Needs attention', { exact: false })).toBeVisible();
      await expect(body(win).getByText('Paused', { exact: false }).first()).toBeVisible();
    });
    await kit.step('task-editor', async () => {
      await body(win).getByText(LONG_TASK_PROMPT).click();
      await editorTab(win, 'Prompt');
    });
    await shoot('task-editor-prompt', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Task prompt' })).toHaveValue(LONG_TASK_PROMPT);
      await expect(body(win).getByRole('switch', { name: 'Active' })).toBeVisible();
    });
    await kit.step('task-schedule', async () => editorTab(win, 'Schedule'));
    await shoot('task-editor-schedule', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Cron schedule' })).toHaveValue('0 8 * * 1-5');
    });
    await kit.step('task-runs', async () => editorTab(win, 'Runs'));
    await shoot('task-editor-runs', async () => {
      await expect(body(win).locator('.ld-run')).toHaveCount(3);
      await expect(body(win).getByText('The model provider timed out after 120 s.')).toBeVisible();
    });
    await kit.step('task-failed', async () => {
      await body(win).locator('.ld-back').click();
      await body(win).locator('.ld-row-name', { hasText: 'Check the release page for a new version' }).click();
      await editorTab(win, 'Prompt');
    });
    await shoot('task-editor-failed', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Task prompt' })).toHaveValue('Check the release page for a new version');
    });
    await kit.step('task-back', async () => body(win).locator('.ld-back').click());

    // ---------------- Zoomed pass (125 %) ----------------
    await zoomMain(app, 1.25);
    kit.zoom = 1.25;
    const zshot = async (state: string, check: () => Promise<void>) => {
      await resizeMain(app, 1000, 700);
      kit.setSize(1000, 700);
      await win.waitForTimeout(400);
      await kit.capture(win, state, check);
      // Playwright's page screenshot and Electron's page zoom disagree about the
      // viewport, so also keep what the window really paints (capturePage), and
      // record the CSS viewport the zoomed page lays out in.
      const native = await app.evaluate(async ({ BrowserWindow }) => {
        const b = BrowserWindow.getAllWindows().find((w) => !/quickchat|hud/.test(w.webContents.getURL()))!;
        return (await b.webContents.capturePage()).toPNG().toString('base64');
      });
      writeFileSync(join(kit.out, kit.size, `manage-${state}-zoom125-native.png`), Buffer.from(native, 'base64'));
      (kit.notes.zoomViewport ??= {} as Record<string, unknown>);
      (kit.notes.zoomViewport as Record<string, unknown>)[state] = await win.evaluate(() => ({
        innerWidth,
        innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        dpr: devicePixelRatio
      }));
    };
    await kit.step('zoom-persona', async () => {
      await rail(win, 'Personas & people');
      await sub(win, 'Personas');
      await body(win).getByText('Secretary', { exact: true }).click();
      await editorTab(win, 'Access');
    });
    await zshot('persona-builtin-access', async () => {
      await expect(body(win).getByRole('tab', { name: 'Access' })).toHaveAttribute('aria-selected', 'true');
      await expect(body(win).getByRole('textbox', { name: 'Persona name' })).toHaveValue('Secretary');
    });
    await kit.step('zoom-persona-role', async () => editorTab(win, 'Role'));
    await zshot('persona-builtin-role', async () => {
      await expect(body(win).getByRole('textbox', { name: 'Role prompt' })).toBeVisible();
    });
    await kit.step('zoom-folders', async () => {
      await body(win).getByRole('button', { name: 'Back to Personas' }).click();
      await rail(win, 'Sources — files & connected folders');
      await sub(win, 'Connected folders');
    });
    await zshot('folders-list', async () => {
      await expectSub(win, 'Connected folders');
      await expect(body(win).locator('.ld-row-name', { hasText: FOLDER_LEAF })).toBeVisible();
    });
    await kit.step('zoom-folder-editor', async () => {
      await body(win).locator('.ld-row-name', { hasText: FOLDER_LEAF }).click();
      await editorTab(win, 'Search & learning');
    });
    await zshot('folder-editor-search', async () => {
      await expect(body(win).locator('.ld-toggle', { hasText: 'Search index' }).getByRole('switch')).toBeVisible();
    });
    await zoomMain(app, 1);
    kit.zoom = 1;
    await resizeMain(app, 1440, 900);
  } finally {
    if (launched) await closeApp(launched);
  }
  kit.finish();
});

