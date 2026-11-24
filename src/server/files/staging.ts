// Bytes a client sent us, waiting for something to use them.
//
// `TurnAttachment.path` and the paths `files:add` takes are the CLIENT's paths.
// That was always fine while there was only ever one machine, and it is wrong the
// moment the server is a container on a VPS: the server would readFile a path
// that, over there, is either missing or — worse — somebody else's file of the
// same name. So a remote client streams the bytes to POST /upload first and
// passes back a HANDLE, which the same two call sites resolve through this file.
//
// A handle is `stem-upload:<uuid>`, and the uuid is a directory holding exactly
// one file under its original basename. Two consequences, both deliberate: the
// name survives the round trip (so `files:add` still lands `cake.pdf` and not
// `a1b2c3`), and resolving a handle is a directory read with nothing to parse —
// the uuid is checked against a fixed shape, so no handle a client invents can
// name a path outside this root.
//
// Nothing here consumes a handle. Staged bytes are removed by AGE (see
// sweepStagedUploads): a turn can be retried, an upload can be abandoned half
// way, and a store where "it worked the first time" is the whole difference is
// a store that fails in the least reproducible way possible. The cost is that an
// abandoned upload occupies disk until the sweep catches it, which is what the
// TTL is for. The one other way out is a client that staged something ahead of
// time and knows it never used it (discardStagedUpload): Quick Chat uploads the
// window picture while the question is typed, and most summons end unsent.

import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { log } from '../log';
import { uploadStagingRoot } from '../workspace/paths';

/** Every handle starts with this, which is also how a path is told from one. */
const HANDLE_PREFIX = 'stem-upload:';

/** A v4 uuid and nothing else — the entire defence against a crafted handle. */
const HANDLE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * How long staged bytes survive without being claimed. Generous on purpose: it
 * has to outlast a slow turn, a retry, and a user who dropped a file and then
 * went to make coffee before pressing send. Short enough that a day of dropped
 * uploads is not a day of disk.
 */
export const STAGED_TTL_MS = 60 * 60_000;

/** How often the sweep runs while the server is up. */
const SWEEP_INTERVAL_MS = 10 * 60_000;

/**
 * Uploads still being written. The sweep leaves them alone: a slow upload may
 * run longer than the TTL (the transport allows two hours), and writing into
 * the file does not touch the directory's age.
 */
const activeUploads = new Set<string>();

/** What POST /upload answers with. */
export interface UploadReceipt {
  /** Pass this where a path would have gone. */
  handle: string;
  /** The name it was stored under, after sanitising. */
  name: string;
  /** Bytes actually written. */
  size: number;
}

/**
 * The name a staged file is stored under. Reduced to a basename because the only
 * thing a client is entitled to choose here is what the file is CALLED — an
 * upload must never decide where it lands. Dotted and empty names fall back to a
 * placeholder rather than producing a hidden or nameless file.
 */
function safeName(name: string): string {
  const base = basename(String(name ?? '').replace(/\\/g, '/').trim());
  if (!base || base === '.' || base === '..' || base.startsWith('.')) return 'upload';
  return base.slice(0, 200);
}

/** True when `value` names staged bytes rather than a path on this machine. */
export function isUploadHandle(value: string): boolean {
  return typeof value === 'string' && value.startsWith(HANDLE_PREFIX);
}

/**
 * The SEC-002 boundary rule, shared by every path-taking channel: a transported
 * device may only pass upload handles, because a raw path from it can only name
 * a file on THIS machine — the deterministic read-anything shape. Exceptions:
 * an in-process caller (no caller identity) and a device marked local (shares
 * this server's disk; see DeviceRecord.local), whose paths are the server's own.
 *
 * Returns the offending value, or null when the call is fine.
 */
export async function transportedRawPath(
  caller: { deviceId: string } | undefined,
  values: Iterable<string | undefined>
): Promise<string | null> {
  const raw = [...values].find((v) => typeof v === 'string' && v.length > 0 && !isUploadHandle(v));
  if (raw === undefined) return null;
  if (!caller) return null;
  // Imported lazily: auth pulls in the device registry machinery, which most
  // staging callers (the upload endpoint itself) never need.
  const { deviceIsLocal } = await import('../transport/auth');
  return (await deviceIsLocal(caller.deviceId)) ? null : raw!;
}

/**
 * Write `body` into the staging area and return the handle for it. Any failure
 * (including the transport cutting an over-long body off) takes the half-written
 * directory with it, so a failed upload leaves nothing behind for the sweep to
 * find later.
 */
export async function stageUpload(name: string, body: Readable): Promise<UploadReceipt> {
  const id = randomUUID();
  const dir = join(uploadStagingRoot(), id);
  const stored = safeName(name);
  activeUploads.add(id);
  const target = join(dir, stored);
  try {
    await mkdir(dir, { recursive: true });
    await pipeline(body, createWriteStream(target));
    // The TTL counts from the end of the upload, not its start.
    const done = new Date();
    await utimes(dir, done, done);
  } catch (e) {
    // quiet: the upload's own failure is thrown on the next line, and a directory
    // that will not delete is one the age sweep collects.
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  } finally {
    activeUploads.delete(id);
  }
  const size = await stat(target).then((s) => s.size, () => 0);
  log('uploads', 'staged an upload', { name: stored, size });
  return { handle: `${HANDLE_PREFIX}${id}`, name: stored, size };
}

/**
 * The absolute path of the file a handle stands for, or null when the handle is
 * malformed, expired or was never real. Callers treat null exactly as they treat
 * an unreadable path, which is what keeps this from needing its own error shape.
 */
export async function resolveUploadHandle(handle: string): Promise<string | null> {
  if (!isUploadHandle(handle)) return null;
  const id = handle.slice(HANDLE_PREFIX.length);
  // The id goes straight into a path, so it is checked against a shape that
  // cannot contain a separator, a dot segment, or anything else.
  if (!HANDLE_ID.test(id)) return null;
  const dir = join(uploadStagingRoot(), id);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const file = entries.find((e) => e.isFile());
    return file ? join(dir, file.name) : null;
  } catch {
    // quiet: the contract above is that a handle naming nothing readable answers
    // null, which callers already treat like any unreadable path.
    return null;
  }
}

/**
 * Forget one staged upload now, for a client that staged it ahead of time and
 * knows it never used it. True when something was removed. A malformed handle,
 * one already gone, or one still being written removes nothing — a write in
 * flight cleans up after itself if it fails, and the sweep has it otherwise.
 */
export async function discardStagedUpload(handle: string): Promise<boolean> {
  if (!isUploadHandle(handle)) return false;
  const id = handle.slice(HANDLE_PREFIX.length);
  if (!HANDLE_ID.test(id) || activeUploads.has(id)) return false;
  const dir = join(uploadStagingRoot(), id);
  try {
    await stat(dir);
  } catch {
    return false; // quiet: never staged, or already swept
  }
  await rm(dir, { recursive: true, force: true });
  log('uploads', 'discarded an unused upload');
  return true;
}

/**
 * Delete staged uploads finished longer than the TTL ago; one still being
 * written is never touched. Returns how many went, so a caller
 * (or a test) can see it did something. Errors on one entry never stop the rest:
 * a sweep that gives up on the first surprise is a sweep that stops running.
 */
export async function sweepStagedUploads(now = Date.now()): Promise<number> {
  const root = uploadStagingRoot();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0; // quiet: nothing has ever been uploaded here
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !HANDLE_ID.test(entry.name) || activeUploads.has(entry.name)) continue;
    const dir = join(root, entry.name);
    try {
      const { mtimeMs } = await stat(dir);
      if (now - mtimeMs < STAGED_TTL_MS) continue;
      await rm(dir, { recursive: true, force: true });
      removed++;
    } catch {
      // quiet: gone already, or unreadable. Either way the next sweep can have it.
    }
  }
  if (removed) log('uploads', 'swept staged uploads', { removed });
  return removed;
}

let sweeper: NodeJS.Timeout | null = null;

/**
 * Start sweeping, and sweep once now — the once matters more than the timer,
 * because the uploads most likely to be orphaned are the ones whose server was
 * killed mid-turn, and it is the next boot that has to clean up after that.
 */
export function startStagingSweeper(): void {
  if (sweeper) return;
  // quiet: the sweep swallows and explains its own per-entry failures already, so
  // a rejection out here is the staging root itself being unreadable — and the
  // cost of that is bytes waiting for the next pass.
  void sweepStagedUploads().catch(() => undefined);
  // quiet: the same, ten minutes at a time.
  sweeper = setInterval(() => void sweepStagedUploads().catch(() => undefined), SWEEP_INTERVAL_MS);
  // Never hold the process open for housekeeping.
  sweeper.unref?.();
}

export function stopStagingSweeper(): void {
  if (!sweeper) return;
  clearInterval(sweeper);
  sweeper = null;
}
