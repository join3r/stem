import type { QuickChatWindow, TurnAttachment } from '../../shared/types';

// "Ask about this window" sends a picture of the window with the question, and
// on a slow uplink that upload is most of the wait. The helpers hand over a
// JPEG (quality 80, long side ≤ 1568); re-encoded as WebP it is about a quarter
// of the bytes at the same look, text edges included. Chromium carries the
// encoder on every platform, so the native helpers stay as they are. The
// server turns WebP back into JPEG before any model sees it (Grok takes only
// JPEG and PNG), so this only changes what crosses the wire.

const WEBP_QUALITY = 0.8;

/** One window at a time: the chip's picture, encoded once while the user types. */
let cached: { source: string; webp: Promise<string | null> } | null = null;

function fromBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** The JPEG as WebP, or null when the encoder is missing or the WebP is no smaller. */
export async function jpegToWebp(jpegBase64: string, quality = WEBP_QUALITY): Promise<string | null> {
  try {
    const jpeg = fromBase64(jpegBase64);
    const bitmap = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality });
    // A browser without the encoder falls back to PNG rather than failing.
    if (blob.type !== 'image/webp') return null;
    const webp = new Uint8Array(await blob.arrayBuffer());
    return webp.length < jpeg.length ? toBase64(webp) : null;
  } catch {
    // quiet: the JPEG goes as it is, the way it always did.
    return null;
  }
}

function webpFor(jpegBase64: string): Promise<string | null> {
  if (cached?.source !== jpegBase64) cached = { source: jpegBase64, webp: jpegToWebp(jpegBase64) };
  return cached.webp;
}

/** Start encoding the chip's picture as soon as it shows, so Send does not wait on it. */
export function prepareWindowPicture(chip: QuickChatWindow | null): void {
  if (chip?.imageBase64) void webpFor(chip.imageBase64);
}

/** The chip's picture as the attachment that goes with the question: WebP when smaller, else the JPEG. */
export async function windowPictureAttachments(chip: QuickChatWindow): Promise<TurnAttachment[]> {
  if (!chip.imageBase64) return [];
  const webp = await webpFor(chip.imageBase64);
  return webp
    ? [{ name: `${chip.app} window.webp`, dataBase64: webp, mime: 'image/webp' }]
    : [{ name: `${chip.app} window.jpg`, dataBase64: chip.imageBase64, mime: 'image/jpeg' }];
}
