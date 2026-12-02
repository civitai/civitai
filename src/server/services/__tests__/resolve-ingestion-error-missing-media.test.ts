import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MISSING_MEDIA_PUBLISH_MESSAGE } from '@civitai/shared';
import type * as S3Utils from '~/utils/s3-utils';
import type * as Shared from '@civitai/shared';

/**
 * The main-app half of the missing-media publish guard.
 *
 * `resolveIngestionError` here is the copy the article-image-scan flow reuses, and it published an
 * image — `ingestion = 'Scanned'` plus a locked nsfwLevel — without ever asking whether the media
 * exists. The spoke's copy is guarded in its own suite; this one proves the same rule runs in this
 * runtime, and that it runs THROUGH the shared module rather than a second local copy of it.
 */

const { headObject, getB2ImageS3Client, getImageUploadBackend, assertSpy } = vi.hoisted(() => ({
  headObject: vi.fn(),
  getB2ImageS3Client: vi.fn(() => ({} as never)),
  getImageUploadBackend: vi.fn(),
  assertSpy: vi.fn(),
}));

// Narrow overrides on a spread of the real module — s3-utils exports a great many things this
// service uses, and a one-key factory would take the whole file out at collection.
// The resolving UPDATE runs on PGlite.
const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  headObject,
  getB2ImageS3Client,
  getImageUploadBackend,
}));

/**
 * The wiring probe. `assertMediaPresentForPublish` still runs for real — this only records that the
 * service reached the SHARED implementation. A shared function nobody calls is worse than none, and
 * a local re-implementation would pass every behavioural case below while silently drifting.
 */
vi.mock('@civitai/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof Shared>();
  return {
    ...actual,
    assertMediaPresentForPublish: (
      ...args: Parameters<typeof actual.assertMediaPresentForPublish>
    ) => {
      assertSpy(...args);
      return actual.assertMediaPresentForPublish(...args);
    },
  };
});

import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { IMAGE_WRITE_TABLES_SQL } from '~/__tests__/pglite-image-writes';
// The CANONICAL logging mock, registered globally in setup.ts. A local `vi.mock` of that module
// would shadow it — and is flagged by the `no-direct-shared-module-mock` lint rule for a reason:
// under `isolate: false` a per-file spy accumulates calls across every file sharing the worker.
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { resolveIngestionError } from '~/server/services/image.service';

const IMAGE_KEY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/**
 * 🔴 The upload backend the probe MUST resolve through, and both values are deliberately chosen so
 * that no inline fallback can equal them.
 *
 * The bucket is NOT `'civitai-media-uploads'` — the literal an open-coded
 * `env.S3_IMAGE_B2_BUCKET ?? 'civitai-media-uploads'` would produce in a test env with no
 * `S3_IMAGE_B2_BUCKET` set — and the client is an identity-comparable sentinel, not the `{}` the
 * `getB2ImageS3Client` mock returns. A mutant that reverts the probe to the open-coded pair
 * therefore FAILS on the assertion rather than passing by coincidence.
 */
const PROBE_BUCKET = 'resolved-upload-backend-bucket';
const PROBE_S3_CLIENT = { __sentinel: 'resolved-upload-backend-client' } as never;

const resolve = () =>
  resolveIngestionError({ csamReview: true, id: 4242, nsfwLevel: 1, userId: 7 });

/** The image's ingestion after the case: `Scanned` once the resolve published it. */
const ingestion = async () =>
  (await holder.db.query<{ ingestion: string }>(`SELECT ingestion FROM "Image" WHERE id = 4242`))
    .rows[0]?.ingestion;

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(IMAGE_WRITE_TABLES_SQL);
  await holder.db.exec(`INSERT INTO "User" (id) VALUES (99)`);
}, 60_000);

/**
 * Every mock this FILE owns. Reset as a set rather than one at a time, so adding a collaborator
 * cannot silently opt it out of the reset — which is the shape of the defect below.
 */
const ownMocks = [headObject, getB2ImageS3Client, getImageUploadBackend, assertSpy];

beforeEach(async () => {
  await holder.db.exec(`DELETE FROM "Image";
    INSERT INTO "Image" (id, url, ingestion, "userId") VALUES (4242, 'img', 'Error', 99);`);
  /**
   * 🔴 `clearAllMocks` clears CALLS, not IMPLEMENTATIONS — so a `mockResolvedValue` from an earlier
   * case leaks into every later one, and a case that forgets to arm the store then passes for the
   * wrong reason.
   *
   * 🔴 But `resetAllMocks` is WRONG here, though it is right in the spoke's copy of this suite where
   * every mock in the file is the file's own. This suite runs under the global `setup.ts`, which
   * registers canonical hybrid mocks (`dbMock`, `loggingMock`) whose DEFAULT implementations are
   * installed once per file. `resetAllMocks` strips those too, so `logToAxiom(...)` returns
   * `undefined` and the production `.catch(() => undefined)` on it throws `Cannot read properties
   * of undefined`. So: clear globally (call history, which is what the assertions read), and RESET
   * this file's own mocks.
   */
  vi.clearAllMocks();
  for (const mock of ownMocks) mock.mockReset();
  getB2ImageS3Client.mockImplementation(() => ({} as never));
  getImageUploadBackend.mockResolvedValue({
    s3: PROBE_S3_CLIENT,
    bucket: PROBE_BUCKET,
    backend: 'backblaze',
  } as never);
  // postId null keeps the post-level recompute out of the way; it is not what these cases pin.
  dbMock.dbRead.image.findUnique.mockResolvedValue({
    ingestion: 'Error',
    postId: null,
    userId: 99,
    metadata: {},
    url: IMAGE_KEY,
    user: { bannedAt: null, deletedAt: null },
  } as never);
});

describe('main-app resolveIngestionError — missing-media guard', () => {
  it('REFUSES to publish when the bucket answered that the object is absent', async () => {
    headObject.mockResolvedValue({ status: 'absent' });

    await expect(resolve()).rejects.toThrow(MISSING_MEDIA_PUBLISH_MESSAGE);

    // The write is the harm. Before this guard it ran unconditionally.
    expect(await ingestion()).toBe('Error');
  });

  it('surfaces the refusal as a BAD_REQUEST, so a moderator sees the message not a 500', async () => {
    headObject.mockResolvedValue({ status: 'absent' });
    await expect(resolve()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('probes the image row url in the uploads bucket, under a bounded signal', async () => {
    headObject.mockResolvedValue({ status: 'present', size: 12345 });

    await resolve();

    expect(headObject).toHaveBeenCalledTimes(1);
    const [bucket, key, , options] = headObject.mock.calls[0];
    expect(bucket).toBe(PROBE_BUCKET);
    expect(key).toBe(IMAGE_KEY);
    // An unbounded probe against a degraded backend turns a moderator's click into a hung request.
    expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('asks the SAME backend resolver the upload path used to mint the key', async () => {
    /**
     * 🔴 A SEAM, not a component. `Image.url` is the key `getImageUploadBackend()` handed the
     * uploader, so that resolver is the only thing that knows which store can answer about it. An
     * open-coded `getB2ImageS3Client()` + `env.S3_IMAGE_B2_BUCKET ?? 'civitai-media-uploads'` pair
     * agrees with it only by coincidence — and the day it stops agreeing, every probe 404s, which
     * this module reads as `absent`, which is a PERMANENT refusal. Fail-closed across the whole
     * queue, indistinguishable from a real run of misses.
     *
     * Asserted on BOTH halves and against values the open-coded pair cannot produce (see
     * `PROBE_BUCKET` / `PROBE_S3_CLIENT`), so reverting either half fails here.
     */
    headObject.mockResolvedValue({ status: 'present', size: 1 });

    await resolve();

    expect(getImageUploadBackend).toHaveBeenCalledTimes(1);
    const [bucket, , client] = headObject.mock.calls[0];
    expect(bucket).toBe(PROBE_BUCKET);
    expect(client).toBe(PROBE_S3_CLIENT);
  });

  it('publishes exactly as before when the bucket confirms the object is present', async () => {
    headObject.mockResolvedValue({ status: 'present', size: 12345 });

    await resolve();

    // Literal expectations rather than a re-read of the implementation.
    const { rows } = await holder.db.query(
      `SELECT "nsfwLevel", "nsfwLevelLocked", ingestion FROM "Image" WHERE id = 4242`
    );
    expect(rows[0]).toEqual({ nsfwLevel: 1, nsfwLevelLocked: true, ingestion: 'Scanned' });
  });

  it('publishes when the bucket could not be consulted (probe returned unknown)', async () => {
    headObject.mockResolvedValue({ status: 'unknown' });

    await resolve();

    expect(await ingestion()).toBe('Scanned');
  });

  it('publishes when the storage CLIENT cannot even be built', async () => {
    // Resolving the backend builds the S3 client, which throws when credentials are absent. That
    // must land on "could not consult", not on a failed publish — a guard that can fail the path by
    // its own absence is worse than no guard. The backend is resolved inside the probe, which runs
    // inside `assertMediaPresentForPublish`'s own try, for exactly this reason.
    getImageUploadBackend.mockRejectedValue(
      new Error('B2 image upload credentials not configured')
    );

    await resolve();

    expect(headObject).not.toHaveBeenCalled();
    expect(await ingestion()).toBe('Scanned');
  });

  it('decides through the SHARED module, not a second local copy of the rule', async () => {
    headObject.mockResolvedValue({ status: 'present', size: 1 });
    await resolve();
    expect(assertSpy).toHaveBeenCalledTimes(1);
  });

  it('still refuses before the probe when there is no such image', async () => {
    // Reachability control: the not-found check runs FIRST, so a fixture without a row would test
    // that check instead of this guard.
    dbMock.dbRead.image.findUnique.mockResolvedValue(null as never);
    headObject.mockResolvedValue({ status: 'absent' });

    await expect(resolve()).rejects.toThrow('Image not found');
    expect(headObject).not.toHaveBeenCalled();
  });
});

describe('a non-key Image.url is never treated as a missing object', () => {
  /**
   * The regression an earlier revision of this guard shipped: it assumed every `Image.url` is a
   * bucket key. Profile pictures may hold a whitelisted external avatar CDN url verbatim, and that
   * row is created and ingested like any other, so it reaches the review queue with a current
   * timestamp. Handing it to the bucket as a Key 404s → `absent` → the moderator could never
   * publish an image that renders perfectly well, with no override.
   *
   * The bucket must not even be CONSULTED for these, which is what `headObject` not being called
   * pins — asserting only "it published" would still pass if the probe ran and got lucky.
   */
  it.each([
    ['an external avatar CDN url', 'https://cdn.discordapp.com/avatars/123/abc.png'],
    ['a bare filename the comics router can write', 'some-file.png'],
    ['a prefixed key shape no upload endpoint issues', 'foo/0f8fad5b-d9cb-469f-a165-70867728950e'],
    ['a legacy blob: handle, whose embedded uuid is not a key', 'blob:https://civitai.com/9f8e-12'],
  ])('publishes without probing the bucket for %s', async (_label, url) => {
    dbMock.dbRead.image.findUnique.mockResolvedValue({
      ingestion: 'Error',
      postId: null,
      userId: 99,
      metadata: {},
      url,
      user: { bannedAt: null, deletedAt: null },
    } as never);
    // Armed to answer `absent` — so if the probe DID run, the publish would be refused.
    headObject.mockResolvedValue({ status: 'absent' });

    await resolve();

    expect(headObject).not.toHaveBeenCalled();
    expect(await ingestion()).toBe('Scanned');
  });
});

describe('the guard reports what it did, in both directions', () => {
  /**
   * Both hooks survive a revert unless something asserts them. They are the only signal
   * distinguishing a healthy run from two silent failure modes that look identical to it:
   *   - fail-OPEN: credentials rotate, every probe is `unknown`, every publish is allowed;
   *   - fail-CLOSED: a wrong bucket name 404s for every key, every publish is refused.
   */
  const eventsNamed = (name: string) =>
    loggingMock.logToAxiom.mock.calls.filter(
      (c: unknown[]) => (c[0] as { name?: string } | undefined)?.name === name
    );

  it('logs a refusal when the bucket answered absent, naming WHICH refusal', async () => {
    headObject.mockResolvedValue({ status: 'absent' });

    await expect(resolve()).rejects.toThrow();

    const events = eventsNamed('resolveIngestionError:media-absent-refused');
    expect(events).toHaveLength(1);
    // `presence` is carried rather than implied, so the line stays legible if a second refusing
    // verdict is ever added — a fail-CLOSED bucket misconfiguration can only ever produce `absent`.
    expect(events[0][0]).toMatchObject({ type: 'warning', imageId: 4242, presence: 'absent' });
  });

  it('logs an inconclusive probe with the reason the store could not answer', async () => {
    // 🔴 `headObject` RESOLVES `{ status: 'unknown' }` rather than throwing, so without a reason
    // this line is byte-identical to the one a client that cannot be BUILT produces — and the
    // `error` field is empty in both. That is the indistinguishability the log exists to remove.
    headObject.mockResolvedValue({ status: 'unknown' });

    await resolve();

    const events = eventsNamed('resolveIngestionError:media-probe-unknown');
    expect(events).toHaveLength(1);
    expect(events[0][0]).toMatchObject({ reason: 'store-inconclusive', error: '' });
  });

  it('distinguishes a probe that THREW from a store that declined to answer', async () => {
    getImageUploadBackend.mockRejectedValue(
      new Error('B2 image upload credentials not configured')
    );

    await resolve();

    const events = eventsNamed('resolveIngestionError:media-probe-unknown');
    expect(events).toHaveLength(1);
    expect(events[0][0]).toMatchObject({
      reason: 'probe-threw',
      error: 'B2 image upload credentials not configured',
    });
  });

  it('bounds the probe error it logs, so a remote response body cannot flood the pipeline', async () => {
    getImageUploadBackend.mockRejectedValue(
      new Error(`storage request failed (503) ${'x'.repeat(10_000)}`)
    );

    await resolve();

    const payload = eventsNamed('resolveIngestionError:media-probe-unknown')[0][0] as {
      error: string;
    };
    expect(payload.error.length).toBeLessThan(300);
    expect(payload.error.endsWith('…[truncated]')).toBe(true);
  });

  it('COUNTS the short-circuit at this call site, rather than passing silently', async () => {
    /**
     * 🔴 The shared module declares `onSkipped` and its own docstring says "silent fail-open is how
     * a guard lies for months, so the caller is expected to log here".
     *
     * It matters most on THIS branch. `isProbeableMediaKey` is an acknowledged UNDER-approximation
     * (it matches only the bare-uuid shape our upload endpoints mint, while several write paths
     * accept a caller-supplied string), so it is KNOWN to decline real keys. Without this line, a
     * deployment in which it declines EVERY row emits nothing at all and is byte-identical to one
     * where the guard did its job.
     *
     * Pinned at the CALL SITE, not in the module: the module's own suite already covers the hook,
     * and the defect this prevents is coverage and use coming apart.
     */
    dbMock.dbRead.image.findUnique.mockResolvedValue({
      ingestion: 'Error',
      postId: null,
      userId: 99,
      metadata: {},
      url: 'https://cdn.discordapp.com/avatars/123/abc.png',
      user: { bannedAt: null, deletedAt: null },
    } as never);
    headObject.mockResolvedValue({ status: 'absent' });

    await resolve();

    const events = eventsNamed('resolveIngestionError:media-probe-skipped');
    expect(events).toHaveLength(1);
    expect(events[0][0]).toMatchObject({ type: 'warning', imageId: 4242 });
    // Its own event name, distinct from the two above. Folding it into `media-probe-unknown` is
    // exactly the indistinguishability the `not-applicable` verdict was introduced to remove.
    expect(eventsNamed('resolveIngestionError:media-probe-unknown')).toHaveLength(0);
  });

  it('does NOT count a probe that actually ran as a skip', async () => {
    // The discriminating half: an `onSkipped` wired to fire unconditionally would make the count
    // include every ordinary publish and answer nothing.
    headObject.mockResolvedValue({ status: 'present', size: 1 });
    await resolve();
    expect(headObject).toHaveBeenCalledTimes(1);
    expect(eventsNamed('resolveIngestionError:media-probe-skipped')).toHaveLength(0);
  });

  it('does NOT log an inconclusive probe for a url that was never a key', async () => {
    /**
     * 🔴 The finding this fixes. A not-a-key short-circuit that returned `unknown` would make every
     * profile-picture url in the queue emit the same "could not consult the bucket" warning as a
     * genuine store outage — with an identical empty `error`. The one number this channel exists to
     * produce could not then answer its own question.
     */
    dbMock.dbRead.image.findUnique.mockResolvedValue({
      ingestion: 'Error',
      postId: null,
      userId: 99,
      metadata: {},
      url: 'https://cdn.discordapp.com/avatars/123/abc.png',
      user: { bannedAt: null, deletedAt: null },
    } as never);
    headObject.mockResolvedValue({ status: 'absent' });

    await resolve();

    expect(await ingestion()).toBe('Scanned');
    expect(eventsNamed('resolveIngestionError:media-probe-unknown')).toHaveLength(0);
    expect(eventsNamed('resolveIngestionError:media-absent-refused')).toHaveLength(0);
  });

  it('logs neither when the media is present', async () => {
    headObject.mockResolvedValue({ status: 'present', size: 1 });

    await resolve();

    expect(eventsNamed('resolveIngestionError:media-absent-refused')).toHaveLength(0);
    expect(eventsNamed('resolveIngestionError:media-probe-unknown')).toHaveLength(0);
  });
});

describe('the harness itself', () => {
  /**
   * 🔴 This suite's per-case reset, pinned — because the defect it prevents is LATENT and therefore
   * has no behavioural test that could fail. `vi.clearAllMocks()` clears CALLS and leaves
   * IMPLEMENTATIONS installed, so `headObject`'s `mockResolvedValue` from an earlier case would
   * survive into every later one. Nothing here currently depends on that, which is exactly why it
   * needs a structural guard rather than a behavioural one: the first case that forgets to arm the
   * store would pass for the wrong reason, and pass silently.
   *
   * Reachable by construction: it is the LAST block in the file, so a dozen earlier cases have
   * armed `headObject` before it runs. Under `clearAllMocks` alone this reads back the leaked
   * implementation and fails; under the reset it reads `undefined`.
   */
  it('hands each case a storage probe with NO implementation left over from the last one', () => {
    expect(headObject.getMockImplementation()).toBeUndefined();
    // ...while the one thing `beforeEach` deliberately re-arms IS armed, so this is not passing by
    // the whole file's mocks having been torn down.
    expect(getB2ImageS3Client.getMockImplementation()).toBeTypeOf('function');
  });
});
