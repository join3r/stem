// Resolve user turn attachments into pi-ingestible inputs.
//
// pi's `prompt` RPC accepts images natively (`images: [{type:'image', data, mimeType}]`).
// It has no slot for arbitrary files, so text-like files are inlined into the message as
// fenced blocks, PDFs are inlined as their extracted text layer, HEIC/HEIF is decoded
// to JPEG via the OS (see heic.ts), and other binary files are rejected. This module
// is the single place that reads attachment bytes (from `dataBase64` or an on-disk
// `path`) and classifies them.
//
// `path` is the CLIENT's path, which is only a path we can read when the client is on
// this machine. A client whose server is elsewhere streams the bytes to POST /upload
// first and sends a staging handle in that field instead; resolving one is the only
// difference here, and it happens in bytesOf() so nothing else has to know.

import { mkdir, readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { isUploadHandle, resolveUploadHandle } from '../files/staging';
import { writeToUniquePath } from '../files/store';
import { extractPdfText } from '../folder-index/pdf';
import { MAIL_FILES_MAX_BYTES, MAIL_FILES_MAX_COUNT, putMailFile } from '../interstem/mail-files';
import { heicToJpeg, isHeicAttachment, isHeicNameOrMime } from './heic';
import { looksLikeWebp, webpToJpeg } from './webp';
import type { MessageAttachment, TurnAttachment } from '../../shared/types';

/** pi `ImageContent` — the shape of each entry in the prompt's `images` array. */
export interface PiImageContent {
  type: 'image';
  data: string; // base64
  mimeType: string;
}

export interface ResolvedAttachments {
  /** → `prompt.images` */
  images: PiImageContent[];
  /** Fenced file contents appended to the message text. */
  textBlocks: string[];
  /** Basenames of attachments skipped: unsupported binaries, unreadable bytes, PDFs with no text layer, or HEIC this machine cannot decode. */
  rejected: string[];
}

// Image types pi accepts. SVG is intentionally excluded — it's markup, handled as text.
const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
};

// Extensions we treat as text even when the OS reports no/!text mime.
const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.mdx', '.rst', '.log',
  '.json', '.jsonc', '.json5', '.yaml', '.yml', '.toml', '.ini', '.env', '.csv', '.tsv',
  '.xml', '.html', '.htm', '.svg', '.css', '.scss',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp',
  '.cs', '.php', '.sh', '.bash', '.zsh', '.sql', '.graphql', '.lua', '.pl', '.r',
  '.gitignore', '.dockerfile', '.makefile', '.gradle'
]);

// Map a few extensions to a fenced-code language hint.
const LANG_BY_EXT: Record<string, string> = {
  '.js': 'js', '.jsx': 'jsx', '.ts': 'ts', '.tsx': 'tsx', '.mjs': 'js', '.cjs': 'js',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust', '.java': 'java',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cs': 'csharp', '.php': 'php',
  '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash', '.sql': 'sql', '.css': 'css',
  '.scss': 'scss', '.html': 'html', '.htm': 'html', '.xml': 'xml', '.json': 'json',
  '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.md': 'markdown'
};

// Inlined text files larger than this are truncated (with a notice) so a stray large
// file can't blow up the prompt.
const MAX_INLINE_BYTES = 100 * 1024;

function imageMimeFor(att: TurnAttachment, ext: string): string | null {
  const mime = att.mime?.toLowerCase();
  if (mime?.startsWith('image/')) {
    // Normalise to a type pi accepts; drop unknown image subtypes to the ext map.
    // HEIC is not in this list — Chromium and most model APIs cannot take it, so
    // it is decoded to JPEG first (see maybeHeicJpeg).
    if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp') {
      return mime;
    }
  }
  return IMAGE_EXT_MIME[ext] ?? null;
}

/** JPEG base64 for a HEIC attachment, or null if this machine cannot decode it. */
async function maybeHeicJpeg(
  att: TurnAttachment,
  bytes: Buffer
): Promise<{ data: string; mimeType: 'image/jpeg' } | null> {
  if (!isHeicAttachment(att, bytes)) return null;
  const jpeg = await heicToJpeg(bytes);
  if (!jpeg) return null;
  return { data: jpeg.toString('base64'), mimeType: 'image/jpeg' };
}

function looksTextual(att: TurnAttachment, ext: string, bytes: Buffer): boolean {
  if (att.mime?.toLowerCase().startsWith('text/')) return true;
  if (TEXT_EXT.has(ext)) return true;
  // Heuristic for unknown types: no NUL byte and decodes as UTF-8 cleanly.
  if (bytes.includes(0)) return false;
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

export async function bytesOf(att: TurnAttachment): Promise<Buffer | null> {
  if (att.dataBase64) return Buffer.from(att.dataBase64, 'base64');
  if (att.path) {
    // A staging handle that resolves to nothing (expired, or never real) reads
    // exactly like an unreadable path, and the caller already knows what to do
    // with one: name the attachment in `rejected` so the user is told.
    const path = isUploadHandle(att.path) ? await resolveUploadHandle(att.path) : att.path;
    if (!path) return null;
    try {
      return await readFile(path);
    } catch {
      // quiet: null is the caller's cue to name this attachment in `rejected`,
      // which is how the user finds out the file did not go with the message.
      return null;
    }
  }
  return null;
}

function fenceText(name: string, lang: string, body: string, truncated: boolean): string {
  const note = truncated ? '\n… (truncated)' : '';
  return `Attached file: ${name}\n\`\`\`${lang}\n${body}${note}\n\`\`\``;
}

/**
 * Turn image bytes into a Chromium-displayable `data:` URL. HEIC is decoded to
 * JPEG first — Electron cannot paint `image/heic`. Null if it isn't a supported
 * image or this machine cannot decode it.
 */
export async function imagePreviewFromBytes(
  dataBase64: string,
  mime?: string,
  name?: string
): Promise<string | null> {
  try {
    const bytes = Buffer.from(dataBase64, 'base64');
    const jpeg = await maybeHeicJpeg({ name: name || 'image', mime, dataBase64 }, bytes);
    if (jpeg) return `data:${jpeg.mimeType};base64,${jpeg.data}`;
    const ext = extname(name || '').toLowerCase();
    const resolved = imageMimeFor({ name: name || 'image', mime }, ext);
    if (!resolved) return null;
    return `data:${resolved};base64,${dataBase64}`;
  } catch {
    // quiet: this is the thumbnail in the live bubble, not the attachment — the
    // send path reads the same bytes again, and that read is the one that reports.
    return null;
  }
}

/**
 * Read an on-disk image and return a `data:` URL for an inline thumbnail, or null if the
 * file isn't a supported image or can't be read. Used to preview dialog/drop-picked
 * images in the live bubble, where the renderer never holds the bytes.
 */
export async function imagePreviewDataUrl(path: string): Promise<string | null> {
  const ext = extname(path).toLowerCase();
  const mime = IMAGE_EXT_MIME[ext];
  const heic = isHeicNameOrMime({ name: path, path });
  if (!mime && !heic) return null;
  try {
    const bytes = await readFile(path);
    if (heic || isHeicAttachment({ name: path, path }, bytes)) {
      const jpeg = await heicToJpeg(bytes);
      if (!jpeg) return null;
      return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    }
    if (!mime) return null;
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch {
    // quiet: this is the thumbnail in the live bubble, not the attachment — the
    // same file is read again for the turn itself, and that read is the one that
    // reports.
    return null;
  }
}

// Images larger than this get a name chip instead of an inline preview — the
// preview is PERSISTED by callers (mail items live in one JSON file rewritten
// on every append), where a full-size photo would be paid for forever.
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

/**
 * Display shapes for a send's attachments: images become data-URL thumbnails
 * (HEIC decoded, oversized ones downgraded to chips), everything else a named
 * chip. Never throws — an unreadable attachment is a chip; the delivery turn's
 * own read is the one that reports it to the user.
 */
export async function attachmentPreviews(atts: TurnAttachment[]): Promise<MessageAttachment[]> {
  return Promise.all(
    atts.map(async (att): Promise<MessageAttachment> => {
      const ext = extname(att.name || att.path || '').toLowerCase();
      const image = !!imageMimeFor(att, ext) || isHeicNameOrMime(att);
      const base: MessageAttachment = {
        kind: image ? 'image' : 'file',
        name: att.name,
        ...(att.mime ? { mime: att.mime } : {})
      };
      if (!image) return base;
      const bytes = await bytesOf(att);
      if (!bytes || bytes.length > MAX_PREVIEW_BYTES) return base;
      const dataUrl = await imagePreviewFromBytes(bytes.toString('base64'), att.mime, att.name);
      return dataUrl ? { ...base, dataUrl } : base;
    })
  );
}

/**
 * Files for mail with another person: each attachment's bytes kept in the
 * mail-file store (interstem/mail-files.ts), shown like any mail attachment
 * and fetchable by its fileId. Throws on an unreadable file or past the caps,
 * before anything is sent.
 */
export async function storeMailFiles(atts: TurnAttachment[]): Promise<MessageAttachment[]> {
  if (atts.length > MAIL_FILES_MAX_COUNT) throw new Error(`At most ${MAIL_FILES_MAX_COUNT} files per mail.`);
  const read: Array<{ att: TurnAttachment; bytes: Buffer }> = [];
  let total = 0;
  for (const att of atts) {
    const bytes = await bytesOf(att);
    if (!bytes) throw new Error(`Couldn’t read ${att.name}.`);
    total += bytes.length;
    read.push({ att, bytes });
  }
  if (total > MAIL_FILES_MAX_BYTES) throw new Error('The files are too large to send: 17 MB in all at most.');
  const out: MessageAttachment[] = [];
  for (const { att, bytes } of read) {
    const mime = att.mime ?? imageMimeFor(att, extname(att.name || att.path || '').toLowerCase()) ?? undefined;
    const stored = await putMailFile(bytes, att.name, mime);
    out.push(await mailFilePreview(stored, bytes));
  }
  return out;
}

/** How a stored mail file shows on its item: a picture with its thumbnail, else a named chip. */
export async function mailFilePreview(
  file: { id: string; name: string; mime: string; size: number },
  bytes: Buffer
): Promise<MessageAttachment> {
  const image = file.mime.startsWith('image/') || isHeicNameOrMime({ name: file.name, mime: file.mime });
  const base: MessageAttachment = { kind: image ? 'image' : 'file', name: file.name, mime: file.mime, fileId: file.id, size: file.size };
  if (!image || bytes.length > MAX_PREVIEW_BYTES) return base;
  const dataUrl = await imagePreviewFromBytes(bytes.toString('base64'), file.mime, file.name);
  return dataUrl ? { ...base, dataUrl } : base;
}

/**
 * Keep each attachment's bytes as a file in `dir` and answer the paths, in
 * order (unreadable ones are skipped — resolveAttachments already names them).
 * Only for a turn that may drive a browser: pi keeps images as base64 in the
 * session and PDFs as their text, so without this copy a "upload the PDF I
 * attached" has no file to upload.
 */
export async function saveAttachmentsTo(atts: TurnAttachment[], dir: string): Promise<string[]> {
  if (!atts.length) return [];
  await mkdir(dir, { recursive: true });
  const paths: string[] = [];
  for (const att of atts) {
    const bytes = await bytesOf(att);
    if (!bytes) continue;
    const name = basename(att.name || att.path || 'attachment') || 'attachment';
    paths.push(await writeToUniquePath(bytes, dir, name));
  }
  return paths;
}

export async function resolveAttachments(atts: TurnAttachment[]): Promise<ResolvedAttachments> {
  const out: ResolvedAttachments = { images: [], textBlocks: [], rejected: [] };
  for (const att of atts) {
    const ext = extname(att.name || att.path || '').toLowerCase();
    const imageMime = imageMimeFor(att, ext);

    // Fast path for pasted images: bytes are already base64, no decode round-trip needed.
    // HEIC never takes this path — it has to be decoded to JPEG first.
    // WebP is the exception too: it goes to the model as JPEG (see webp.ts).
    if (imageMime && imageMime !== 'image/webp' && att.dataBase64 && !att.path && !isHeicNameOrMime(att)) {
      out.images.push({ type: 'image', data: att.dataBase64, mimeType: imageMime });
      continue;
    }

    const bytes = await bytesOf(att);
    if (!bytes) {
      out.rejected.push(att.name);
      continue;
    }

    const fromHeic = await maybeHeicJpeg(att, bytes);
    if (fromHeic) {
      out.images.push({ type: 'image', data: fromHeic.data, mimeType: fromHeic.mimeType });
      continue;
    }
    if (isHeicAttachment(att, bytes)) {
      out.rejected.push(`${att.name} (could not decode HEIC)`);
      continue;
    }

    if (imageMime) {
      const jpeg = looksLikeWebp(bytes) ? await webpToJpeg(bytes) : null;
      out.images.push(
        jpeg
          ? { type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' }
          : { type: 'image', data: bytes.toString('base64'), mimeType: imageMime }
      );
      continue;
    }

    if (ext === '.pdf' || att.mime?.toLowerCase() === 'application/pdf') {
      // Same extractor the folder index uses. One char over the cap so a
      // document that exactly fills it isn't marked truncated. A PDF that
      // can't be parsed (corrupt, encrypted) or has no text layer (a scan —
      // there's no OCR) goes to `rejected` like any other opaque binary.
      const pdf = await extractPdfText(bytes, MAX_INLINE_BYTES + 1);
      if (pdf?.text) {
        const truncated = pdf.text.length > MAX_INLINE_BYTES;
        const body = truncated ? pdf.text.slice(0, MAX_INLINE_BYTES) : pdf.text;
        out.textBlocks.push(fenceText(att.name, '', body, truncated));
      } else {
        out.rejected.push(att.name);
      }
      continue;
    }

    if (looksTextual(att, ext, bytes)) {
      const truncated = bytes.length > MAX_INLINE_BYTES;
      const body = (truncated ? bytes.subarray(0, MAX_INLINE_BYTES) : bytes).toString('utf8');
      out.textBlocks.push(fenceText(att.name, LANG_BY_EXT[ext] ?? '', body, truncated));
      continue;
    }

    out.rejected.push(att.name);
  }
  return out;
}
