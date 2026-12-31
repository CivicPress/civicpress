/**
 * Background images of the room screen: check what was uploaded, re-encode
 * it, and keep the result by the hash of its bytes.
 *
 * What a person uploads is never kept or passed on. The type is read from the
 * content, the picture is decoded and written again (which drops metadata
 * such as the place a photo was taken, and anything hidden in the file), and
 * only that new file reaches a box.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DisplayImage } from '../models/display-settings.js';
import { SHA256_HEX } from './display-settings.js';

/** Largest file accepted, and largest file sent to a box. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const IMAGE_MAX_WIDTH = 3840;
export const IMAGE_MAX_HEIGHT = 2160;
/**
 * Most pixels decoded. A small file can unpack to gigabytes; this is checked
 * on the header, before decoding, and still lets a 48-megapixel photo in.
 */
export const IMAGE_MAX_INPUT_PIXELS = 50_000_000;

export type DisplayImageErrorCode =
  | 'IMAGE_MISSING'
  | 'IMAGE_TOO_LARGE'
  | 'IMAGE_TYPE_NOT_SUPPORTED'
  | 'IMAGE_DIMENSIONS_TOO_LARGE'
  | 'IMAGE_INVALID'
  | 'IMAGE_PROCESSING_UNAVAILABLE';

export class DisplayImageError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: DisplayImageErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'DisplayImageError';
  }
}

type ImageFormat = 'jpeg' | 'png' | 'webp';

/** The format by the first bytes; null for anything else, SVG included. */
export function sniffImageFormat(data: Buffer): ImageFormat | null {
  if (data.length < 12) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpeg';
  if (
    data
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }
  if (
    data.toString('latin1', 0, 4) === 'RIFF' &&
    data.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

/** Loaded on first use: without it only image uploads are unavailable. */
async function loadSharp() {
  try {
    return (await import('sharp')).default;
  } catch {
    throw new DisplayImageError(
      503,
      'IMAGE_PROCESSING_UNAVAILABLE',
      'Images cannot be processed on this server'
    );
  }
}

/** Turn an upload into the image a box may show, or refuse it. */
export async function processDisplayImage(
  input: Buffer
): Promise<{ data: Buffer; image: DisplayImage }> {
  if (input.length > IMAGE_MAX_BYTES) {
    throw new DisplayImageError(
      413,
      'IMAGE_TOO_LARGE',
      'The image is larger than 10 MB'
    );
  }
  const format = sniffImageFormat(input);
  if (!format) {
    throw new DisplayImageError(
      415,
      'IMAGE_TYPE_NOT_SUPPORTED',
      'Use a PNG, JPEG or WebP image'
    );
  }
  const sharp = await loadSharp();
  const open = () =>
    sharp(input, { limitInputPixels: IMAGE_MAX_INPUT_PIXELS, failOn: 'error' });

  let data: Buffer;
  let type: ImageFormat = format;
  try {
    const meta = await sharp(input, { limitInputPixels: false }).metadata();
    if (meta.width * meta.height > IMAGE_MAX_INPUT_PIXELS) {
      throw new DisplayImageError(
        422,
        'IMAGE_DIMENSIONS_TOO_LARGE',
        'The image has too many pixels (50 megapixels at most)'
      );
    }
    // Metadata is left out by default, so the turn a camera only noted there
    // must be made real first.
    const picture = () =>
      open().autoOrient().resize({
        width: IMAGE_MAX_WIDTH,
        height: IMAGE_MAX_HEIGHT,
        fit: 'inside',
        withoutEnlargement: true,
      });
    data =
      format === 'png'
        ? await picture().png().toBuffer()
        : format === 'webp'
          ? await picture().webp({ quality: 90 }).toBuffer()
          : await picture().jpeg({ quality: 90 }).toBuffer();
    if (data.length > IMAGE_MAX_BYTES) {
      // A photo saved as PNG can stay above the limit.
      type = 'webp';
      data = await picture().webp({ quality: 85 }).toBuffer();
    }
  } catch (error) {
    if (error instanceof DisplayImageError) throw error;
    throw new DisplayImageError(
      422,
      'IMAGE_INVALID',
      'The image is damaged or could not be read'
    );
  }
  if (data.length > IMAGE_MAX_BYTES) {
    throw new DisplayImageError(
      413,
      'IMAGE_TOO_LARGE',
      'The image is larger than 10 MB'
    );
  }
  return {
    data,
    image: {
      sha256: crypto.createHash('sha256').update(data).digest('hex'),
      size: data.length,
      content_type: `image/${type}`,
    },
  };
}

/** The stored images: one file per hash, under the system data folder. */
export class DisplayImageStore {
  constructor(private dir: string) {}

  private file(sha256: string): string {
    if (!SHA256_HEX.test(sha256)) throw new Error('Not an image hash');
    return path.join(this.dir, sha256);
  }

  async write(sha256: string, data: Buffer): Promise<void> {
    const target = this.file(sha256);
    await fs.mkdir(this.dir, { recursive: true });
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, data);
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** The bytes, or null when the file is not there. */
  async read(sha256: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.file(sha256));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async remove(sha256: string): Promise<void> {
    await fs.rm(this.file(sha256), { force: true });
  }
}
