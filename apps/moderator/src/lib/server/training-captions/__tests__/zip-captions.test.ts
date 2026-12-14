import { describe, expect, it } from 'vitest';
import { CAPTION_LIMITS } from '$lib/training-captions';
import { deflateRawSync } from 'node:zlib';
import { inflateAtMost, readZipCaptions, ZIP_READ_LIMITS } from '../zip-captions';
import {
  datasetZip,
  fakeImage,
  directoryEntry,
  handZip,
  IMAGE_MARKER,
  imageMarkerOffsets,
  localHeader,
  rangeServer,
  wholeFileAs206,
} from './zip-range-fixture';

const URL = 'https://storage.example/dataset.zip';

describe('readZipCaptions: text only', () => {
  it('returns the captions and never requests a byte of a dataset image', async () => {
    const zip = await datasetZip({
      'img/001.png': fakeImage(),
      'img/001.txt': 'a cat, sitting',
      'img/002.png': fakeImage(),
      'img/002.txt': 'a dog',
    });
    const markers = imageMarkerOffsets(zip);
    expect(markers.length).toBeGreaterThan(100);
    const server = rangeServer(zip);

    const out = await readZipCaptions(server.fetchFn, URL);

    expect(out).toEqual({
      status: 'ok',
      captionFiles: 2,
      truncated: false,
      captions: [
        { file: 'img/001.txt', text: 'a cat, sitting', cut: false },
        { file: 'img/002.txt', text: 'a dog', cut: false },
      ],
    });
    const touched = markers.filter((at) => server.served.some(([s, e]) => at <= e && at >= s));
    expect(touched).toEqual([]);
    expect(JSON.stringify(out)).not.toContain(IMAGE_MARKER);
  });

  it('reads deflated captions', async () => {
    const zip = await datasetZip({ 'a.png': fakeImage(), 'a.txt': 'deflated caption' }, 'DEFLATE');
    const out = await readZipCaptions(rangeServer(zip).fetchFn, URL);
    expect(out.status === 'ok' && out.captions).toEqual([
      { file: 'a.txt', text: 'deflated caption', cut: false },
    ]);
  });

  it('shows the start of a deflate bomb, cut, without inflating it all', async () => {
    // About 1000:1: the compressed-byte bound alone would let this inflate to megabytes.
    const zip = await datasetZip({ 'a.txt': 'a'.repeat(4 * 1024 * 1024) }, 'DEFLATE');
    expect(zip.length).toBeLessThan(10_000);
    const out = await readZipCaptions(rangeServer(zip).fetchFn, URL);
    expect(out.status === 'ok' && out.captions).toEqual([
      { file: 'a.txt', text: 'a'.repeat(CAPTION_LIMITS.captionBytes), cut: true },
    ]);
  });

  it('stops inflating at the limit, and reads a stream that is not deflate as null', async () => {
    const bomb = deflateRawSync(Buffer.alloc(8 * 1024 * 1024, 'a'));
    expect((await inflateAtMost(bomb, 2049))?.length).toBe(2049);
    expect(await inflateAtMost(Buffer.from([0xff, 0xff, 0xff]), 2049)).toBeNull();
  });

  it('passes on no binary content behind a .txt name', async () => {
    const zip = await datasetZip({ 'x.txt': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]) });
    const out = await readZipCaptions(rangeServer(zip).fetchFn, URL);
    expect(out.status === 'ok' && out.captions).toEqual([
      { file: 'x.txt', text: null, cut: false },
    ]);
  });

  it('is unavailable, and cancels the body, when storage ignores the range request', async () => {
    const zip = await datasetZip({ 'a.png': fakeImage(), 'a.txt': 'caption' });
    const server = rangeServer(zip, { ranges: false });
    const out = await readZipCaptions(server.fetchFn, URL);
    expect(out.status).toBe('unavailable');
    expect(server.state).toEqual({ wholeFile: 1, cancelled: 1 });
  });
});

describe('readZipCaptions: caps', () => {
  it(`returns at most ${CAPTION_LIMITS.files} caption files and says it was cut`, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i <= CAPTION_LIMITS.files; i++)
      files[`${String(i).padStart(5, '0')}.txt`] = `t${i}`;
    const out = await readZipCaptions(rangeServer(await datasetZip(files)).fetchFn, URL);
    expect(out.status === 'ok' && [out.captions.length, out.captionFiles, out.truncated]).toEqual([
      CAPTION_LIMITS.files,
      CAPTION_LIMITS.files + 1,
      true,
    ]);
  });

  it(`cuts a caption to ${CAPTION_LIMITS.captionBytes} bytes`, async () => {
    // Multi-byte, so a cap counted in characters instead of bytes would let through about twice as much.
    const long = 'cät, '.repeat(1000);
    for (const compression of ['STORE', 'DEFLATE'] as const) {
      const zip = await datasetZip({ 'long.txt': long }, compression);
      const out = await readZipCaptions(rangeServer(zip).fetchFn, URL);
      const c = out.status === 'ok' ? out.captions[0] : null;
      expect(c?.cut).toBe(true);
      expect(Buffer.byteLength(c?.text ?? '')).toBeLessThanOrEqual(CAPTION_LIMITS.captionBytes);
      expect(Buffer.byteLength(c?.text ?? '')).toBeGreaterThan(CAPTION_LIMITS.captionBytes - 10);
    }
  });

  it(`stops at ${CAPTION_LIMITS.totalBytes} bytes of caption text in one response`, async () => {
    const files: Record<string, string> = {};
    const each = 'x'.repeat(2000);
    for (let i = 0; i < 1100; i++) files[`${String(i).padStart(4, '0')}.txt`] = each;
    const out = await readZipCaptions(rangeServer(await datasetZip(files)).fetchFn, URL);
    if (out.status !== 'ok') throw new Error(out.status);
    const total = out.captions.reduce((n, c) => n + Buffer.byteLength(c.text ?? ''), 0);
    expect(out.truncated).toBe(true);
    expect(total).toBeLessThanOrEqual(CAPTION_LIMITS.totalBytes);
    expect(out.captions.length).toBe(Math.floor(CAPTION_LIMITS.totalBytes / 2000));
  });
});

describe('readZipCaptions: a lying server or zip never gets an image byte fetched', () => {
  const image = Buffer.from(fakeImage(40_000));
  const touched = (zip: Buffer, served: [number, number][]) =>
    imageMarkerOffsets(zip).filter((at) => served.some(([s, e]) => at >= s && at <= e)).length;

  it('the honest hand-written zip reads, as the control for the cases below', async () => {
    const zip = handZip([
      { name: 'a.png', data: image },
      { name: 'a.txt', data: Buffer.from('a cat') },
    ]);
    const server = rangeServer(zip);
    const out = await readZipCaptions(server.fetchFn, URL);
    expect(out.status === 'ok' && out.captions[0].text).toBe('a cat');
    expect(touched(zip, server.served)).toBe(0);
  });

  it('refuses a 206 that is not the range asked for, before reading its body', async () => {
    const zip = handZip([
      { name: 'a.png', data: image },
      { name: 'a.txt', data: Buffer.from('a cat') },
    ]);
    const server = wholeFileAs206(zip);
    expect((await readZipCaptions(server.fetchFn, URL)).status).toBe('unavailable');
    expect(server.state.served).toBe(1);
  });

  it('refuses an end record that puts the directory over entry data', async () => {
    const honest = handZip([
      { name: 'a.png', data: image },
      { name: 'a.txt', data: Buffer.from('a cat') },
    ]);
    const cdOffset = honest.readUInt32LE(honest.length - 6);
    const cdSize = honest.readUInt32LE(honest.length - 10);
    const zip = handZip(
      [
        { name: 'a.png', data: image },
        { name: 'a.txt', data: Buffer.from('a cat') },
      ],
      { cdOffset: 0, cdSize: cdOffset + cdSize }
    );
    const server = rangeServer(zip);
    expect((await readZipCaptions(server.fetchFn, URL)).status).toBe('unavailable');
    // Bytes must be read to be told apart from a directory: the first 1 KB chunk, not the claimed 40 KB.
    const read = server.served.reduce((n, [s, e]) => n + e - s + 1, 0);
    expect(read).toBeLessThanOrEqual(1024 + 42);
  });

  it('refuses a caption entry that points into an image entry', async () => {
    const zip = handZip([{ name: 'a.png', data: image }], {
      extraDirectory: [{ name: 'b.txt', offset: 30 + 5 + 10_000, size: 2048 }],
    });
    const server = rangeServer(zip);
    expect((await readZipCaptions(server.fetchFn, URL)).status).toBe('unavailable');
    expect(touched(zip, server.served)).toBe(0);
  });

  it('refuses one that points at a header hidden inside an image', async () => {
    const hidden = Buffer.concat([
      image.subarray(0, 10_000),
      localHeader('b.txt', 4),
      Buffer.from('hey!'),
      image.subarray(10_000),
    ]);
    const zip = handZip([{ name: 'a.png', data: hidden }], {
      extraDirectory: [{ name: 'b.txt', offset: 30 + 5 + 10_000, size: 4 }],
    });
    const server = rangeServer(zip);
    const out = await readZipCaptions(server.fetchFn, URL);
    expect(out.status).toBe('unavailable');
    expect(JSON.stringify(out)).not.toContain('hey!');
    expect(touched(zip, server.served)).toBe(0);
  });

  it('refuses an end record that points at a directory hidden inside an image', async () => {
    // Inside the image: a header and text for b.txt, then a one-record directory naming it.
    const at = 30 + 5 + 10_000;
    const header = Buffer.concat([localHeader('b.txt', 4), Buffer.from('hey!')]);
    const fakeDir = directoryEntry({ name: 'b.txt', size: 4, offset: at });
    const hidden = Buffer.concat([
      image.subarray(0, 10_000),
      header,
      fakeDir,
      image.subarray(10_000),
    ]);
    const zip = handZip([{ name: 'a.png', data: hidden }], {
      cdOffset: at + header.length,
      cdSize: fakeDir.length,
      entries: 1,
    });
    const out = await readZipCaptions(rangeServer(zip).fetchFn, URL);
    expect(out.status).toBe('unavailable');
    expect(JSON.stringify(out)).not.toContain('hey!');
  });

  it('refuses a directory record that carries an entry in its comment', async () => {
    const caption = Buffer.concat([localHeader('a.txt', 5), Buffer.from('a cat')]);
    const smuggled = Buffer.concat([localHeader('a.png', image.length), image]);
    const record = directoryEntry({ name: 'a.txt', size: 5, offset: smuggled.length });
    record.writeUInt16LE(Math.min(smuggled.length, 0xffff), 32);
    const comment = smuggled.subarray(0, 0xffff);
    const body = Buffer.concat([smuggled, caption]);
    const cd = Buffer.concat([record, comment]);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(body.length, 16);
    const zip = Buffer.concat([body, cd, end]);
    const server = rangeServer(zip);
    expect((await readZipCaptions(server.fetchFn, URL)).status).toBe('unavailable');
    const cdRead = server.served
      .filter(([s]) => s >= body.length)
      .reduce((n, [s, e]) => n + e - s + 1, 0);
    expect(cdRead).toBeLessThanOrEqual(1024 + 42);
  });

  it(`fetches at most about ${ZIP_READ_LIMITS.captionFetchBytes} bytes for captions in one read`, async () => {
    const files: Record<string, Uint8Array> = {};
    const junk = new Uint8Array(3000).fill(0xff);
    for (let i = 0; i < 2000; i++) files[`${String(i).padStart(4, '0')}.txt`] = junk;
    const zip = await datasetZip(files);
    const server = rangeServer(zip);
    const out = await readZipCaptions(server.fetchFn, URL);
    expect(out.status === 'ok' && out.truncated).toBe(true);
    const fetched = server.served.reduce((n, [s, e]) => n + e - s + 1, 0);
    const slack = ZIP_READ_LIMITS.concurrency * 3000 + 200_000; // reads in flight + the directory
    expect(fetched).toBeLessThanOrEqual(ZIP_READ_LIMITS.captionFetchBytes + slack);
  });

  it(`makes at most ${ZIP_READ_LIMITS.captionRequests} caption requests, then says it was cut`, async () => {
    // Every caption behind an image, so no two share a request; written in reverse name order, so the
    // captions kept are the first by name, not the first in the file.
    const files: Record<string, string> = {};
    for (let i = 1099; i >= 0; i--) {
      const n = String(i).padStart(4, '0');
      files[`${n}.png`] = fakeImage(200);
      files[`${n}.txt`] = `caption ${n}`;
    }
    const zip = await datasetZip(files);
    const server = rangeServer(zip);
    const out = await readZipCaptions(server.fetchFn, URL);
    const cdOffset = zip.readUInt32LE(zip.length - 6);
    const captionRequests = server.served.filter(([s]) => s < cdOffset).length;
    expect(captionRequests).toBe(ZIP_READ_LIMITS.captionRequests);
    expect(out.status === 'ok' && out.truncated).toBe(true);
    expect(out.status === 'ok' && out.captions.length).toBe(ZIP_READ_LIMITS.captionRequests);
    expect(out.status === 'ok' && out.captions.at(-1)).toEqual({
      file: '0999.txt',
      text: 'caption 0999',
      cut: false,
    });
  });

  it(`counts a caption's second request against the ${ZIP_READ_LIMITS.captionRequests}`, async () => {
    // A local extra field longer than the directory's makes each caption take a top-up request.
    const files = Array.from({ length: 600 }, (_, i) => ({
      name: `${String(i).padStart(3, '0')}.txt`,
      data: Buffer.from(`caption ${i}`),
      localExtra: 5000,
    }));
    const zip = handZip(files);
    const server = rangeServer(zip);
    const out = await readZipCaptions(server.fetchFn, URL);
    expect(out.status === 'ok' && out.captions[0]).toEqual({
      file: '000.txt',
      text: 'caption 0',
      cut: false,
    });
    const cdOffset = zip.readUInt32LE(zip.length - 6);
    expect(server.served.filter(([s]) => s < cdOffset).length).toBe(
      ZIP_READ_LIMITS.captionRequests
    );
    expect(out.status === 'ok' && out.truncated).toBe(true);
  });

  it('reads captions that sit back to back in shared requests, and no image byte', async () => {
    const files: Record<string, string> = { 'a.png': fakeImage() };
    for (let i = 0; i < 1100; i++) files[`${String(i).padStart(4, '0')}.txt`] = `caption ${i}`;
    files['z.png'] = fakeImage();
    const zip = await datasetZip(files);
    const markers = imageMarkerOffsets(zip);
    const server = rangeServer(zip);
    const out = await readZipCaptions(server.fetchFn, URL);
    expect(out.status === 'ok' && out.truncated).toBe(false);
    expect(out.status === 'ok' && out.captions.length).toBe(1100);
    expect(out.status === 'ok' && out.captions[1099].text).toBe('caption 1099');
    const cdOffset = zip.readUInt32LE(zip.length - 6);
    expect(server.served.filter(([s]) => s < cdOffset).length).toBeLessThan(10);
    expect(markers.filter((at) => server.served.some(([s, e]) => at <= e && at >= s))).toEqual([]);
  });

  // Zero-filled junk passes the record field caps, so only the record signature check stops it.
  it.each([
    ['image bytes', () => Buffer.from(fakeImage(60_000))],
    ['zero-length record lookalikes', () => Buffer.alloc(60_000)],
  ])('reads at most one chunk past the last real directory record (%s)', async (_, junk) => {
    // A real directory, then junk, all inside the directory the end record claims.
    const files = Array.from({ length: 40 }, (_, i) => ({
      name: `${String(i).padStart(2, '0')}.txt`,
      data: Buffer.from('cap'),
    }));
    const honest = handZip(files);
    const cdOffset = honest.readUInt32LE(honest.length - 6);
    const records = honest.subarray(cdOffset, honest.length - 22);
    expect(records.length).toBeGreaterThan(1024);
    const tailJunk = junk();
    const body = honest.subarray(0, cdOffset);
    const end = Buffer.from(honest.subarray(honest.length - 22));
    end.writeUInt32LE(records.length + tailJunk.length, 12);
    // Counts more records than the junk can be read as within one chunk, so the count check is no help.
    end.writeUInt16LE(1000, 8);
    end.writeUInt16LE(1000, 10);
    const zip = Buffer.concat([body, records, tailJunk, end]);
    const server = rangeServer(zip);
    expect((await readZipCaptions(server.fetchFn, URL)).status).toBe('unavailable');
    const cdRead = server.served
      .filter(([s]) => s >= cdOffset)
      .reduce((n, [s, e]) => n + e - s + 1, 0);
    expect(cdRead).toBeLessThanOrEqual(records.length + ZIP_READ_LIMITS.directoryChunk + 42);
  });
});

describe('a directory that disagrees with its end record', () => {
  const endRecord = (entries: number, cdSize: number, cdOffset: number) => {
    const e = Buffer.alloc(22);
    e.writeUInt32LE(0x06054b50, 0);
    e.writeUInt16LE(entries, 8);
    e.writeUInt16LE(entries, 10);
    e.writeUInt32LE(cdSize, 12);
    e.writeUInt32LE(cdOffset, 16);
    return e;
  };

  it('refuses an uncounted record, so a caption cannot run over the image it hides', async () => {
    const cap = Buffer.concat([localHeader('a.txt', 2), Buffer.from('hi')]);
    const img = Buffer.concat([localHeader('b.png', 4000), Buffer.from(fakeImage(4000))]);
    // a.txt claims 2048 bytes, over b.png; b.png's record is there but the end record counts one.
    const cd = Buffer.concat([
      directoryEntry({ name: 'a.txt', size: 2048, offset: 0 }),
      directoryEntry({ name: 'b.png', size: 4000, offset: cap.length }),
    ]);
    const zip = Buffer.concat([cap, img, cd, endRecord(1, cd.length, cap.length + img.length)]);
    const server = rangeServer(zip);
    expect(await readZipCaptions(server.fetchFn, URL)).toEqual({
      status: 'unavailable',
      reason: 'more directory records than counted',
    });
    const touched = imageMarkerOffsets(zip).filter((at) =>
      server.served.some(([s, e]) => at >= s && at <= e)
    );
    expect(touched).toEqual([]);
  });

  it('refuses a directory with bytes after its last record too short to be one', async () => {
    const honest = handZip([{ name: 'a.txt', data: Buffer.from('hi') }]);
    const cdOffset = honest.readUInt32LE(honest.length - 6);
    const records = honest.subarray(cdOffset, honest.length - 22);
    const tail = Buffer.alloc(45);
    const zip = Buffer.concat([
      honest.subarray(0, cdOffset),
      records,
      tail,
      endRecord(1, records.length + tail.length, cdOffset),
    ]);
    expect(await readZipCaptions(rangeServer(zip).fetchFn, URL)).toEqual({
      status: 'unavailable',
      reason: 'directory records do not match the end record',
    });
  });

  // A literal, not the limit: 4 MB at 16 KB a request keeps one read to ~256 sequential requests.
  it('refuses a directory over 4 MB before reading it', async () => {
    const record = directoryEntry({ name: 'a.txt', size: 0, offset: 0 });
    const n = Math.ceil((4 * 1024 * 1024) / record.length) + 1;
    const cd = Buffer.concat(Array.from({ length: n }, () => record));
    const zip = Buffer.concat([cd, endRecord(n & 0xffff, cd.length, 0)]);
    const server = rangeServer(zip);
    expect((await readZipCaptions(server.fetchFn, URL)).status).toBe('unavailable');
    expect(server.served.length).toBe(1);
  });

  it('answers unavailable, not an error, for a zip64 field shorter than its values', async () => {
    const cap = Buffer.concat([localHeader('a.txt', 2), Buffer.from('hi')]);
    const record = directoryEntry({ name: 'a.txt', size: 0xffffffff, offset: 0xffffffff });
    const extra = Buffer.alloc(4);
    extra.writeUInt16LE(1, 0); // zip64 id, zero-length body
    record.writeUInt16LE(extra.length, 30);
    const cd = Buffer.concat([record, extra]);
    const zip = Buffer.concat([cap, cd, endRecord(1, cd.length, cap.length)]);
    expect(await readZipCaptions(rangeServer(zip).fetchFn, URL)).toEqual({
      status: 'unavailable',
      reason: 'malformed zip64 field',
    });
  });
});

describe('a storage failure mid-read', () => {
  it('gives a storage error as its name only, never its text', async () => {
    const failing = (async () => {
      throw new TypeError(`fetch failed: ${URL}?X-Amz-Signature=secret`);
    }) as unknown as typeof fetch;
    expect(await readZipCaptions(failing, URL)).toEqual({
      status: 'unavailable',
      reason: 'storage read failed: TypeError',
    });
  });

  it('stops issuing requests once the read has failed', async () => {
    // An image between captions, so each caption is its own request.
    const files = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [
        [`${String(i).padStart(3, '0')}.png`, fakeImage(100)],
        [`${String(i).padStart(3, '0')}.txt`, 'a cat'],
      ]).flat()
    );
    const server = rangeServer(await datasetZip(files));
    let calls = 0;
    let returned = false;
    let afterReturn = 0;
    const flaky = (async (url: string, init?: RequestInit) => {
      calls++;
      if (returned) afterReturn++;
      if (calls === 10) throw new TypeError('fetch failed');
      return server.fetchFn(url, init);
    }) as unknown as typeof fetch;
    const out = await readZipCaptions(flaky, URL);
    returned = true;
    expect(out.status).toBe('unavailable');
    await new Promise((r) => setTimeout(r, 50));
    expect(afterReturn).toBe(0);
  });
});
