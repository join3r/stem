// Shared helpers for the visual matrix specs (tests/e2e/visual-*.spec.ts).
//
// Each spec drives one area of the built app against the hermetic fake backend
// in a throwaway profile, and for every state it reaches: asserts the state is
// really on screen, screenshots it in Light and Dark at each window size, and
// measures text contrast, control-boundary/icon contrast and horizontal
// overflow. Problems are collected and fail the test at the end (kit.finish),
// so a navigation that silently misses its target cannot pass as coverage.
//
//   STEM_VISUAL_MATRIX_DIR=/tmp/stem-matrix STEM_VISUAL_MATRIX_TAG=after \
//     npx playwright test tests/e2e/visual-*.spec.ts --output=/tmp/stem-matrix/pw
//
// Output: <dir>/<tag>/<size>/<area>-<state>-<theme>.png and <dir>/<tag>/<area>.json.
// The specs skip themselves unless STEM_VISUAL_MATRIX_DIR is set.
import { expect, type ElectronApplication, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MATRIX_DIR = process.env.STEM_VISUAL_MATRIX_DIR;
export const MATRIX_TAG = process.env.STEM_VISUAL_MATRIX_TAG || 'current';
export const THEMES = ['light', 'dark'] as const;
/** Window sizes every state is captured at. 720 wide checks the narrow layout. */
export const SIZES: [number, number][] = (process.env.STEM_VISUAL_MATRIX_SIZES || '1440x900,1000x700,720x800')
  .split(',')
  .map((s) => s.split('x').map(Number) as [number, number]);

export interface StateRecord {
  state: string;
  size: string;
  zoom: number;
  textContrast: Record<string, unknown[]>;
  boundaryContrast: Record<string, unknown[]>;
  overflow: boolean;
}

export async function resizeMain(app: ElectronApplication, w: number, h: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    for (const b of BrowserWindow.getAllWindows()) {
      const url = b.webContents.getURL();
      if (url.includes('quickchat') || url.includes('hud')) continue;
      b.setMinimumSize(Math.min(w, 600), Math.min(h, 500));
      b.setContentSize(w, h);
    }
  }, [w, h] as [number, number]);
}

/** Page zoom on the main window: 1.25 stands in for "larger text" (every size is in px). */
export async function zoomMain(app: ElectronApplication, factor: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, f) => {
    for (const b of BrowserWindow.getAllWindows()) {
      const url = b.webContents.getURL();
      if (url.includes('quickchat') || url.includes('hud')) continue;
      b.webContents.setZoomFactor(f);
    }
  }, factor);
}

/** The app process, when set: theme switches also set nativeTheme, as picking a
 *  theme in Settings does, so native materials (Quick Chat, HUD) match. */
let nativeApp: ElectronApplication | null = null;
export function useNativeTheme(app: ElectronApplication | null): void {
  nativeApp = app;
}

export async function setTheme(win: Page, theme: string): Promise<void> {
  if (nativeApp) {
    await nativeApp
      .evaluate(({ nativeTheme }, t) => {
        nativeTheme.themeSource = t as 'light' | 'dark';
      }, theme)
      .catch(() => {});
  }
  await win.evaluate((t) => {
    // Measure settled colours, not a transition caught halfway through the theme
    // switch (a switch's track fades its background over --motion-med).
    if (!document.getElementById('visual-kit-still')) {
      const st = document.createElement('style');
      st.id = 'visual-kit-still';
      st.textContent = '*, *::before, *::after { transition: none !important; }';
      document.head.appendChild(st);
    }
    document.documentElement.setAttribute('data-theme', t);
  }, theme);
  await win.waitForTimeout(120);
}

/** Scroll the side panel's real scroller (.inspector-scroll) and prove the end is on screen. */
export async function scrollInspector(win: Page, where: 'top' | 'bottom'): Promise<void> {
  const ok = await win.evaluate(async (w) => {
    const sc = document.querySelector('.inspector-scroll') as HTMLElement | null;
    if (!sc) return 'no .inspector-scroll';
    sc.scrollTop = w === 'top' ? 0 : sc.scrollHeight;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    if (w === 'top') return sc.scrollTop === 0 ? 'ok' : 'not at top';
    if (sc.scrollHeight <= sc.clientHeight + 2) return 'ok';
    return sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2 ? 'ok' : `stuck at ${sc.scrollTop}/${sc.scrollHeight}`;
  }, where);
  expect(ok, `inspector scroll to ${where}`).toBe('ok');
}

// Contrast of visible text against the background it actually sits on
// (ancestor backgrounds composited, opacity applied). Conservative where the
// backdrop varies: every stop of a gradient fill, and for the transparent
// Quick Chat/HUD windows both a white and a black desktop behind the material. AA: 4.5:1, or 3:1 for large text.
// Boundary contrast: inputs, selects, text areas, switches and search boxes
// against their surroundings, plus SVG icons in buttons, at 3:1 (WCAG 1.4.11).
async function measure(win: Page): Promise<{ text: unknown[]; boundary: unknown[] }> {
  return win.evaluate(() => {
    const parse = (c: string): [number, number, number, number] | null => {
      let m = c.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
      if (m) return [+m[1]!, +m[2]!, +m[3]!, m[4] === undefined ? 1 : +m[4]];
      m = c.match(/color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)/);
      if (m) return [+m[1]! * 255, +m[2]! * 255, +m[3]! * 255, m[4] === undefined ? 1 : +m[4]];
      return null;
    };
    const over = (top: number[], bot: number[]) => {
      const a = top[3]!;
      return [0, 1, 2].map((i) => top[i]! * a + bot[i]! * (1 - a)).concat(1);
    };
    const lum = (c: number[]) => {
      const f = (v: number) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
    };
    const ratio = (a: number[], b: number[]) => {
      const l1 = lum(a), l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const fillOf = (e: Element): [number, number, number, number] | null => {
      const st = getComputedStyle(e);
      const grad = st.backgroundImage.includes('gradient')
        ? st.backgroundImage.match(/(rgba?\([^)]*\)|color\(srgb[^)]*\))/)
        : null;
      return parse(grad ? grad[1]! : st.backgroundColor);
    };
    // Every colour a gradient fill passes through, not just its first stop.
    const stopsOf = (e: Element): [number, number, number, number][] => {
      const st = getComputedStyle(e);
      if (st.backgroundImage.includes('gradient')) {
        const all = [...st.backgroundImage.matchAll(/(rgba?\([^)]*\)|color\(srgb[^)]*\))/g)].map((m) => parse(m[1]!)).filter(Boolean);
        if (all.length) return all as [number, number, number, number][];
      }
      const b = parse(st.backgroundColor);
      return b ? [b] : [];
    };
    // Quick Chat and the HUD are transparent windows over native vibrancy,
    // whose colour depends on the desktop behind them: judge their text
    // against both extremes (white and black) and keep the worse result.
    const vibrancy = document.body.classList.contains('qc-body') || document.body.classList.contains('hud-body');
    /** Every backdrop the element can actually sit on (gradient stops × vibrancy extremes). */
    const bgsOf = (el: Element | null): number[][] => {
      const chain: [number, number, number, number][][] = [];
      for (let e: Element | null = el; e; e = e.parentElement) {
        const stops = stopsOf(e).filter((b) => b[3] > 0);
        if (stops.length) {
          chain.push(stops);
          if (stops.every((b) => b[3] >= 1)) break;
        }
      }
      let accs: number[][] = vibrancy ? [[255, 255, 255, 1], [0, 0, 0, 1]] : [[255, 255, 255, 1]];
      for (let i = chain.length - 1; i >= 0; i--) {
        const next: number[][] = [];
        for (const stop of chain[i]!) for (const acc of accs) next.push(over(stop, acc));
        accs = next.slice(0, 16);
      }
      return accs;
    };
    const bgOf = (el: Element | null): number[] => bgsOf(el)[0]!;
    /** The worst contrast of a colour against every backdrop the element can sit on. */
    const worst = (fg: number[], el: Element | null) =>
      Math.min(...bgsOf(el).map((bg) => ratio(over(fg, bg), bg)));
    const opacityOf = (el: Element) => {
      let o = 1;
      for (let e: Element | null = el; e; e = e.parentElement) o *= +getComputedStyle(e).opacity;
      return o;
    };
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false;
      if (el.closest('[hidden], [aria-hidden="true"], .insp-tab-tip')) return false;
      return getComputedStyle(el).visibility !== 'hidden';
    };
    const label = (el: Element) => (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 40);
    const cls = (el: Element) => (typeof el.className === 'string' ? el.className : el.tagName).slice(0, 60);

    const text: unknown[] = [];
    const seen = new Set<Element>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || seen.has(el) || !n.textContent?.trim() || !visible(el)) continue;
      seen.add(el);
      const op = opacityOf(el);
      if (op < 0.05) continue;
      const cs = getComputedStyle(el);
      const fg = parse(cs.color);
      if (!fg) continue;
      const r = worst([fg[0], fg[1], fg[2], fg[3] * op], el);
      const size = parseFloat(cs.fontSize);
      const need = size >= 24 || (size >= 18.66 && +cs.fontWeight >= 700) ? 3 : 4.5;
      if (r < need) {
        text.push({
          text: n.textContent.trim().slice(0, 40),
          ratio: +r.toFixed(2),
          need,
          disabled: !!el.closest(':disabled, [aria-disabled="true"]'),
          cls: cls(el)
        });
      }
    }

    const boundary: unknown[] = [];
    const fields = document.querySelectorAll(
      'input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=hidden]), select, textarea, .switch, .set-search, .ld-search, .composer-field'
    );
    for (const el of fields) {
      if (!visible(el) || el.closest(':disabled')) continue;
      // A field inside a drawn box (composer, search boxes) is measured as the box.
      if (el.parentElement?.closest('.composer-field, .set-search, .ld-search, .mail-to-box')) continue;
      // Quick Chat's input is the whole overlay (the Spotlight idiom): the card is its boundary.
      if (el.classList.contains('qc-input')) continue;
      const cs = getComputedStyle(el);
      const back = bgOf(el.parentElement);
      const fill = fillOf(el);
      const own = fill && fill[3] > 0 ? over(fill, back) : back;
      const bw = Math.max(parseFloat(cs.borderTopWidth) || 0, parseFloat(cs.borderBottomWidth) || 0);
      const bc = parse(cs.borderTopColor);
      const edge = bw > 0 && bc && bc[3] > 0 ? ratio(over(bc, back), back) : 1;
      const body = ratio(own, back);
      // A field is findable if its edge or its fill separates it from the
      // surroundings; borderless selects show their value as text instead.
      const best = Math.max(edge, body);
      // A borderless field inside a drawn box (a letter, a reply card, a search
      // pill) is identified by that box: accept the nearest bordered ancestor.
      let boxed = 0;
      if (best < 3 && bw === 0) {
        for (let a = el.parentElement, i = 0; a && i < 4 && !boxed; a = a.parentElement, i++) {
          const acs = getComputedStyle(a);
          const aw = parseFloat(acs.borderTopWidth) || 0;
          const ac = parse(acs.borderTopColor);
          if (aw > 0 && ac && ac[3] > 0) {
            const outside = bgOf(a.parentElement);
            boxed = ratio(over(ac, outside), outside);
          }
        }
      }
      if (Math.max(best, boxed) < 3 && !(el.tagName === 'SELECT' && bw === 0)) {
        boundary.push({ what: cls(el) || el.tagName, label: label(el), edge: +edge.toFixed(2), fill: +body.toFixed(2) });
      }
    }
    for (const svg of document.querySelectorAll('button svg, a svg, [role=button] svg')) {
      if (!visible(svg)) continue;
      const host = svg.closest('button, a, [role=button]')!;
      if (host.closest(':disabled')) continue;
      const cs = getComputedStyle(svg);
      const stroke = parse(cs.stroke !== 'none' ? cs.stroke : cs.color) || parse(cs.color);
      if (!stroke) continue;
      const r = worst([stroke[0], stroke[1], stroke[2], stroke[3] * opacityOf(svg)], host);
      if (r < 3) boundary.push({ what: 'icon', label: label(host), ratio: +r.toFixed(2) });
    }
    return { text, boundary };
  });
}

async function overflow(win: Page): Promise<boolean> {
  return win.evaluate(() => {
    if (document.documentElement.scrollWidth > innerWidth + 1) return true;
    return [...document.querySelectorAll('.inspector-scroll, .manage-body, .messages, .composer, .modal, [role=dialog]')].some(
      (e) => getComputedStyle(e).overflowX !== 'visible' && (e as HTMLElement).scrollWidth > (e as HTMLElement).clientWidth + 1
    );
  });
}

/** Collects screenshots, measurements and problems for one area. */
export class VisualKit {
  readonly out: string;
  readonly records: StateRecord[] = [];
  readonly problems: string[] = [];
  readonly notes: Record<string, unknown> = {};
  size = '1440x900';
  zoom = 1;

  constructor(readonly area: string) {
    this.out = join(MATRIX_DIR!, MATRIX_TAG);
    mkdirSync(this.out, { recursive: true });
  }

  setSize(w: number, h: number): void {
    this.size = `${w}x${h}`;
    mkdirSync(join(this.out, this.size), { recursive: true });
  }

  /**
   * Capture the state the page is in, in both themes. `check` asserts the state
   * is really showing; a failed check is recorded as a problem (and the shots
   * are still taken, so the evidence shows what was there instead).
   */
  async capture(win: Page, state: string, check?: () => Promise<void>): Promise<void> {
    const name = `${this.area}-${state}${this.zoom !== 1 ? `-zoom${Math.round(this.zoom * 100)}` : ''}`;
    if (check) {
      try {
        await check();
      } catch (e) {
        this.problems.push(`${this.size} ${name}: state check failed: ${String(e).split('\n')[0]}`);
      }
    }
    const rec: StateRecord = { state, size: this.size, zoom: this.zoom, textContrast: {}, boundaryContrast: {}, overflow: false };
    for (const theme of THEMES) {
      await setTheme(win, theme);
      await win.screenshot({ path: join(this.out, this.size, `${name}-${theme}.png`) });
      const m = await measure(win);
      rec.textContrast[theme] = m.text;
      rec.boundaryContrast[theme] = m.boundary;
      const bad = (m.text as { disabled: boolean }[]).filter((t) => !t.disabled);
      if (bad.length) this.problems.push(`${this.size} ${name} ${theme}: ${bad.length} low-contrast text: ${JSON.stringify(bad.slice(0, 3))}`);
      if (m.boundary.length) this.problems.push(`${this.size} ${name} ${theme}: ${m.boundary.length} low-contrast controls/icons: ${JSON.stringify(m.boundary.slice(0, 3))}`);
    }
    await setTheme(win, 'light');
    rec.overflow = await overflow(win);
    if (rec.overflow) this.problems.push(`${this.size} ${name}: horizontal overflow`);
    this.records.push(rec);
  }

  /** Run a step; a throw is a coverage failure, recorded with the step's name. */
  async step(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.problems.push(`${this.size} ${this.area}-${name}: step failed: ${String(e).split('\n')[0]}`);
    }
  }

  /** Write the report and fail if anything went wrong. */
  finish(): void {
    writeFileSync(
      join(this.out, `${this.area}.json`),
      JSON.stringify({ area: this.area, tag: MATRIX_TAG, records: this.records, notes: this.notes, problems: this.problems }, null, 2)
    );
    expect(this.problems, `${this.area}: problems (see ${this.area}.json)`).toEqual([]);
  }
}

/** Walk focus with Tab (or Shift+Tab) and report each stop's name and whether focus is visible. */
export async function tabWalk(win: Page, steps: number, shift = false): Promise<{ name: string; tag: string; visible: boolean }[]> {
  const out: { name: string; tag: string; visible: boolean }[] = [];
  for (let i = 0; i < steps; i++) {
    await win.keyboard.press(shift ? 'Shift+Tab' : 'Tab');
    out.push(
      await win.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return { name: '(body)', tag: 'BODY', visible: false };
        const ring = (e: Element) => {
          const cs = getComputedStyle(e);
          return (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== 'none';
        };
        const visible = ring(el) || (!!el.parentElement && ring(el.parentElement));
        const name = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').trim().slice(0, 40);
        return { name, tag: el.tagName, visible };
      })
    );
  }
  return out;
}
