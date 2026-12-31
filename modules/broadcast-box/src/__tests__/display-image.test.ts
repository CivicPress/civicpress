/** Room screen images: what is refused, and what a stored one looks like. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import {
  DisplayImageStore,
  IMAGE_MAX_BYTES,
  processDisplayImage,
} from '../services/display-image.js';

const plain = (width: number, height: number) =>
  sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 30, b: 9 } },
  });

/** A PNG whose header claims a size its data does not have. */
function pngClaiming(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const b of body) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(1000))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('processDisplayImage', () => {
  it.each(['png', 'jpeg', 'webp'] as const)(
    'accepts %s, and names the result by its own hash and size',
    async (format) => {
      const input = await plain(64, 48).toFormat(format).toBuffer();
      const { data, image } = await processDisplayImage(input);
      expect(image).toEqual({
        sha256: createHash('sha256').update(data).digest('hex'),
        size: data.length,
        content_type: `image/${format}`,
      });
      const meta = await sharp(data).metadata();
      expect([meta.format, meta.width, meta.height]).toEqual([format, 64, 48]);
    }
  );

  it('scales a larger picture down to 3840x2160 at most, keeping its shape', async () => {
    const input = await plain(6000, 3000).jpeg().toBuffer();
    const meta = await sharp(
      (await processDisplayImage(input)).data
    ).metadata();
    expect([meta.width, meta.height]).toEqual([3840, 1920]);
  });

  it('removes the metadata, and turns the picture as it asked', async () => {
    const input = await plain(80, 40)
      .withExif({
        IFD0: { Artist: 'A Person' },
        IFD3: { GPSLatitude: '45/1 40/1 0/1' },
      })
      .withMetadata({ orientation: 6 })
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><secret/></x:xmpmeta>')
      .jpeg()
      .toBuffer();
    expect((await sharp(input).metadata()).exif).toBeDefined();

    const { data } = await processDisplayImage(input);
    const meta = await sharp(data).metadata();
    expect([meta.width, meta.height]).toEqual([40, 80]);
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.iptc).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    expect(data.includes(Buffer.from('secret'))).toBe(false);
  });

  it('drops anything appended after the picture', async () => {
    const input = Buffer.concat([
      await plain(20, 20).png().toBuffer(),
      Buffer.from('<script>alert(1)</script>'),
    ]);
    const { data } = await processDisplayImage(input);
    expect(data.includes(Buffer.from('<script>'))).toBe(false);
  });

  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>';
  it.each([
    ['SVG', Buffer.from(svg)],
    ['SVG with an XML header', Buffer.from(`<?xml version="1.0"?>${svg}`)],
    ['text', Buffer.from('this is not a picture at all')],
    ['a GIF', Buffer.from('GIF89a and then some more bytes')],
    ['nothing', Buffer.alloc(0)],
  ])('refuses %s by its content (415)', async (_what, input) => {
    await expect(processDisplayImage(input)).rejects.toMatchObject({
      httpStatus: 415,
      code: 'IMAGE_TYPE_NOT_SUPPORTED',
    });
  });

  it('refuses SVG hiding behind the first bytes of a PNG', async () => {
    const input = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from(svg),
    ]);
    await expect(processDisplayImage(input)).rejects.toMatchObject({
      code: 'IMAGE_INVALID',
    });
  });

  it('refuses a file over 10 MB', async () => {
    await expect(
      processDisplayImage(Buffer.alloc(IMAGE_MAX_BYTES + 1, 0xff))
    ).rejects.toMatchObject({ httpStatus: 413, code: 'IMAGE_TOO_LARGE' });
  });

  it('refuses a small file that unpacks to too many pixels', async () => {
    const input = pngClaiming(30_000, 30_000);
    expect(input.length).toBeLessThan(200);
    await expect(processDisplayImage(input)).rejects.toMatchObject({
      httpStatus: 422,
      code: 'IMAGE_DIMENSIONS_TOO_LARGE',
    });
  });

  it('refuses a cut-off file', async () => {
    const noise = await sharp({
      create: {
        width: 400,
        height: 400,
        channels: 3,
        noise: { type: 'gaussian', mean: 128, sigma: 40 },
        background: 'black',
      },
    })
      .jpeg()
      .toBuffer();
    await expect(
      processDisplayImage(noise.subarray(0, noise.length / 2))
    ).rejects.toMatchObject({ httpStatus: 422, code: 'IMAGE_INVALID' });
  });
});

describe('DisplayImageStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-display-store-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes, reads and removes by hash, leaving no temporary files', async () => {
    const store = new DisplayImageStore(join(dir, 'images'));
    const hash = 'c'.repeat(64);
    expect(await store.read(hash)).toBeNull();
    await store.write(hash, Buffer.from('one'));
    expect(await store.read(hash)).toEqual(Buffer.from('one'));
    expect(readdirSync(join(dir, 'images'))).toEqual([hash]);
    await store.remove(hash);
    expect(await store.read(hash)).toBeNull();
  });

  it('refuses a name that is not a hash', async () => {
    const store = new DisplayImageStore(dir);
    await expect(store.read('../../etc/passwd')).rejects.toThrow();
  });
});
