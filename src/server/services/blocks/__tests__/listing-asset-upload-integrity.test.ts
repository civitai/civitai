import { createHash } from 'crypto';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as LoggingClient from '~/server/logging/client';
import type * as S3Utils from '~/utils/s3-utils';

/**
 * Listing media — the upload measurement must still describe the stored object at
 * the moment it is RELIED UPON, not merely at the moment it was taken.
 *
 * `persistListingAssetImage` derives an `Image` row's width / height / MIME / byte
 * size from the bytes it reads back out of the store, precisely so those columns
 * are not a client claim. Every listing attach rule is expressed over exactly those
 * columns. But the upload grant for a key outlives that measurement, so between
 * persist and attach the object at the key can become different bytes while the row
 * keeps describing the old ones — at which point the attach gate is validating a
 * description rather than the media it is about.
 *
 * 🔴 THIS IS A SEAM TEST, and deliberately not two isolated ones. Persist WRITES an
 * integrity token into `Image.metadata` and attach READS it back; each half is
 * trivially "correct" on its own while the pair does nothing at all, if they
 * disagree about the metadata key or the comparison. So every case below runs the
 * REAL persist proc, takes the metadata blob it actually produced, puts THAT on the
 * row the REAL attach proc loads, and only then varies the store.
 *
 * The dimension every case varies is the identity of the stored object, and the
 * fixtures cross it in both directions: an untouched object attaches (proving the
 * guard is not a blanket reject), a replaced one does not.
 *
 * 🔴 SECOND DIMENSION: THE ASSET KIND. The guard is placed ONCE, in the shared
 * `loadValidatedImage`, precisely so all three attach procs inherit it rather than
 * re-deriving it — which means "it is placed once" is a claim about all three, and
 * covering only `icon` leaves it pinned for none of the others. A guard narrowed to
 * a single kind is a one-word edit away and, covered from one kind only, is
 * INVISIBLE. So the accept/refuse pair below is run across icon, cover AND
 * screenshot, each through its own real proc.
 */

const { mockRead, mockWrite, mockCreateImage, mockS3Send, mockLogToAxiom } = vi.hoisted(() => {
  const db = {
    appListing: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      update: vi.fn(async (..._a: unknown[]) => ({})),
    },
    appListingScreenshot: {
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
      count: vi.fn(async (..._a: unknown[]) => 0),
      create: vi.fn(async (..._a: unknown[]) => ({})),
    },
    image: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    // The deal-file copy check: no deal file points at these images.
    $queryRaw: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    $transaction: vi.fn(async (arg: unknown) => {
      if (typeof arg === 'function') return (arg as (tx: unknown) => unknown)(db);
      return Promise.all(arg as Promise<unknown>[]);
    }),
  };
  return {
    mockRead: db,
    mockWrite: db,
    mockCreateImage: vi.fn(async (..._a: unknown[]) => ({ id: 777 })),
    mockS3Send: vi.fn(),
    mockLogToAxiom: vi.fn(async (..._a: unknown[]) => undefined),
  };
});

vi.mock('~/server/db/client', () => ({ dbRead: mockRead, dbWrite: mockWrite }));
// Only the SINK is replaced — every field the service decides to emit is the real
// one, so an assertion here is about what an operator would actually receive.
vi.mock('~/server/logging/client', async (importOriginal) => ({
  ...(await importOriginal<typeof LoggingClient>()),
  logToAxiom: mockLogToAxiom,
}));
vi.mock('~/server/services/image.service', () => ({ createImage: mockCreateImage }));
vi.mock('~/server/utils/app-block-ids', () => ({
  newAppListingId: () => 'apl_test_1',
  newAppListingPublishRequestId: () => 'alpr_test_1',
  newAppListingModerationEventId: () => 'alme_test_1',
  newAppListingScreenshotId: () => 'apls_test_1',
}));
// Only the backend ACCESSOR is replaced. The probe, the `sharp` decode inside it,
// the head re-read and the comparison all run for real against real bytes.
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getImageUploadBackend: async () => ({
    s3: { send: mockS3Send },
    bucket: 'test-image-bucket',
    backend: 'backblaze' as const,
  }),
}));

// Imported here rather than from inside the helpers below. Reached from a test BODY, this graph is
// billed to that one test's `duration` instead of to `collect` — it put 6664ms of this file's
// 6992ms on the first test to run. The mocks above still apply: vi.mock is hoisted above imports.
import {
  addListingScreenshot,
  setListingCover,
  setListingIcon,
} from '../app-listing-assets.service';
import { persistBlockUploadImage } from '../block-image-upload.service';
import { persistListingAssetImage } from '../offsite-listing.service';
import { ANIMATED, STILLS } from './animated-image.fixtures';
import { MiB, mp4Head, videoOfSize, webmHead } from './cover-video.fixtures';
import {
  readRecordedEtag,
  withStoredObjectReading,
  type StoredObjectReading,
} from '../stored-object-integrity';

// ---------------------------------------------------------------------------
// A minimal object store the real probe + the real head both talk to.
// ---------------------------------------------------------------------------

type StoredObject = { bytes: Buffer; etag: string | null };
const store = new Map<string, StoredObject>();
/** Set when a request should fail as infrastructure rather than as a miss. */
let storeOutage: Error | null = null;

/**
 * Entity tags are derived from the bytes, exactly as a real store derives them —
 * so two different fixtures cannot accidentally share one, and an "unchanged"
 * case cannot pass because both sides were handed the same literal.
 */
function etagOf(bytes: Buffer) {
  return `"${createHash('md5').update(bytes).digest('hex')}"`;
}

function putObject(key: string, bytes: Buffer, opts: { etag?: string | null } = {}) {
  store.set(key, { bytes, etag: opts.etag === undefined ? etagOf(bytes) : opts.etag });
}

function notFound() {
  return Object.assign(new Error('NoSuchKey'), {
    name: 'NoSuchKey',
    $metadata: { httpStatusCode: 404 },
  });
}

mockS3Send.mockImplementation(async (command: unknown) => {
  if (storeOutage) throw storeOutage;
  const key = (command as { input: { Key: string } }).input.Key;
  const object = store.get(key);
  if (!object) throw notFound();
  if (command instanceof HeadObjectCommand) {
    return { ETag: object.etag, ContentLength: object.bytes.byteLength };
  }
  if (command instanceof GetObjectCommand) {
    return {
      Body: { transformToByteArray: async () => new Uint8Array(object.bytes) },
      ContentRange: `bytes 0-${object.bytes.byteLength - 1}/${object.bytes.byteLength}`,
      ETag: object.etag,
    };
  }
  throw new Error(`unexpected S3 command: ${(command as object)?.constructor?.name}`);
});

const fixtureCache = new Map<string, Buffer>();
/** Real, decodable bytes — nothing about these images is declared. */
async function flatPng(width: number, height: number, shade: number) {
  const cacheKey = `${width}x${height}:${shade}`;
  const hit = fixtureCache.get(cacheKey);
  if (hit) return hit;
  const made = await sharp({
    create: { width, height, channels: 3, background: { r: shade, g: shade, b: shade } },
  })
    .png()
    .toBuffer();
  fixtureCache.set(cacheKey, made);
  return made;
}

const OWNER = 42;
const KEY = '44444444-4444-4444-8444-444444444444';
const LISTING = {
  id: 'apl_1',
  kind: 'onsite',
  slug: 's',
  name: 'n',
  category: null,
  contentRating: null,
  userId: OWNER,
  iconId: null,
  coverId: null,
};
const owner = { id: OWNER, isModerator: false } as never;

/**
 * Run the REAL persist proc over the object currently at `KEY` and return the
 * `Image.metadata` blob it produced — the seam's write side, unedited.
 */
async function persistAndCaptureMetadata() {
  mockCreateImage.mockClear();
  await persistListingAssetImage({
    input: { url: KEY, name: 'icon.png', width: 1, height: 1, mimeType: 'image/png' },
    userId: OWNER,
  } as never);
  expect(mockCreateImage).toHaveBeenCalledTimes(1);
  // What createImage writes: its metadata plus the server-owned reading.
  const arg = mockCreateImage.mock.calls[0][0] as {
    metadata: Record<string, unknown>;
    storedObjectReading?: StoredObjectReading | null;
  };
  return withStoredObjectReading(arg.metadata, arg.storedObjectReading) as Record<string, unknown>;
}

/** The row the attach gate loads, carrying persist's own metadata verbatim. */
function rowWith(metadata: unknown, measured: { width: number; height: number }) {
  return {
    id: 500,
    userId: OWNER,
    url: KEY,
    type: 'image',
    width: measured.width,
    height: measured.height,
    mimeType: 'image/png',
    metadata,
    ingestion: 'Scanned',
    nsfwLevel: 1,
  };
}

async function attachAsIcon() {
  return setListingIcon({ listingId: 'apl_1', imageId: 500 }, owner);
}

/**
 * One entry per asset kind, so the accept/refuse pair below runs through the REAL
 * proc a client would call rather than through `loadValidatedImage` directly.
 *
 * `measured` is a geometry that satisfies THAT kind's own bounds (icon square,
 * cover landscape ≥640px wide, screenshot ≥320px on its short side), so a case that
 * fails does so for the integrity reason and not because the fixture tripped an
 * unrelated rule. `assertNoWrite` names the write each proc would have made, so
 * "refused" means nothing landed rather than just "it threw".
 */
const KIND_FIXTURES = [
  {
    kind: 'icon' as const,
    measured: { width: 512, height: 512 },
    sameShape: { width: 512, height: 512, shade: 200 },
    attach: attachAsIcon,
    attached: { status: 'attached', iconId: 500 },
    assertNoWrite: () => expect(mockWrite.appListing.update).not.toHaveBeenCalled(),
  },
  {
    kind: 'cover' as const,
    measured: { width: 1280, height: 720 },
    sameShape: { width: 1280, height: 720, shade: 200 },
    attach: async () => {
      return setListingCover({ listingId: 'apl_1', imageId: 500 }, owner);
    },
    attached: { status: 'attached', coverId: 500 },
    assertNoWrite: () => expect(mockWrite.appListing.update).not.toHaveBeenCalled(),
  },
  {
    kind: 'screenshot' as const,
    measured: { width: 1280, height: 720 },
    sameShape: { width: 1280, height: 720, shade: 200 },
    attach: async () => {
      return addListingScreenshot({ listingId: 'apl_1', imageId: 500 }, owner);
    },
    attached: { status: 'attached', id: 'apls_test_1', order: 0 },
    assertNoWrite: () => expect(mockWrite.appListingScreenshot.create).not.toHaveBeenCalled(),
  },
];

beforeEach(() => {
  store.clear();
  fixtureCache.clear();
  storeOutage = null;
  mockRead.appListing.findUnique.mockReset().mockResolvedValue(LISTING);
  mockRead.appListing.findFirst.mockReset().mockResolvedValue(null);
  mockRead.appListing.update.mockReset().mockResolvedValue({});
  mockRead.image.findUnique.mockReset().mockResolvedValue(null);
  mockRead.image.findMany.mockReset().mockResolvedValue([]);
  mockWrite.appListingScreenshot.findMany.mockReset().mockResolvedValue([]);
  mockWrite.appListingScreenshot.count.mockReset().mockResolvedValue(0);
  mockWrite.appListingScreenshot.create.mockReset().mockResolvedValue({});
  mockCreateImage.mockReset().mockResolvedValue({ id: 777 });
  mockLogToAxiom.mockReset().mockResolvedValue(undefined);
});

describe('listing media — the persisted measurement is re-verified at attach', () => {
  it('records an integrity token derived from the bytes it measured', async () => {
    const original = await flatPng(512, 512, 8);
    putObject(KEY, original);

    const metadata = await persistAndCaptureMetadata();

    // Recorded, and recorded as the store's own token for THESE bytes — not some
    // value the caller supplied and not a constant.
    expect(metadata).toMatchObject({ size: original.byteLength });
    expect(readRecordedEtag(metadata)).toBe(etagOf(original).replaceAll('"', ''));
  });

  /**
   * 🔴 RUN PER KIND, NOT ONCE. The guard lives in the shared loader, so narrowing
   * it to one kind (`if (kind === 'icon') …`) leaves the other two attach procs
   * silently unguarded while every icon case still passes. These three cases are
   * what makes that edit visible: each drives the REAL proc for its own kind.
   */
  describe.each(KIND_FIXTURES)(
    '$kind',
    ({ measured, sameShape, attach, attached, assertNoWrite }) => {
      it('attaches normally while the stored object is still the measured one', async () => {
        const original = await flatPng(measured.width, measured.height, 8);
        putObject(KEY, original);
        const metadata = await persistAndCaptureMetadata();
        mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, measured));
        mockS3Send.mockClear();

        await expect(attach()).resolves.toMatchObject(attached);

        // 🔴 POSITIVE CONTROL for REACHABILITY. The accept above must be the guard
        // running and agreeing, not the guard being skipped — those are the same
        // observable from the outside. So assert the head request was actually
        // issued against this key: with the check short-circuited for this kind,
        // this count is 0.
        const heads = mockS3Send.mock.calls.filter(
          ([cmd]) =>
            cmd instanceof HeadObjectCommand && (cmd as HeadObjectCommand).input.Key === KEY
        );
        expect(heads).toHaveLength(1);
      });

      /**
       * 🔴 THE REGRESSION. Same row, same columns, same caller — only the bytes
       * behind the key differ from the ones those columns were measured from.
       * Before this guard the attach succeeded and the listing was validated
       * against geometry that was no longer in the store.
       */
      it('REFUSES the attach once the stored object is no longer the measured one', async () => {
        const original = await flatPng(measured.width, measured.height, 8);
        putObject(KEY, original);
        const metadata = await persistAndCaptureMetadata();
        mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, measured));

        // The object is replaced; the row is NOT touched, so it still advertises
        // the original geometry and would satisfy every column rule unchanged.
        const replacement = await flatPng(160, 120, 200);
        putObject(KEY, replacement);
        expect(etagOf(replacement)).not.toBe(etagOf(original));

        await expect(attach()).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'that image has changed since it was uploaded — upload it again',
        });
        // Nothing was written — the listing never references the swapped object.
        assertNoWrite();
      });

      it('refuses even when the replacement decodes to the SAME geometry', async () => {
        const original = await flatPng(measured.width, measured.height, 8);
        putObject(KEY, original);
        const metadata = await persistAndCaptureMetadata();
        mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, measured));

        // Identical dimensions, different content. A geometry re-probe would say
        // this is fine; the question the gate asks is "are these the same bytes",
        // not "do they still measure the same".
        putObject(KEY, await flatPng(sameShape.width, sameShape.height, sameShape.shade));

        await expect(attach()).rejects.toMatchObject({
          message: 'that image has changed since it was uploaded — upload it again',
        });
        assertNoWrite();
      });
    }
  );
});

describe('listing media — the re-check fails CLOSED only on disagreement', () => {
  it('allows a row that carries no recorded token (written before this existed)', async () => {
    const original = await flatPng(512, 512, 8);
    putObject(KEY, original);
    // A legacy row: measured columns, but only the byte size in metadata.
    mockRead.image.findUnique.mockResolvedValue(
      rowWith({ size: original.byteLength }, { width: 512, height: 512 })
    );
    // …and the object behind it has since been replaced. With nothing recorded
    // there is no evidence of that, and an absence must not become a rejection.
    putObject(KEY, await flatPng(160, 120, 200));

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
  });

  it('allows the attach when the store cannot be consulted at all', async () => {
    putObject(KEY, await flatPng(512, 512, 8));
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, { width: 512, height: 512 }));

    storeOutage = Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 503 } });

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
  });

  it('allows the attach when the store reports the object missing', async () => {
    putObject(KEY, await flatPng(512, 512, 8));
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, { width: 512, height: 512 }));

    store.delete(KEY);

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
  });

  it('allows the attach when the store returns no token for the object', async () => {
    putObject(KEY, await flatPng(512, 512, 8));
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, { width: 512, height: 512 }));

    // Present, but the backend answered without one — nothing to compare.
    putObject(KEY, await flatPng(160, 120, 200), { etag: null });

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
  });

  it('does NOT spend a head request on a row that carries no token', async () => {
    putObject(KEY, await flatPng(512, 512, 8));
    mockRead.image.findUnique.mockResolvedValue(rowWith({ size: 1 }, { width: 512, height: 512 }));
    mockS3Send.mockClear();

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
    // No HEAD: there is no tag to compare. (The row records no animation reading either,
    // so the attach gate does READ its bytes once to measure them — a different request,
    // pinned in listing-asset-animated-refusal.test.ts.)
    expect(
      mockS3Send.mock.calls.filter(([command]) => command instanceof HeadObjectCommand)
    ).toHaveLength(0);
  });
});

/**
 * 🔴 A GUARD THAT ONLY EVER FAILS OPEN IS INDISTINGUISHABLE FROM A GUARD THAT IS
 * NOT THERE — from the outside both simply attach. The four `unverifiable` reasons
 * are kept apart by the classifier precisely because they are different operational
 * signals, so the consumer has to actually emit which one it hit; otherwise the
 * distinction exists only in a type.
 */
describe('listing media — every non-match verdict is reported with its reason', () => {
  /** The events this guard emitted, in order. */
  function integrityEvents() {
    return mockLogToAxiom.mock.calls
      .map(([event]) => event as Record<string, unknown>)
      .filter((e) => e?.name === 'listing-asset-integrity');
  }

  async function attachWithMetadata() {
    putObject(KEY, await flatPng(512, 512, 8));
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, { width: 512, height: 512 }));
    mockLogToAxiom.mockClear();
  }

  it('reports MISMATCH — the verdict the guard exists for', async () => {
    await attachWithMetadata();
    putObject(KEY, await flatPng(160, 120, 200));

    await expect(attachAsIcon()).rejects.toThrow();
    expect(integrityEvents()).toEqual([
      expect.objectContaining({ status: 'mismatch', reason: null, kind: 'icon', imageId: 500 }),
    ]);
  });

  it('reports store-unreachable rather than swallowing an infrastructure event', async () => {
    await attachWithMetadata();
    storeOutage = Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 503 } });

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
    expect(integrityEvents()).toEqual([
      expect.objectContaining({ status: 'unverifiable', reason: 'store-unreachable' }),
    ]);
  });

  it('reports object-absent separately from store-unreachable', async () => {
    await attachWithMetadata();
    store.delete(KEY);

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
    expect(integrityEvents()).toEqual([
      expect.objectContaining({ status: 'unverifiable', reason: 'object-absent' }),
    ]);
  });

  /**
   * The quietest failure of the lot: a backend that stops returning tags disarms
   * this check for EVERY row while nothing rejects and nothing errors.
   */
  it('reports no-current-etag — the shape that silently disarms the check', async () => {
    await attachWithMetadata();
    putObject(KEY, await flatPng(160, 120, 200), { etag: null });

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
    expect(integrityEvents()).toEqual([
      expect.objectContaining({ status: 'unverifiable', reason: 'no-current-etag' }),
    ]);
  });

  /**
   * 🔴 SEVERITY, and it is not cosmetic. `type` is the field the Alloy→Loki pipeline
   * reads as the log LEVEL (see the SEVERITY FIELD note in `~/server/logging/client`),
   * and that same module states the rule: a BAD_REQUEST-class fault is normal user
   * feedback and must never land at error severity or it drowns out the real
   * server-side failures. A `mismatch` ends in exactly such a rejection AND any
   * author can produce one at will, so at `error` this event is an author-controlled
   * tap on the error board.
   *
   * The distinction operators need is carried by `status` / `reason`, which are
   * asserted above — a query on `status="mismatch"` is narrower than one on a level
   * shared with every other error in the app, so nothing is lost here except the
   * flooding.
   */
  it('emits below error severity — mismatch included, since a user can trigger it', async () => {
    await attachWithMetadata();
    putObject(KEY, await flatPng(160, 120, 200));
    await expect(attachAsIcon()).rejects.toThrow();
    const [mismatch] = integrityEvents();

    await attachWithMetadata();
    storeOutage = Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 503 } });
    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
    const [unverifiable] = integrityEvents();

    // Named explicitly rather than `not.toBe('error')`: "some other level" would
    // satisfy a negative assertion, including a level the pipeline does not know.
    expect(mismatch).toMatchObject({ status: 'mismatch', type: 'warning' });
    expect(unverifiable).toMatchObject({ status: 'unverifiable', type: 'warning' });
  });

  it('carries the asset KIND, so the three procs are separable in the data', async () => {
    putObject(KEY, await flatPng(1280, 720, 8));
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, { width: 1280, height: 720 }));
    mockLogToAxiom.mockClear();
    putObject(KEY, await flatPng(160, 120, 200));

    await expect(setListingCover({ listingId: 'apl_1', imageId: 500 }, owner)).rejects.toThrow();
    expect(integrityEvents()).toEqual([expect.objectContaining({ kind: 'cover' })]);
  });

  it('says NOTHING on a match — the healthy path is not an event stream', async () => {
    await attachWithMetadata();

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });
    expect(integrityEvents()).toEqual([]);
  });

  /**
   * 🔴 The event is an OPERATIONAL signal, not an audit trail of what was uploaded
   * where. A storage key in a log is an upload location in a log, and the reason +
   * kind + row id are already enough to tell these classes apart.
   */
  it('never carries the storage key, the bucket, or the caller', async () => {
    await attachWithMetadata();
    putObject(KEY, await flatPng(160, 120, 200));

    await expect(attachAsIcon()).rejects.toThrow();
    const [event] = integrityEvents();
    expect(event).toBeDefined();
    const serialized = JSON.stringify(event);
    for (const secret of [KEY, 'test-image-bucket', String(OWNER)]) {
      expect(serialized).not.toContain(secret);
    }
    expect(Object.keys(event).sort()).toEqual(
      ['imageId', 'kind', 'name', 'reason', 'status', 'type'].sort()
    );
  });
});

describe('listing media — the re-read is BOUNDED, and a timeout fails open', () => {
  /**
   * The fail-open argument covers a store that ERRORS. It does not cover a store
   * that never answers: an unbounded head would hold the attach mutation open for
   * as long as the backend feels like, which is a worse outcome than the tampering
   * this check catches. So the wiring itself is asserted — a removed `abortSignal`
   * is otherwise invisible, because a healthy store answers either way.
   */
  it('hands the head request an abort signal that has not already fired', async () => {
    putObject(KEY, await flatPng(512, 512, 8));
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, { width: 512, height: 512 }));
    mockS3Send.mockClear();

    await expect(attachAsIcon()).resolves.toMatchObject({ status: 'attached' });

    const head = mockS3Send.mock.calls.find(([cmd]) => cmd instanceof HeadObjectCommand);
    expect(head).toBeDefined();
    const signal = (head?.[1] as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    // A zero/expired budget would abort every head before it is sent, turning the
    // guard permanently unverifiable — the failure a bare "a signal was passed"
    // assertion would wave through.
    expect(signal?.aborted).toBe(false);
  });
});

describe('listing media — the pre-existing attach rules are unchanged', () => {
  /**
   * NEGATIVE CONTROL for the guard's placement. It runs before the column
   * validation, so a bad-geometry image must still be rejected for ITS OWN reason
   * — not silently swallowed by, or shadowed into, the integrity message.
   */
  it('still rejects a non-square icon, with the geometry message', async () => {
    const original = await flatPng(512, 200, 8);
    putObject(KEY, original);
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, { width: 512, height: 200 }));

    const err = await attachAsIcon().catch((e: { message: string }) => e);
    expect((err as { message: string }).message).not.toContain('changed since it was uploaded');
    expect(mockRead.appListing.update).not.toHaveBeenCalled();
  });

  /**
   * The ORDER is a documented claim, not an accident: the column rules are
   * expressed over the persisted measurements, so "are these still the bytes those
   * measurements describe" is a precondition for the bounds meaning anything. With
   * the check moved after the validation, a swapped object whose row also happens
   * to be out of bounds is reported as a geometry problem — advice to re-crop an
   * image that is not the one in the store.
   */
  it('reports the INTEGRITY failure first when the row is ALSO out of bounds', async () => {
    const original = await flatPng(512, 200, 8);
    putObject(KEY, original);
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue(rowWith(metadata, { width: 512, height: 200 }));
    putObject(KEY, await flatPng(160, 120, 200));

    await expect(attachAsIcon()).rejects.toMatchObject({
      message: 'that image has changed since it was uploaded — upload it again',
    });
  });

  it('still rejects an image the caller does not own, before any store call', async () => {
    putObject(KEY, await flatPng(512, 512, 8));
    const metadata = await persistAndCaptureMetadata();
    mockRead.image.findUnique.mockResolvedValue({
      ...rowWith(metadata, { width: 512, height: 512 }),
      userId: 99,
    });
    mockS3Send.mockClear();

    await expect(attachAsIcon()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Animated listing images (the persist's ACCEPTED rows, and the block-upload seam). The
// refusals, the OG import and the attach gate's own measurement are pinned in
// listing-asset-animated-refusal.test.ts, which needs no createImage.
// ---------------------------------------------------------------------------

/** Pinned literally, not imported: the wording is the contract under test. */
const ANIMATED_REFUSAL =
  "animated images can't be used as listing media — upload a still PNG, JPEG or WebP, or an MP4 or WebM video for an animated cover";

/** The `Image.metadata` createImage would write for its last call: metadata + the server-owned reading. */
function writtenMetadata() {
  const arg = mockCreateImage.mock.calls[0][0] as {
    metadata: Record<string, unknown>;
    storedObjectReading?: StoredObjectReading | null;
  };
  return withStoredObjectReading(arg.metadata, arg.storedObjectReading) as Record<string, unknown>;
}

describe('persistListingAssetImage accepts a still and records the reading', () => {
  for (const [name, make] of Object.entries(STILLS)) {
    it(`accepts a still ${name}, recording storedAnimated: false`, async () => {
      putObject(KEY, await make());
      mockCreateImage.mockClear();
      await expect(
        persistListingAssetImage({
          input: { url: KEY, name: 'cover.png', width: 1, height: 1, mimeType: 'image/png' },
          userId: OWNER,
        } as never)
      ).resolves.toEqual({ imageId: 777 });
      expect(mockCreateImage).toHaveBeenCalledTimes(1);
      expect(writtenMetadata().storedAnimated).toBe(false);
    });
  }
});

/**
 * SEAM: a block upload keeps animated bytes (a block may show motion), and a row from
 * there is attachable as listing media. The block persist RECORDS the reading, the
 * listing attach READS it — so the pair is run end to end: the real block persist
 * writes the metadata, that exact blob goes on the row the real `setListingCover` loads.
 */
describe('a block-uploaded animated image cannot be attached as a listing cover', () => {
  const LISTING = {
    id: 'apl_1',
    kind: 'onsite',
    slug: 's',
    name: 'n',
    category: null,
    contentRating: null,
    userId: OWNER,
    iconId: null,
    coverId: null,
  };

  async function blockPersistThenAttachAsCover(bytes: Buffer) {
    mockCreateImage.mockClear();
    putObject(KEY, bytes);
    await persistBlockUploadImage({ input: { url: KEY } as never, userId: OWNER });
    const metadata = writtenMetadata();
    mockRead.appListing.findUnique.mockResolvedValue(LISTING);
    mockRead.image.findUnique.mockResolvedValue({
      id: 500,
      userId: OWNER,
      url: KEY,
      type: 'image',
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      metadata,
      ingestion: 'Scanned',
      nsfwLevel: 1,
    });
    return {
      metadata,
      attach: () =>
        setListingCover({ listingId: 'apl_1', imageId: 500 }, {
          id: OWNER,
          isModerator: false,
        } as never),
    };
  }

  for (const [name, make] of Object.entries(ANIMATED)) {
    it(`${name}: the block upload is kept, the cover attach is refused`, async () => {
      const { metadata, attach } = await blockPersistThenAttachAsCover(await make());
      expect(metadata.storedAnimated).toBe(true);
      await expect(attach()).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: ANIMATED_REFUSAL,
      });
      expect(mockWrite.appListing.update).not.toHaveBeenCalled();
    });
  }

  it('control: a still block upload attaches as the cover', async () => {
    const { metadata, attach } = await blockPersistThenAttachAsCover(await STILLS.webp());
    expect(metadata.storedAnimated).toBe(false);
    await expect(attach()).resolves.toMatchObject({ status: 'attached', coverId: 500 });
  });
});

// ---------------------------------------------------------------------------
// Cover VIDEOS: the accepted persists, and the persist→attach seam. The refusals are pinned in
// listing-cover-video.test.ts. The site's video probe is passed in.
// ---------------------------------------------------------------------------

describe('a declared cover video is stored as a VIDEO row, every value measured server-side', () => {
  const probeVideo = vi.fn();

  async function persistVideo(
    bytes: Buffer,
    dims: { width: number; height: number; duration?: number }
  ) {
    putObject(KEY, bytes);
    probeVideo.mockReset().mockResolvedValue(dims);
    mockCreateImage.mockClear();
    return persistListingAssetImage({
      input: { url: KEY, name: 'cover.mp4', mimeType: 'video/mp4', width: 1, height: 1 },
      userId: OWNER,
      probeVideo,
    } as never);
  }

  it('stores a short MP4 with its measured size, running time and reading', async () => {
    const bytes = videoOfSize(mp4Head(), Math.round(3.5 * MiB));
    await expect(
      persistVideo(bytes, { width: 1280, height: 720, duration: 6.25 })
    ).resolves.toEqual({
      imageId: 777,
    });
    expect(probeVideo).toHaveBeenCalledWith(KEY);
    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    expect(arg).toMatchObject({
      url: KEY,
      type: 'video',
      width: 1280,
      height: 720,
      mimeType: 'video/mp4',
      userId: OWNER,
    });
    expect(arg.metadata).toEqual({ size: 3670016, duration: 6.25 });
    // Server-owned, through createImage's own argument: never `metadata`.
    expect(arg.storedObjectReading).toEqual({ etag: etagOf(bytes), animated: true });
  });

  it('identifies a WebM from its bytes even when the client called it an MP4', async () => {
    await persistVideo(videoOfSize(webmHead(), 2 * MiB), { width: 1600, height: 900, duration: 4 });
    expect(mockCreateImage.mock.calls[0][0]).toMatchObject({
      type: 'video',
      mimeType: 'video/webm',
    });
  });

  it('accepts one of exactly 8 MiB (the cap is not off by a unit)', async () => {
    await expect(
      persistVideo(videoOfSize(mp4Head(), 8 * MiB), { width: 1280, height: 720, duration: 3 })
    ).resolves.toEqual({ imageId: 777 });
  });

  /**
   * SEAM: the row the persist writes is the row the attach gate loads. The recorded reading
   * (`storedAnimated: true`) is what keeps attach from measuring these bytes as an IMAGE — without
   * it the attach-time probe would decode the MP4 with sharp, fail, and refuse the cover.
   */
  it('the persisted row attaches as the cover, without its bytes being decoded as an image', async () => {
    await persistVideo(videoOfSize(mp4Head(), 3 * MiB), { width: 1280, height: 720, duration: 5 });
    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    mockRead.appListing.findUnique.mockResolvedValue(LISTING);
    mockRead.image.findUnique.mockResolvedValue({
      id: 600,
      userId: OWNER,
      url: KEY,
      type: arg.type,
      width: arg.width,
      height: arg.height,
      mimeType: arg.mimeType,
      metadata: writtenMetadata(),
      ingestion: 'Scanned',
      nsfwLevel: 1,
    });
    mockS3Send.mockClear();
    await expect(
      setListingCover({ listingId: 'apl_1', imageId: 600 }, owner)
    ).resolves.toMatchObject({
      status: 'attached',
      coverId: 600,
    });
    // Only the entity-tag HEAD: no ranged GET, i.e. no attach-time decode of the video.
    expect(
      mockS3Send.mock.calls.filter(([command]) => command instanceof GetObjectCommand)
    ).toHaveLength(0);
  });
});
