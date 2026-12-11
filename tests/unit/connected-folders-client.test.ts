import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Client-connected folders: the registry half. A folder that lives on a paired
// desktop is registered with `path` = a server-side mirror directory (so
// everything downstream treats it like any other connected folder) and `origin`
// = where it really lives. These tests pin the registry rules: who may be an
// origin, label uniqueness, the always-protected mirror, and cleanup on
// disconnect.

const root = join(tmpdir(), `stem-cfolders-client-${process.pid}`);
process.env.STEM_CONNECTED_FOLDERS_STORE = join(root, 'connected-folders.json');
process.env.STEM_MIRRORS_DIR = join(root, 'mirrors');
process.env.STEM_DEVICES_FILE = join(root, 'devices.json');

import {
  addClientFolder,
  addConnectedFolders,
  listConnectedFolders,
  readStore,
  recordFolderSynced,
  removeConnectedFolder,
  updateConnectedFolder
} from '../../src/server/workspace/connected-folders';
import { enrichConnectedFolders } from '../../src/server/connected-folders/enrich';
import { buildConnectedFoldersContext, RECENT_SYNC_MS } from '../../src/server/connected-folders/inject';
import { forgetCachedDevices, mintDevice, revokeDevice } from '../../src/server/transport/auth';
import { mirrorRoot, mirrorsDir } from '../../src/server/workspace/paths';

let macId: string;

beforeEach(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  forgetCachedDevices();
  macId = (await mintDevice('MacBook', 'desktop')).device.id;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('addClientFolder', () => {
  it('registers the folder with a mirror path and survives a store round trip', async () => {
    await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    const { folders } = await readStore(); // fresh read: what coerce() lets through
    expect(folders).toHaveLength(1);
    const f = folders[0]!;
    expect(f.origin).toEqual({ deviceId: macId, clientPath: '/Users/v/notes' });
    expect(f.path).toBe(mirrorRoot(f.id));
    expect(f.label).toBe('notes');
    expect(f.mode).toBe('read');
    expect(existsSync(f.path)).toBe(true);
  });

  it('refuses an unpaired device, a phone, and a relative path', async () => {
    await expect(addClientFolder({ deviceId: 'nope', clientPath: '/x' })).rejects.toThrow(/not paired/);
    const phone = (await mintDevice('iPhone', 'mobile')).device.id;
    await expect(addClientFolder({ deviceId: phone, clientPath: '/x' })).rejects.toThrow(/phone/);
    await expect(addClientFolder({ deviceId: macId, clientPath: 'notes' })).rejects.toThrow(/absolute path/);
    // Nothing registered, and no mirror directory left behind by any refusal.
    expect((await readStore()).folders).toHaveLength(0);
    expect(existsSync(mirrorsDir()) ? (await import('node:fs')).readdirSync(mirrorsDir()) : []).toEqual([]);
  });

  it('is idempotent per (device, clientPath) and leaves no orphan mirror dir', async () => {
    await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    const { folders } = await readStore();
    expect(folders).toHaveLength(1);
    const { readdirSync } = await import('node:fs');
    // Exactly the one registered mirror — the duplicate add took its dir back.
    expect(readdirSync(mirrorsDir())).toEqual([folders[0]!.id]);
  });

  it('rejects a chosen label that is taken, suggesting a free one', async () => {
    await addConnectedFolders([root]); // label = basename(root)
    await expect(
      addClientFolder({ deviceId: macId, clientPath: '/a/b', label: `stem-cfolders-client-${process.pid}` })
    ).rejects.toThrow(/already called .* try/);
  });

  it('auto-suffixes a colliding DEFAULT label instead of failing', async () => {
    await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    await addClientFolder({ deviceId: macId, clientPath: '/home/v/other/notes' });
    const labels = (await readStore()).folders.map((f) => f.label).sort();
    expect(labels).toEqual(['notes', 'notes-2']);
  });

  it('understands a Windows client path', async () => {
    await addClientFolder({ deviceId: macId, clientPath: 'C:\\Users\\v\\Documents' });
    expect((await readStore()).folders[0]!.label).toBe('Documents');
  });
});

describe('label uniqueness on rename', () => {
  it('refuses renaming one folder to another’s label', async () => {
    await addClientFolder({ deviceId: macId, clientPath: '/a/notes' });
    const folders = await addClientFolder({ deviceId: macId, clientPath: '/a/work' });
    const work = folders.find((f) => f.label === 'work')!;
    await expect(updateConnectedFolder(work.id, { label: 'Notes' })).rejects.toThrow(/already called/);
  });
});

describe('the mirror is protected whatever the mode', () => {
  it('keeps the mirror path in the gate when the folder is made writable', async () => {
    const folders = await addClientFolder({ deviceId: macId, clientPath: '/a/notes' });
    const f = folders[0]!;
    await updateConnectedFolder(f.id, { mode: 'readwrite' });
    const { readFileSync, realpathSync } = await import('node:fs');
    const { protectedRootsPath } = await import('../../src/server/workspace/paths');
    const gate = JSON.parse(readFileSync(protectedRootsPath(), 'utf8')) as { roots: string[] };
    // The gate holds canonical (symlink-resolved) roots — macOS's tmpdir is one.
    expect(gate.roots).toContain(realpathSync(f.path));
  });
});

describe('published filesystem grants (SEC-001)', () => {
  it('grants reads for every folder, writes only server-local read-write ones, scratch for both', async () => {
    const folders = await addClientFolder({ deviceId: macId, clientPath: '/a/notes' });
    const f = folders[0]!;
    await updateConnectedFolder(f.id, { mode: 'readwrite' });
    const { readFileSync, realpathSync } = await import('node:fs');
    const { protectedRootsPath } = await import('../../src/server/workspace/paths');
    const gate = JSON.parse(readFileSync(protectedRootsPath(), 'utf8')) as {
      roots: string[];
      read: string[];
      write: string[];
    };
    const mirror = realpathSync(f.path);
    // The mirror is readable but NEVER writable, whatever its mode — readwrite
    // on a client folder means writes on the device, not on the mirror.
    expect(gate.read).toContain(mirror);
    expect(gate.write).not.toContain(mirror);
    expect(gate.roots).toContain(mirror);
    // The exec scratch root rides along in both lists: command output hands the
    // model absolute paths in there.
    expect(gate.read.some((p) => p.endsWith('exec-workspace'))).toBe(true);
    expect(gate.write.some((p) => p.endsWith('exec-workspace'))).toBe(true);
  });
});

describe('disconnecting a client folder', () => {
  it('deletes the mirror directory', async () => {
    const folders = await addClientFolder({ deviceId: macId, clientPath: '/a/notes' });
    const f = folders[0]!;
    expect(existsSync(f.path)).toBe(true);
    await removeConnectedFolder(f.id);
    expect(existsSync(f.path)).toBe(false);
    expect((await readStore()).folders).toHaveLength(0);
  });
});

describe('enrichment and injection', () => {
  it('names the device, its availability, and the sync state', async () => {
    await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    const [f] = await enrichConnectedFolders(await listConnectedFolders());
    expect(f).toMatchObject({
      deviceLabel: 'MacBook',
      deviceConnected: false, // no transport in a unit test
      syncState: 'awaiting-sync'
    });
    const ctx = await buildConnectedFoldersContext();
    expect(ctx).toContain('lives on MacBook at `/Users/v/notes`');
    expect(ctx).toContain('first sync not finished');
    expect(ctx).toContain('one-way mirrors');
    expect(ctx).toContain('`node_modules`'); // the ignore disclosure
  });

  // The block goes out again whenever its text changes. A connected computer
  // syncs again and again, and the exact time of each round made the text new
  // on nearly every turn.
  it('keeps the same text across sync rounds while the mirror is fresh', async () => {
    const [f] = await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    const t0 = Date.parse('2026-11-11T10:00:00.000Z');
    await recordFolderSynced(f!.id, new Date(t0).toISOString());
    const first = await buildConnectedFoldersContext(t0 + 5_000);
    await recordFolderSynced(f!.id, new Date(t0 + 60_000).toISOString());
    const second = await buildConnectedFoldersContext(t0 + 65_000);
    expect(first).toContain('synced within the last hour');
    expect(first).not.toContain('2026-11-11T10:00');
    expect(second).toBe(first);
  });

  it('gives the exact time once the last sync is old enough to matter', async () => {
    const [f] = await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    const at = '2026-11-11T10:00:00.000Z';
    await recordFolderSynced(f!.id, at);
    const stale = await buildConnectedFoldersContext(Date.parse(at) + RECENT_SYNC_MS);
    expect(stale).toContain(`last synced ${at}`);
    // And that text holds still for as long as no new round lands.
    expect(await buildConnectedFoldersContext(Date.parse(at) + 3 * RECENT_SYNC_MS)).toBe(stale);
  });

  it('marks a folder orphaned when its device is unpaired', async () => {
    await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    await revokeDevice(macId);
    const [f] = await enrichConnectedFolders(await listConnectedFolders());
    expect(f!.orphaned).toBe(true);
    expect(f!.deviceLabel).toBeUndefined();
    // Still present — never silently deleted (the MCP pinning ⑩ rule).
    expect((await readStore()).folders).toHaveLength(1);
  });

  it('skips reading mirror manifests when includeSkipped is false (turn prompt path)', async () => {
    const [folder] = await addClientFolder({ deviceId: macId, clientPath: '/Users/v/notes' });
    const manifestDir = join(root, 'mirrors');
    mkdirSync(manifestDir, { recursive: true });
    // Put a manifest with skipped entries; default enrichment reports skippedCount,
    // while includeSkipped:false omits it and buildConnectedFoldersContext produces identical prompt text.
    writeFileSync(
      join(manifestDir, `${folder!.id}.manifest.json`),
      JSON.stringify({ version: 1, files: {}, skipped: [{ rel: 'big.bin', reason: 'too large' }] }),
      'utf8'
    );
    const [withSkipped] = await enrichConnectedFolders(await listConnectedFolders());
    const [withoutSkipped] = await enrichConnectedFolders(await listConnectedFolders(), { includeSkipped: false });
    expect(withSkipped!.skippedCount).toBe(1);
    expect(withoutSkipped!.skippedCount).toBeUndefined();
    const ctx = await buildConnectedFoldersContext();
    expect(ctx).toContain('lives on MacBook at `/Users/v/notes`');
  });
});

describe('the Claude Code folder learn mode', () => {
  it('has no "new" or "all": a patch for either stores the default, and off stays off', async () => {
    const dir = join(root, 'claude-code');
    mkdirSync(dir, { recursive: true });
    const id = (await addConnectedFolders([dir]))[0]!.id;
    await updateConnectedFolder(id, { kind: 'claude' });
    expect((await updateConnectedFolder(id, { learnMode: 'all' }))[0]!.learnMode).toBeUndefined();
    expect((await updateConnectedFolder(id, { learnMode: 'new' }))[0]!.learnMode).toBeUndefined();
    expect((await updateConnectedFolder(id, { learnMode: 'off' }))[0]!.learnMode).toBe('off');
    expect((await readStore()).folders[0]!.learnMode).toBe('off');
  });
});

describe('the folder kind', () => {
  it('stores a known kind, clears it on null, and ignores anything else', async () => {
    const folders = await addClientFolder({ deviceId: macId, clientPath: '/a/vault' });
    const id = folders[0]!.id;
    expect((await updateConnectedFolder(id, { kind: 'notes' }))[0]!.kind).toBe('notes');
    // An unknown value (an older or newer client) leaves the stored kind alone.
    expect((await updateConnectedFolder(id, { kind: 'bogus' as never }))[0]!.kind).toBe('notes');
    expect((await readStore()).folders[0]!.kind).toBe('notes');
    expect((await updateConnectedFolder(id, { kind: null }))[0]!.kind).toBeUndefined();
  });
});
