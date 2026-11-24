// The window picture goes up while the question is typed. These pin the ways
// that can go wrong: a send racing the upload, Stop during that wait, a picture
// replaced or removed before Send, a panel that closes unsent, and a failed upload.
import { describe, expect, it } from 'vitest';
import type { QuickChatWindow, TurnAttachment } from '../../src/shared/types';
import { createPictureStager } from '../../src/renderer/quickchat/pictureStaging';
import { createStagedPictures, STAGED_FRESH_MS } from '../../src/desktop/quickchat/staged-pictures';

/** Stands in for windowPictureAttachments (the WebP encoder needs a browser). */
async function pictureAsJpeg(c: QuickChatWindow): Promise<TurnAttachment[]> {
  return c.imageBase64 ? [{ name: `${c.app} window.jpg`, dataBase64: c.imageBase64, mime: 'image/jpeg' }] : [];
}

function chip(image: string, app = 'Safari'): QuickChatWindow {
  return { app, title: 'Docs', windowId: 7, imageBase64: image, missing: [] } as unknown as QuickChatWindow;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function harness(opts: { fail?: string; manual?: boolean } = {}) {
  const staged: TurnAttachment[] = [];
  const discarded: TurnAttachment[] = [];
  const pending: Array<ReturnType<typeof deferred<TurnAttachment>>> = [];
  let n = 0;
  const stager = createPictureStager({
    prepare: pictureAsJpeg,
    stage: (att) => {
      staged.push(att);
      if (opts.fail) return Promise.reject(new Error(`Error invoking remote method 'quickchat:stagePicture': Error: ${opts.fail}`));
      const handle = { name: att.name, mime: att.mime, path: `stem-upload:${++n}` };
      if (!opts.manual) return Promise.resolve(handle);
      const d = deferred<TurnAttachment>();
      pending.push(d);
      return d.promise.then(() => handle);
    },
    discard: async (att) => {
      discarded.push(att);
    }
  });
  return { stager, staged, discarded, pending };
}

describe('Quick Chat window picture staging (renderer)', () => {
  it('starts the upload when the chip shows; Send hands over the bytes for the bubble', async () => {
    const h = harness();
    const c = chip('AAAA');
    h.stager.show(c);
    await flush();
    expect(h.staged).toHaveLength(1);
    expect(h.stager.status()).toEqual({ state: 'done' });

    const taken = await h.stager.take(c);
    expect(taken.attachments).toEqual([{ name: 'Safari window.jpg', dataBase64: 'AAAA', mime: 'image/jpeg' }]);
    expect(taken.uploading).toBeNull();

    // The chip going away after Send keeps the upload the turn now owns.
    h.stager.show(null);
    await flush();
    expect(h.discarded).toEqual([]);
  });

  it('a send before the upload lands says so, and never uploads twice', async () => {
    const h = harness({ manual: true });
    const c = chip('BBBB');
    h.stager.show(c);
    await flush();
    const taken = await h.stager.take(c);
    let landed = false;
    void taken.uploading!.then(() => (landed = true));
    await flush();
    expect(landed).toBe(false);
    h.pending[0]!.resolve({} as TurnAttachment);
    await flush();
    expect(landed).toBe(true);
    expect(h.staged).toHaveLength(1);
  });

  it('the same picture shown again keeps its one upload', async () => {
    const h = harness();
    h.stager.show(chip('CCCC'));
    h.stager.show(chip('CCCC'));
    await flush();
    expect(h.staged).toHaveLength(1);
  });

  it('a retaken picture drops the staged upload of the old one', async () => {
    const h = harness();
    h.stager.show(chip('OLD'));
    await flush();
    h.stager.show(chip('NEW'));
    await flush();
    expect(h.discarded.map((a) => a.path)).toEqual(['stem-upload:1']);
    expect(h.staged).toHaveLength(2);
  });

  it('a picture removed while its upload is still running is discarded once it lands', async () => {
    const h = harness({ manual: true });
    h.stager.show(chip('DDDD'));
    await flush();
    h.stager.show(null);
    await flush();
    expect(h.discarded).toEqual([]);
    h.pending[0]!.resolve({} as TurnAttachment);
    await flush();
    expect(h.discarded.map((a) => a.path)).toEqual(['stem-upload:1']);
  });

  it('a page going away unsent leaves nothing staged', async () => {
    const h = harness();
    h.stager.show(chip('EEEE'));
    await flush();
    h.stager.dispose();
    h.stager.dispose();
    await flush();
    expect(h.discarded.map((a) => a.path)).toEqual(['stem-upload:1']);
    expect(h.stager.status()).toBeNull();
  });

  it('a failed upload shows its error', async () => {
    const h = harness({ fail: '“Safari window.jpg” could not be sent to Stem’s server: ECONNRESET' });
    const c = chip('FFFF');
    h.stager.show(c);
    await flush();
    expect(h.stager.status()).toEqual({
      state: 'failed',
      error: '“Safari window.jpg” could not be sent to Stem’s server: ECONNRESET'
    });
    const taken = await h.stager.take(c);
    expect(taken.attachments[0]!.dataBase64).toBe('FFFF');
    expect(taken.uploading).toBeNull();
  });

  it('a chip without a picture stages nothing', async () => {
    const h = harness();
    const c = chip('');
    h.stager.show(c);
    await flush();
    expect(h.staged).toEqual([]);
    expect((await h.stager.take(c)).attachments).toEqual([]);
  });
});

describe('Quick Chat staged pictures (main)', () => {
  function fakeWindow(id: number) {
    let destroyed = false;
    const listeners: Array<() => void> = [];
    return {
      id,
      isDestroyed: () => destroyed,
      once: (_e: 'destroyed', l: () => void) => listeners.push(l),
      destroy() {
        destroyed = true;
        for (const l of listeners) l();
      }
    };
  }

  const bytes = (b64: string): TurnAttachment => ({ name: 'x.webp', mime: 'image/webp', dataBase64: b64 });

  function main(opts: { manual?: boolean; fail?: boolean } = {}) {
    const discarded: string[] = [];
    let clock = 1_000;
    let n = 0;
    const pending: Array<() => void> = [];
    const pics = createStagedPictures(
      async (att) => discarded.push(att.path!),
      () => clock
    );
    const upload = (att: TurnAttachment): Promise<TurnAttachment> => {
      const handle = { name: att.name, mime: att.mime, path: `stem-upload:${++n}` };
      if (opts.fail) return Promise.reject(new Error('refused'));
      if (!opts.manual) return Promise.resolve(handle);
      return new Promise((resolve) => pending.push(() => resolve(handle)));
    };
    return { pics, discarded, upload, pending, advance: (ms: number) => (clock += ms) };
  }

  it('a send claims the staged handle in place of the bytes', async () => {
    const m = main();
    const win = fakeWindow(1);
    await m.pics.stage(win, bytes('AAAA'), m.upload);
    await flush();
    const claim = m.pics.claim(win, [bytes('AAAA')]);
    expect(claim.waiting()).toBe(false);
    expect(await claim.ready).toEqual([{ name: 'x.webp', mime: 'image/webp', path: 'stem-upload:1' }]);
    win.destroy();
    expect(m.discarded).toEqual([]); // the turn owns it
  });

  it('a send that beats the upload waits for that same upload', async () => {
    const m = main({ manual: true });
    const win = fakeWindow(1);
    void m.pics.stage(win, bytes('BBBB'), m.upload);
    const claim = m.pics.claim(win, [bytes('BBBB')]);
    expect(claim.waiting()).toBe(true);
    m.pending[0]!();
    expect((await claim.ready)[0]!.path).toBe('stem-upload:1');
    expect(claim.waiting()).toBe(false);
  });

  it('Stop during the wait discards the upload as it lands', async () => {
    const m = main({ manual: true });
    const win = fakeWindow(1);
    void m.pics.stage(win, bytes('CCCC'), m.upload);
    const claim = m.pics.claim(win, [bytes('CCCC')]);
    claim.abandon();
    expect(m.discarded).toEqual([]);
    m.pending[0]!();
    await flush();
    expect(m.discarded).toEqual(['stem-upload:1']);
  });

  it('a failed or too-old upload leaves the bytes in the send', async () => {
    const failed = main({ fail: true });
    const win = fakeWindow(1);
    await failed.pics.stage(win, bytes('DDDD'), failed.upload).catch(() => undefined);
    expect(await failed.pics.claim(win, [bytes('DDDD')]).ready).toEqual([bytes('DDDD')]);

    const old = main();
    await old.pics.stage(win, bytes('EEEE'), old.upload);
    await flush();
    old.advance(STAGED_FRESH_MS + 1);
    expect(await old.pics.claim(win, [bytes('EEEE')]).ready).toEqual([bytes('EEEE')]);
  });

  it('bytes nobody staged go as they are', async () => {
    const m = main();
    expect(await m.pics.claim(fakeWindow(1), [bytes('FFFF')]).ready).toEqual([bytes('FFFF')]);
  });

  it('a destroyed panel discards what it staged and never sent, even mid-upload', async () => {
    const m = main({ manual: true });
    const a = fakeWindow(1);
    const b = fakeWindow(2);
    void m.pics.stage(a, bytes('DONE'), m.upload);
    void m.pics.stage(a, bytes('LATE'), m.upload);
    void m.pics.stage(b, bytes('OTHER'), m.upload);
    m.pending[0]!();
    await flush();
    a.destroy();
    await flush();
    expect(m.discarded).toEqual(['stem-upload:1']);
    m.pending[1]!();
    await flush();
    expect(m.discarded).toEqual(['stem-upload:1', 'stem-upload:2']);
    expect(m.pics.size()).toBe(1);
  });

  it('a picture the renderer discarded is not discarded again when the panel goes', async () => {
    const m = main();
    const win = fakeWindow(1);
    const staged = await m.pics.stage(win, bytes('GGGG'), m.upload);
    await flush();
    m.pics.release(staged);
    win.destroy();
    expect(m.discarded).toEqual([]);
  });
});
