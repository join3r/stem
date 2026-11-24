// WebP images go to the model as JPEG.
//
// The window-assistant picture travels from the client as WebP, because it is a
// quarter of the JPEG's size on a slow uplink. Not every model API takes WebP:
// xAI documents only JPEG and PNG for Grok. Converting per model is not enough,
// since pi keeps images in the session and replays them to whatever model a
// later turn picks, so every WebP is turned into JPEG before pi sees it. The
// saving that mattered, client to server, is already made by then.
//
// Photon (Rust/WASM, already shipped as pi's image resizer) decodes and
// encodes. Failure is null, never a throw: the caller sends the WebP as it is.

import { log } from '../log';

const JPEG_QUALITY = 90;

type Photon = typeof import('@silvia-odwyer/photon-node');

let photon: Promise<Photon | null> | null = null;

function loadPhoton(): Promise<Photon | null> {
  photon ??= import('@silvia-odwyer/photon-node')
    .then((mod) => ((mod as unknown as { default?: Photon }).default ?? mod) as Photon)
    .catch((error) => {
      log('attachments', 'photon could not load; WebP images go as they are', { error: String(error) });
      return null;
    });
  return photon;
}

/** True for a RIFF/WEBP file. */
export function looksLikeWebp(bytes: Buffer): boolean {
  return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

/**
 * A decode that runs on the server's main thread, so a picture that unpacks to
 * gigabytes (a WebP may declare 16383×16383) is refused before photon sees it.
 * A 6K screen is about 20 MP.
 */
const MAX_PIXELS = 40_000_000;

/** The canvas size a WebP declares in its header, or null when the header is not one we know. */
export function webpDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (!looksLikeWebp(bytes) || bytes.length < 30) return null;
  const chunk = bytes.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    // Lossy: a key frame's start code, then 14-bit width and height.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    // Lossless: a signature byte, then width-1 and height-1 in 14 bits each.
    if (bytes[20] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    // Extended: canvas width-1 and height-1 in 24 bits each.
    return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/** The WebP as JPEG bytes, or null when it cannot (or should not) be decoded here. */
export async function webpToJpeg(bytes: Buffer): Promise<Buffer | null> {
  const size = webpDimensions(bytes);
  if (!size || size.width * size.height > MAX_PIXELS) {
    log('attachments', 'WebP image left as it is: unknown header or too large to convert', size ?? {});
    return null;
  }
  const p = await loadPhoton();
  if (!p) return null;
  let image: InstanceType<Photon['PhotonImage']> | null = null;
  try {
    image = p.PhotonImage.new_from_byteslice(new Uint8Array(bytes));
    return Buffer.from(image.get_bytes_jpeg(JPEG_QUALITY));
  } catch (error) {
    log('attachments', 'could not convert a WebP image to JPEG', { error: String(error) });
    return null;
  } finally {
    image?.free();
  }
}
