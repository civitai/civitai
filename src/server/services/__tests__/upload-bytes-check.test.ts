import { S3Client, type GetObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import {
  assertClientImageUrlsUsable,
  assertClientKeysIssuedToCaller,
  UNRECORDED_KEYS_ACCEPTED_UNTIL,
} from '~/server/services/image-url-ownership';
import {
  checkUploadBytes,
  resetUploadBytesCheckMemo,
  UPLOAD_BYTES_PREFIX,
} from '~/server/services/upload-bytes-check';

/** Each object in the fake store: its bytes, or the error the store answers with. */
const store = new Map<string, Buffer | Error>();
const send = vi.spyOn(S3Client.prototype, 'send');

let n = 0;
const newKey = () => `0a0b0c0d-0000-4000-8000-${String(++n).padStart(12, '0')}`;

/** An ISO-BMFF file's first box, as an encoder writes it. */
const ftyp = (brand: string, compatible: string[]) => {
  const brands = [brand, ...compatible];
  const box = Buffer.alloc(16 + 4 * compatible.length);
  box.writeUInt32BE(box.length, 0);
  box.write('ftyp', 4, 'latin1');
  box.write(brand, 8, 'latin1');
  box.writeUInt32BE(0x200, 12);
  compatible.forEach((b, i) => box.write(b, 16 + 4 * i, 'latin1'));
  return Buffer.concat([box, Buffer.alloc(64, brands.length)]);
};

const media: Record<string, Buffer> = {};

beforeAll(async () => {
  const pixels = sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 10, b: 10 } },
  });
  media.png = await pixels.clone().png().toBuffer();
  media.jpeg = await pixels.clone().jpeg().toBuffer();
  media.gif = await pixels.clone().gif().toBuffer();
  media.webp = await pixels.clone().webp().toBuffer();
  media.avif = await pixels.clone().avif().toBuffer();
  media.mp4 = ftyp('isom', ['isom', 'iso2', 'avc1', 'mp41']);
  // EBML header: version, then DocType "webm".
  media.webm = Buffer.from([
    0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
  ]);
});

beforeEach(() => {
  vi.clearAllMocks();
  resetUploadBytesCheckMemo();
  store.clear();
  envMock.set({
    S3_IMAGE_B2_ACCESS_KEY: 'test-access',
    S3_IMAGE_B2_SECRET_KEY: 'test-secret',
    S3_IMAGE_B2_ENDPOINT: 'https://store.invalid',
    S3_IMAGE_B2_BUCKET: 'test-bucket',
  });
  dbMock.dbRead.image.findMany.mockResolvedValue([]);
  dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
  redisMock.redis.mGet.mockImplementation((async (keys: string[]) =>
    keys.map(() => null)) as never);
  send.mockImplementation((async (command: GetObjectCommand) => {
    const object = store.get(command.input.Key!);
    if (object instanceof Error) throw object;
    if (!object) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    const bytes = object.subarray(0, UPLOAD_BYTES_PREFIX);
    return {
      Body: { transformToByteArray: async () => new Uint8Array(bytes) },
      ContentRange: `bytes 0-${bytes.length - 1}/${object.length}`,
      ETag: '"etag-1"',
    };
  }) as never);
});

const stored = (bytes: Buffer | Error) => {
  const key = newKey();
  store.set(key, bytes);
  return key;
};

const warnings = () =>
  loggingMock.logToAxiom.mock.calls
    .map(([entry]) => entry as { name?: string; payload?: Record<string, unknown> })
    .filter((entry) => entry.name === 'upload-bytes-check')
    .map((entry) => entry.payload ?? {});

describe('upload bytes check', () => {
  it('records an upload that is not media at a checked site, leaving the save result unchanged', async () => {
    const key = stored(Buffer.from('<!doctype html><html><body>hello</body></html>'));

    await expect(
      assertClientImageUrlsUsable({ urls: [key], userId: 7, site: 'cover-image' })
    ).resolves.toBeUndefined();

    await vi.waitFor(() =>
      expect(warnings()).toEqual([
        expect.objectContaining({
          outcome: 'mismatched',
          site: 'cover-image',
          key,
          etag: '"etag-1"',
          head: Buffer.from('<!doctype html><').toString('hex'),
        }),
      ])
    );
    // A ranged read of the prefix, never the whole object.
    expect(send.mock.calls[0][0].input).toMatchObject({
      Key: key,
      Range: `bytes=0-${UPLOAD_BYTES_PREFIX - 1}`,
    });
  });

  it('passes real image and video prefixes without logging', async () => {
    const keys = Object.values(media).map(stored);

    const results = await checkUploadBytes({ keys, site: 'test' });

    expect(results).toEqual(keys.map((key) => ({ key, outcome: 'passed' })));
    expect(warnings()).toEqual([]);
  });

  it('logs an ISO-BMFF file of another brand as its own outcome', async () => {
    const keys = [stored(ftyp('qt  ', ['qt  '])), stored(ftyp('heic', ['mif1', 'heic']))];

    const results = await checkUploadBytes({ keys, site: 'test', claimedType: 'video' });

    expect(results.map((r) => r.outcome)).toEqual(['other_container', 'other_container']);
    expect(warnings().map((w) => [w.brand, w.claimedType])).toEqual([
      ['qt  ', 'video'],
      ['heic', 'video'],
    ]);
  });

  it('records a store that errors as unavailable, without throwing', async () => {
    const key = stored(Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 503 } }));

    const results = await checkUploadBytes({ keys: [key], site: 'test' });

    expect(results).toEqual([{ key, outcome: 'unavailable' }]);
    expect(warnings()).toEqual([
      expect.objectContaining({ outcome: 'unavailable', keys: key, error: 'boom' }),
    ]);
  });

  it('gives up on a store that never answers at its deadline', async () => {
    const key = newKey();
    // Answers only when aborted, or gives up by itself after 1.5s so an unbounded read fails legibly.
    send.mockImplementation(
      ((_: unknown, options?: { abortSignal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')));
          setTimeout(() => reject(new Error('never aborted')), 1_500);
        })) as never
    );

    const started = Date.now();
    const results = await checkUploadBytes({ keys: [key], site: 'test', deadlineMs: 50 });

    expect(results).toEqual([{ key, outcome: 'unavailable' }]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('skips a key that already has an Image row', async () => {
    const key = stored(Buffer.from('<html>'));
    dbMock.dbRead.image.findMany.mockResolvedValue([{ url: key }] as never);

    const results = await checkUploadBytes({ keys: [key], site: 'test' });

    expect(results).toEqual([{ key, outcome: 'skipped_row' }]);
    expect(send).not.toHaveBeenCalled();
  });

  it('reads a key once across the checks of one save, and not again once marked', async () => {
    const key = stored(media.png);

    await checkUploadBytes({ keys: [key], site: 'test' });
    expect(await checkUploadBytes({ keys: [key], site: 'test' })).toEqual([
      { key, outcome: 'skipped_seen' },
    ]);
    expect(redisMock.redis.set).toHaveBeenCalledWith(
      expect.stringContaining(key),
      'passed:"etag-1"',
      { EX: 60 * 60 }
    );

    // Another process: the marker it finds answers for it.
    resetUploadBytesCheckMemo();
    redisMock.redis.mGet.mockResolvedValue(['passed:"etag-1"'] as never);
    expect(await checkUploadBytes({ keys: [key], site: 'test' })).toEqual([
      { key, outcome: 'skipped_seen' },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  // A passed key gets an Image row soon, so its marker is short to bound Redis memory.
  it('keeps a marker an hour for a passed key and a day for one that did not pass', async () => {
    const keys = [stored(media.png), stored(Buffer.from('<html>')), stored(ftyp('qt  ', []))];

    await checkUploadBytes({ keys, site: 'test' });

    const ttls = new Map(
      redisMock.redis.set.mock.calls.map(([, value, options]) => [
        String(value).split(':')[0],
        (options as { EX: number }).EX,
      ])
    );
    expect(Object.fromEntries(ttls)).toEqual({
      passed: 60 * 60,
      mismatched: 24 * 60 * 60,
      other_container: 24 * 60 * 60,
    });
  });

  it('reads nothing while the off switch is on', async () => {
    // The Flipt SDK's own local override, which `isFlipt` honours before asking Flipt.
    const { localOverrides } = (
      globalThis as unknown as {
        __civitaiFliptClient: { config: { localOverrides: Record<string, string> } };
      }
    ).__civitaiFliptClient.config;
    const key = stored(Buffer.from('<html>'));
    localOverrides['upload-bytes-check-off'] = 'on';
    try {
      expect(await checkUploadBytes({ keys: [key], site: 'test' })).toEqual([]);
    } finally {
      delete localOverrides['upload-bytes-check-off'];
    }
    expect(send).not.toHaveBeenCalled();
    // Off again: the same key is read.
    expect(await checkUploadBytes({ keys: [key], site: 'test' })).toEqual([
      { key, outcome: 'mismatched' },
    ]);
  });

  it('reads at most 16 keys per call, and records a key with no object as missing', async () => {
    const keys = [newKey(), ...Array.from({ length: 16 }, () => stored(media.png))];

    const results = await checkUploadBytes({ keys, site: 'test' });

    expect(send).toHaveBeenCalledTimes(16);
    expect(results.filter((r) => r.outcome === 'skipped_over_cap')).toEqual([
      { key: keys[16], outcome: 'skipped_over_cap' },
    ]);
    expect(results.find((r) => r.key === keys[0])).toEqual({ key: keys[0], outcome: 'missing' });
  });

  it('reads a key the issue check accepts, and nothing for one it refuses', async () => {
    const CALLER = 7;
    const before = new Date(UNRECORDED_KEYS_ACCEPTED_UNTIL.getTime() - 1);
    const after = new Date(UNRECORDED_KEYS_ACCEPTED_UNTIL.getTime() + 1);
    const issuedTo = new Map<string, number>();
    redisMock.redis.mGet.mockImplementation((async (keys: string[]) =>
      keys.map((k) => {
        const owner = issuedTo.get(k.slice(k.lastIndexOf(':') + 1));
        return k.includes('upload-key-owner') && owner ? String(owner) : null;
      })) as never);
    const issue = (owner?: number) => {
      const key = stored(Buffer.from('<html>'));
      if (owner) issuedTo.set(key, owner);
      return key;
    };
    const readsOf = (key: string) => send.mock.calls.filter(([c]) => c.input.Key === key).length;
    const accepts = async (key: string, now: Date) => {
      await assertClientKeysIssuedToCaller({ urls: [key], userId: CALLER, now });
      await vi.waitFor(() => expect(readsOf(key)).toBe(1));
    };
    const refuses = async (key: string, now: Date) => {
      await expect(
        assertClientKeysIssuedToCaller({ urls: [key], userId: CALLER, now })
      ).rejects.toThrow();
      // A check started by the refused call would claim the key, and this one would skip it.
      expect(await checkUploadBytes({ keys: [key], site: 'test' })).toEqual([
        { key, outcome: 'mismatched' },
      ]);
    };

    await accepts(issue(CALLER), after);
    await accepts(issue(), before);
    await refuses(issue(), after);
    await refuses(issue(8), before);
  });

  it('reads nothing when called with a transaction client', async () => {
    const key = stored(Buffer.from('<html>'));
    const tx = { $queryRaw: vi.fn(async () => []) };

    expect(await checkUploadBytes({ keys: [key], site: 'test', db: tx })).toEqual([
      { key, outcome: 'skipped_transaction' },
    ]);
    // A check started by this call would claim the key first, and the one below would skip it.
    await assertClientImageUrlsUsable({ urls: [key], userId: 7, db: tx as never });
    expect(await checkUploadBytes({ keys: [key], site: 'test' })).toEqual([
      { key, outcome: 'mismatched' },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reads nothing for a key the save refuses', async () => {
    const key = stored(Buffer.from('<html>'));
    // Another user's row has the key.
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{}]);

    await expect(assertClientImageUrlsUsable({ urls: [key], userId: 7 })).rejects.toThrow();
    expect(await checkUploadBytes({ keys: [key], site: 'test' })).toEqual([
      { key, outcome: 'mismatched' },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
