// The update check's two decisions a unit can hold still: what a GitHub
// `/releases/latest` redirect does and doesn't name, and that a dev run (the
// stub's `isPackaged: false`) is mode `none` — a timer that never starts and a
// check that answers without reaching for the network.

import { describe, expect, it } from 'vitest';
import { clearStaleShipItState, createUpdates, electronUpdaterInstance, parseLatestRelease, updateModeFor, type UpdateModeFacts } from '../../src/desktop/updates';

describe('parseLatestRelease', () => {
  it('reads the tag out of the redirect, with or without the v', () => {
    expect(parseLatestRelease('https://github.com/join3r/stem/releases/tag/v0.4.0')).toEqual({
      version: '0.4.0',
      url: 'https://github.com/join3r/stem/releases/tag/v0.4.0'
    });
    expect(parseLatestRelease('https://github.com/join3r/stem/releases/tag/0.4.0')?.version).toBe('0.4.0');
  });

  it('rebuilds the URL rather than trusting the wire', () => {
    // A redirect through some other host still yields a github.com/join3r/stem
    // address — the tag is the only thing taken from the header.
    expect(parseLatestRelease('https://evil.example.com/releases/tag/v9.9.9')?.url).toBe(
      'https://github.com/join3r/stem/releases/tag/v9.9.9'
    );
  });

  it('refuses anything that does not name a version tag', () => {
    // A repo with no releases redirects nowhere useful; an error page has no tag.
    expect(parseLatestRelease(null)).toBeNull();
    expect(parseLatestRelease('')).toBeNull();
    expect(parseLatestRelease('https://github.com/join3r/stem/releases')).toBeNull();
    expect(parseLatestRelease('https://github.com/join3r/stem/releases/tag/nightly')).toBeNull();
    expect(parseLatestRelease('https://github.com/join3r/stem/releases/tag/v1.0.0/extra')).toBeNull();
  });
});

describe('updateModeFor', () => {
  const packaged: UpdateModeFacts = {
    packaged: true,
    e2e: false,
    platform: 'darwin',
    appImage: undefined,
    inApplicationsFolder: true
  };

  it('self-updates a mac build installed in an Applications folder', () => {
    expect(updateModeFor(packaged)).toBe('auto');
  });

  it('only points a mac build at the page when Squirrel has nowhere to write', () => {
    // Straight off the mounted dmg, or translocated out of Downloads.
    expect(updateModeFor({ ...packaged, inApplicationsFolder: false })).toBe('manual');
  });

  it('self-updates an AppImage and leaves a deb to dpkg', () => {
    const linux = { ...packaged, platform: 'linux' as const, inApplicationsFolder: false };
    expect(updateModeFor({ ...linux, appImage: '/home/u/Stem.AppImage' })).toBe('auto');
    expect(updateModeFor(linux)).toBe('manual');
  });

  it('self-updates the Windows installer', () => {
    expect(updateModeFor({ ...packaged, platform: 'win32', inApplicationsFolder: false })).toBe('auto');
  });

  it('never updates a dev run or a test', () => {
    expect(updateModeFor({ ...packaged, packaged: false })).toBe('none');
    expect(updateModeFor({ ...packaged, e2e: true })).toBe('none');
  });
});

describe('a dev run', () => {
  it('is mode none: nothing to update, and a check says so without looking', async () => {
    const pushed: unknown[] = [];
    const updates = createUpdates({ send: (s) => pushed.push(s), openExternal: () => undefined });

    expect(updates.status().mode).toBe('none');
    expect((await updates.check()).state).toBe('idle');
    await updates.install(); // a no-op, not a throw
    expect(pushed).toEqual([]); // nothing moved, so nothing was announced
    updates.close();
  });
});

describe('electronUpdaterInstance', () => {
  type Mod = Parameters<typeof electronUpdaterInstance>[0];
  const updater = { checkForUpdates: () => null } as unknown as Mod['autoUpdater'];

  it('finds the updater on default, where Electron\'s ESM import of the CommonJS package puts it', () => {
    // The shape Node gives: the getter is invisible to named-export detection.
    const mod = { default: { autoUpdater: updater } } as unknown as Mod;
    expect(electronUpdaterInstance(mod)).toBe(updater);
  });

  it('accepts a named export too, and refuses a module with neither', () => {
    expect(electronUpdaterInstance({ autoUpdater: updater } as unknown as Mod)).toBe(updater);
    expect(() => electronUpdaterInstance({} as Mod)).toThrow(/no autoUpdater/);
  });
});

describe('clearStaleShipItState', () => {
  type Call = [string, string[]];
  function fakeRun(opts: { ps?: string; hasState: boolean }) {
    const calls: Call[] = [];
    const run = async (cmd: string, args: string[]) => {
      calls.push([cmd, args]);
      if (cmd === '/bin/ps') return { stdout: opts.ps ?? '/sbin/launchd\n' };
      if (args[1] === 'read' && !opts.hasState) throw new Error('Domain com.join3r.stem.ShipIt does not exist');
      return { stdout: '' };
    };
    return { run, calls };
  }

  it('deletes a leftover resume record when ShipIt is idle', async () => {
    const { run, calls } = fakeRun({ hasState: true });
    expect(await clearStaleShipItState(run, 'com.join3r.stem.ShipIt', '/Applications/Stem.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt')).toBe('cleared');
    expect(calls.at(-1)).toEqual(['/usr/bin/defaults', ['-currentHost', 'delete', 'com.join3r.stem.ShipIt']]);
  });

  it('does nothing when there is no record', async () => {
    const { run, calls } = fakeRun({ hasState: false });
    expect(await clearStaleShipItState(run, 'com.join3r.stem.ShipIt', '/Applications/Stem.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt')).toBe('clean');
    expect(calls.some(([, args]) => args.includes('delete'))).toBe(false);
  });

  it("leaves a running ShipIt's state alone", async () => {
    const { run, calls } = fakeRun({
      hasState: true,
      ps: '/Applications/Stem.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt com.join3r.stem.ShipIt /x\n'
    });
    expect(await clearStaleShipItState(run, 'com.join3r.stem.ShipIt', '/Applications/Stem.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt')).toBe('busy');
    expect(calls).toHaveLength(1);
  });

  it("ignores another app's ShipIt", async () => {
    const { run } = fakeRun({
      hasState: true,
      ps: '/Applications/Slack.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt com.tinyspeck.slackmacgap.ShipIt\n'
    });
    expect(await clearStaleShipItState(run, 'com.join3r.stem.ShipIt', '/Applications/Stem.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt')).toBe('cleared');
  });
});
