/**
 * Client-side image preparation for photos picked from a phone's gallery or camera.
 *
 * A normal phone photo is 2-10 MB, but the server accepts only a small image (see imageLimits.ts), so every photo is
 * decoded, scaled down and re-encoded as JPEG here BEFORE it is sent. The result is guaranteed to fit a character
 * budget (quality is lowered, then the picture is scaled down further, until it does), or a plain-language
 * ImageError is thrown. A photo is never sent as it came off the phone.
 */
import { PROFILE_IMAGE_MAX_CHARS, PROPERTY_IMAGE_MAX_CHARS } from './imageLimits';

export interface CompressOptions {
  maxWidth?: number;
  maxHeight?: number;
  /** Starting JPEG quality (0-1). Lowered automatically if the picture does not fit `maxChars`. */
  quality?: number;
  cropToSquare?: boolean;
  /** The finished data URL must be no longer than this many characters. */
  maxChars?: number;
}

/** Small round profile pictures (about 30-60 KB). */
export const AVATAR_PRESET: CompressOptions = { maxWidth: 400, maxHeight: 400, quality: 0.85, cropToSquare: true, maxChars: Math.floor(PROFILE_IMAGE_MAX_CHARS * 0.4) };
/** Property cover photos: sharper and wider (about 100-250 KB). Fits under the server limit with a wide margin. */
export const PROPERTY_PRESET: CompressOptions = { maxWidth: 1280, maxHeight: 960, quality: 0.82, cropToSquare: false, maxChars: Math.floor(PROPERTY_IMAGE_MAX_CHARS * 0.7) };

/** An error whose message is safe and useful to show to the person who picked the photo. */
export class ImageError extends Error {
  constructor(message: string) { super(message); this.name = 'ImageError'; }
}

const MAX_SOURCE_BYTES = 40 * 1024 * 1024; // refuse absurd files before trying to decode them
const UNSUPPORTED = 'This photo could not be read. It may be in a format this phone cannot open (for example HEIC). Please choose a JPEG or PNG photo, or take a new one.';

type Decoded = { source: CanvasImageSource; width: number; height: number; release: () => void };

function decodeWithImageElement(file: Blob): Promise<Decoded> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ source: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, release: () => URL.revokeObjectURL(url) });
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode failed')); };
    img.src = url;
  });
}

async function decodeWithBitmap(file: Blob): Promise<Decoded> {
  if (typeof createImageBitmap !== 'function') throw new Error('no createImageBitmap');
  const bmp = await createImageBitmap(file);
  return { source: bmp, width: bmp.width, height: bmp.height, release: () => bmp.close?.() };
}

async function decode(file: Blob): Promise<Decoded> {
  try { return await decodeWithImageElement(file); } catch { /* try the other decoder */ }
  try { return await decodeWithBitmap(file); } catch { throw new ImageError(UNSUPPORTED); }
}

/**
 * Returns a JPEG data URL no longer than `options.maxChars`. Throws ImageError (with a message fit for the user) when the
 * file is empty, too large, not an image, cannot be decoded, or cannot be made small enough.
 */
export async function compressImageFile(file: File | Blob, options: CompressOptions = {}): Promise<string> {
  const { maxWidth = 400, maxHeight = 400, quality = 0.85, cropToSquare = true, maxChars = Math.floor(PROFILE_IMAGE_MAX_CHARS * 0.4) } = options;

  if (!file || !file.size) throw new ImageError('That file is empty. Please choose another photo.');
  if (file.size > MAX_SOURCE_BYTES) throw new ImageError('That photo is too large (over 40 MB). Please choose a smaller one.');
  // Some Android pickers report no type at all, so an empty type is allowed through and decoding decides.
  if (file.type && !file.type.toLowerCase().startsWith('image/')) throw new ImageError('Please choose a photo (JPEG, PNG or WebP), not another kind of file.');

  const img = await decode(file);
  try {
    const sw = img.width, sh = img.height;
    if (!sw || !sh) throw new ImageError(UNSUPPORTED);

    // Which part of the picture to keep
    let sx = 0, sy = 0, cw = sw, ch = sh;
    if (cropToSquare) {
      const side = Math.min(sw, sh);
      sx = (sw - side) / 2; sy = (sh - side) / 2; cw = side; ch = side;
    }
    // Starting size: never enlarge
    const fit = Math.min(1, maxWidth / cw, maxHeight / ch);
    let dw = Math.max(1, Math.round(cw * fit));
    let dh = Math.max(1, Math.round(ch * fit));

    const canvas = document.createElement('canvas');
    for (let round = 0; round < 6; round++) {
      canvas.width = dw; canvas.height = dh;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) throw new ImageError('This phone could not prepare the photo. Please try again.');
      ctx.fillStyle = '#FFFFFF'; // JPEG has no transparency
      ctx.fillRect(0, 0, dw, dh);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img.source, sx, sy, cw, ch, 0, 0, dw, dh);

      for (let q = quality; q >= 0.4; q -= 0.1) {
        const out = canvas.toDataURL('image/jpeg', Math.max(0.4, q));
        if (/^data:image\/jpeg;base64,/.test(out) && out.length <= maxChars) return out;
      }
      // Still too big at the lowest quality: make the picture itself smaller and try again.
      dw = Math.max(1, Math.round(dw * 0.8));
      dh = Math.max(1, Math.round(dh * 0.8));
    }
    throw new ImageError('This photo could not be made small enough to save. Please choose a different one.');
  } finally {
    img.release();
  }
}

/** Message to show for any failure from compressImageFile. */
export function imageErrorMessage(err: unknown): string {
  return err instanceof ImageError ? err.message : 'Could not use that photo. Please try another one.';
}
