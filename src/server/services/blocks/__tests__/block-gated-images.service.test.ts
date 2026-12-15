import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as EdgeUrlModule from '~/client-utils/edge-url';

import { NsfwLevel } from '~/server/common/enums';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';

const queryRaw = dbMock.dbRead.$queryRaw;
// Deterministic edge-url so the assertion is stable and we never import the real
// CF util (which pulls env). The gated url embeds the raw key so we can assert it
// is ONLY ever produced for a visible image.
// A video row's url is the real `resolveEdgeUrl`, so the test sees the variant a player gets.
vi.mock('~/client-utils/edge-url', async (importOriginal) => ({
  getEdgeUrl: (url: string, opts?: { width?: number }) => `edge:${url}@${opts?.width}`,
  resolveEdgeUrl: (await importOriginal<typeof EdgeUrlModule>()).resolveEdgeUrl,
}));
// Viewer hidden-preferences — default: nothing blocked. Overridden per test.
const getAllHiddenForUser = vi.fn(async () => ({
  hiddenUsers: [] as Array<{ id: number }>,
  blockedUsers: [] as Array<{ id: number }>,
  blockedByUsers: [] as Array<{ id: number }>,
  hiddenTags: [] as Array<{ id: number; hidden: boolean }>,
}));
vi.mock('~/server/services/user-preferences.service', () => ({
  getAllHiddenForUser: (...a: unknown[]) => getAllHiddenForUser(...(a as [])),
}));
import {
  getBlockGatedImagesByIds,
  resolveViewerBrowsingLevel,
} from '~/server/services/blocks/block-gated-images.service';
import { hiddenTagsExclusionSql } from '~/server/services/blocks/block-gated-images.logic';
import {
  appPublishedRatingCeiling,
  isWithinAppRating,
} from '~/server/services/blocks/app-published-rating-ceiling';
import {
  allBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';

const SFW = NsfwLevel.PG | NsfwLevel.PG13; // 3
const APP = 'app_test';
/** The requesting viewer in every case below. Distinct from both `AUTHOR` and
 *  every image id, so a mixed-up field cannot coincidentally satisfy an
 *  assertion. */
const VIEWER = 42;
/** The image's author — someone OTHER than the viewer, so the default fixture
 *  exercises the CROSS-USER path. Owner cases opt in with `userId: VIEWER`. */
const AUTHOR = 7;
const clean = (id: number, over: Partial<Record<string, unknown>> = {}) => ({
  id,
  userId: AUTHOR,
  url: `key-${id}`,
  nsfwLevel: NsfwLevel.PG,
  ingestion: ImageIngestionStatus.Scanned,
  width: 512,
  height: 512,
  needsReview: null,
  poi: false,
  minor: false,
  tosViolation: false,
  acceptableMinor: false,
  blockedFor: null,
  // The row carries THIS app's published key (the SQL's `viaPublished`).
  viaPublished: true,
  ...over,
});

// Flatten a $queryRaw tagged-template call's substitution values (everything
// after the TemplateStringsArray) so we can assert the app scope was bound.
function rawSubstitutions() {
  const call = queryRaw.mock.calls[0];
  return call ? call.slice(1) : [];
}

beforeEach(() => {
  queryRaw.mockReset();
  getAllHiddenForUser.mockReset();
  getAllHiddenForUser.mockResolvedValue({
    hiddenUsers: [],
    blockedUsers: [],
    blockedByUsers: [],
    hiddenTags: [],
  });
});

describe('getBlockGatedImagesByIds', () => {
  it('scopes the read to the caller appId + preserves request order', async () => {
    queryRaw.mockResolvedValue([clean(2), clean(1)]); // DB returns out of order
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 2],
      browsingLevel: SFW,
      appId: APP,
      userId: 42,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    // The appId (provenance scope) is bound into the query substitutions.
    expect(rawSubstitutions()).toContain(APP);
    // Result is in REQUEST order (1 then 2), not DB order.
    expect(images.map((i) => i.imageId)).toEqual([1, 2]);
    // The viewer's blocked sets are sourced for the clamp.
    expect(getAllHiddenForUser).toHaveBeenCalledWith({ userId: 42 });
  });

  it('projects a visible image with a gated edge url + dims, never the raw key', async () => {
    queryRaw.mockResolvedValue([clean(1)]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1],
      browsingLevel: SFW,
      appId: APP,
      userId: 42,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images[0]).toEqual({
      imageId: 1,
      status: 'visible',
      nsfwLevel: NsfwLevel.PG,
      // contentRatingFromNsfwLevel(PG) is the offsite 'g' rating (SFW floor).
      contentRating: 'g',
      url: 'edge:key-1@1200',
      width: 512,
      height: 512,
    });
    expect(JSON.stringify(images)).not.toContain('"url":"key-1"');
  });

  it('returns a HIDDEN entry with NO url for an above-ceiling image', async () => {
    queryRaw.mockResolvedValue([clean(1, { nsfwLevel: NsfwLevel.R })]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1],
      browsingLevel: SFW,
      appId: APP,
      userId: 42,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images[0]).toEqual({ imageId: 1, status: 'hidden' });
    expect('url' in images[0]).toBe(false);
  });

  it('returns HIDDEN (no url) for flagged / hard-blocked / scan-refused images', async () => {
    queryRaw.mockResolvedValue([
      clean(1, { needsReview: 'poi' }),
      clean(2, { blockedFor: 'CSAM' }),
      clean(3, { ingestion: ImageIngestionStatus.Blocked }),
      clean(4, { ingestion: ImageIngestionStatus.NotFound }),
    ]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 2, 3, 4],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images).toEqual([
      { imageId: 1, status: 'hidden' },
      { imageId: 2, status: 'hidden' },
      { imageId: 3, status: 'hidden' },
      { imageId: 4, status: 'hidden' },
    ]);
  });

  // ── REGRESSION (the "rated mature" defect) ────────────────────────────────
  // Pre-change, every one of these came back `{ status: 'hidden' }` — the same
  // token an above-ceiling image gets — so the grid had nothing to render but a
  // maturity claim about an image nothing had rated.

  it("leaves ANOTHER author's not-yet-rated image exactly as it was — HIDDEN", async () => {
    // 🔴 THE NON-AUTHOR WIRE SHAPE IS UNCHANGED BY THIS PR, DELIBERATELY. The
    // verdict distinguishes "nothing has rated this" from "rated, above your
    // ceiling"; the projection does NOT pass that distinction on to a viewer who
    // is not the author. Emitting a third token here would carry a disclosure
    // bit — every remaining `hidden` cell would then positively assert "a rating
    // exists and it is above your ceiling", letting a SFW viewer enumerate which
    // cells of someone else's grid are mature-or-flagged rather than merely
    // unscanned. Token-identical, not merely byte-identical in its withholding.
    queryRaw.mockResolvedValue([
      clean(1, { ingestion: ImageIngestionStatus.Pending }),
      clean(2, { nsfwLevel: 0 }), // scanned, no level written yet
    ]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 2],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER, // NOT the author (AUTHOR)
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images).toEqual([
      { imageId: 1, status: 'hidden' },
      { imageId: 2, status: 'hidden' },
    ]);
    // No url of any kind — neither the gated edge url nor the raw storage key.
    expect(JSON.stringify(images)).not.toContain('url');
    expect(JSON.stringify(images)).not.toContain('key-1');
  });

  it("NEVER puts the verdict's third state on the wire for a non-author", async () => {
    // The companion to the case above, stated as a property over EVERY row shape
    // that reaches the `pending` verdict — the two ingestion routes, an unknown
    // ingestion value, and a re-scan of an already-rated row — so a future branch
    // that forwards `pending` for one of them cannot hide behind the two fixtures
    // above. The wire union has exactly two statuses (pinned at compile time in
    // `blockGatedImageSdkParity.ts`); this is the runtime half.
    queryRaw.mockResolvedValue([
      clean(1, { ingestion: ImageIngestionStatus.Pending }),
      clean(2, { ingestion: ImageIngestionStatus.PendingManualAssignment }),
      clean(3, { ingestion: ImageIngestionStatus.Error }),
      clean(4, { ingestion: 'SomeFutureState' }),
      clean(5, { nsfwLevel: 0 }),
      clean(6, { ingestion: ImageIngestionStatus.Rescan }), // rated, re-scanning
    ]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 2, 3, 4, 5, 6],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER, // NOT the author
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images.map((i) => i.status)).toEqual(Array(6).fill('hidden'));
    // Not merely "not the string `pending`" — the token appears NOWHERE in the
    // payload, `ratingPending` included (that one is owner-only, and no row here
    // belongs to the viewer).
    expect(JSON.stringify(images).toLowerCase()).not.toContain('pending');
  });

  it("shows the VIEWER'S OWN not-yet-rated image, claiming no rating", async () => {
    queryRaw.mockResolvedValue([
      clean(1, { userId: VIEWER, ingestion: ImageIngestionStatus.Pending }),
      clean(2, { userId: VIEWER, nsfwLevel: 0 }),
    ]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 2],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images).toEqual([
      {
        imageId: 1,
        status: 'visible',
        ratingPending: true,
        url: 'edge:key-1@1200',
        width: 512,
        height: 512,
      },
      {
        imageId: 2,
        status: 'visible',
        ratingPending: true,
        url: 'edge:key-2@1200',
        width: 512,
        height: 512,
      },
    ]);
    // 🔴 THE POINT: no rating is asserted. `toEqual` above already forbids extra
    // keys, but assert it by name so a future `contentRating: 'g'` "helpful
    // default" has to delete a line that says why it must not exist.
    for (const image of images) {
      expect('nsfwLevel' in image).toBe(false);
      expect('contentRating' in image).toBe(false);
    }
    // Still the gated edge url, never the raw key.
    expect(JSON.stringify(images)).not.toContain('"url":"key-1"');
  });

  it('gives the OWNER no url when their own unrated image is flagged or scan-refused', async () => {
    // The owner affordance must not become a bypass: moderation and the terminal
    // scan refusals are decided BEFORE `pending`, so these never reach it.
    queryRaw.mockResolvedValue([
      clean(1, { userId: VIEWER, ingestion: ImageIngestionStatus.Pending, tosViolation: true }),
      clean(2, { userId: VIEWER, nsfwLevel: 0, blockedFor: 'CSAM' }),
      clean(3, { userId: VIEWER, ingestion: ImageIngestionStatus.Blocked }),
      clean(4, { userId: VIEWER, ingestion: ImageIngestionStatus.NotFound }),
    ]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 2, 3, 4],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images).toEqual([
      { imageId: 1, status: 'hidden' },
      { imageId: 2, status: 'hidden' },
      { imageId: 3, status: 'hidden' },
      { imageId: 4, status: 'hidden' },
    ]);
    expect(JSON.stringify(images)).not.toContain('url');
  });

  it('does NOT let the owner branch widen a RATED above-ceiling image', async () => {
    // Owning an image does not raise your browsing ceiling. An R image the viewer
    // authored is still hidden from their SFW ceiling — `ratingPending` is about
    // the ABSENCE of a rating, never about who owns one.
    queryRaw.mockResolvedValue([clean(1, { userId: VIEWER, nsfwLevel: NsfwLevel.R })]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images).toEqual([{ imageId: 1, status: 'hidden' }]);
  });

  it("exempts the viewer's own rows from their hidden tags, keyed on the viewer", async () => {
    getAllHiddenForUser.mockResolvedValue({
      hiddenUsers: [],
      blockedUsers: [],
      blockedByUsers: [],
      hiddenTags: [{ id: 100, hidden: true }],
    });
    queryRaw.mockResolvedValue([]);
    await getBlockGatedImagesByIds({
      imageIds: [1],
      browsingLevel: SFW,
      appId: APP,
      userId: 42,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    const expected = hiddenTagsExclusionSql([100], 42);
    expect(rawSubstitutions()).toContainEqual(
      expect.objectContaining({ sql: expected.sql, values: expected.values })
    );
  });

  it('OMITS ids that resolve to no in-scope row (wrong app / blocked / nonexistent)', async () => {
    queryRaw.mockResolvedValue([clean(1)]); // id 99 not returned by the scoped query
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 99],
      browsingLevel: SFW,
      appId: APP,
      userId: 42,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images.map((i) => i.imageId)).toEqual([1]);
  });

  it('dedupes ids and skips non-positive/non-integer ids', async () => {
    queryRaw.mockResolvedValue([clean(1)]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 1, -5, 0, 3.5 as number],
      browsingLevel: SFW,
      appId: APP,
      userId: 42,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(rawSubstitutions()).toContainEqual([1]); // only id 1 queried
    expect(images.map((i) => i.imageId)).toEqual([1]);
  });

  it('short-circuits with no query when no valid ids remain', async () => {
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [-1, 0],
      browsingLevel: SFW,
      appId: APP,
      userId: 42,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(queryRaw).not.toHaveBeenCalled();
    expect(getAllHiddenForUser).not.toHaveBeenCalled();
    expect(images).toEqual([]);
  });
});

describe('resolveViewerBrowsingLevel', () => {
  it('fails closed to the public (PG) floor when either claim is absent or zero', () => {
    expect(resolveViewerBrowsingLevel({})).toBe(publicBrowsingLevelsFlag);
    expect(resolveViewerBrowsingLevel({ maxBrowsingLevel: allBrowsingLevelsFlag })).toBe(
      publicBrowsingLevelsFlag
    );
    expect(resolveViewerBrowsingLevel({ viewerBrowsingLevel: allBrowsingLevelsFlag })).toBe(
      publicBrowsingLevelsFlag
    );
    expect(resolveViewerBrowsingLevel({ maxBrowsingLevel: 0, viewerBrowsingLevel: 0 })).toBe(
      publicBrowsingLevelsFlag
    );
  });

  it('🔴 a negative viewer claim never widens to the domain ceiling', () => {
    expect(
      resolveViewerBrowsingLevel({
        maxBrowsingLevel: allBrowsingLevelsFlag,
        viewerBrowsingLevel: -1,
      })
    ).toBe(publicBrowsingLevelsFlag);
  });

  it('a PG viewer on an all-levels domain gets PG, not the domain ceiling', () => {
    expect(
      resolveViewerBrowsingLevel({
        maxBrowsingLevel: allBrowsingLevelsFlag,
        viewerBrowsingLevel: NsfwLevel.PG,
      })
    ).toBe(NsfwLevel.PG);
  });

  it('an all-levels viewer on an SFW domain gets the domain ceiling', () => {
    expect(
      resolveViewerBrowsingLevel({
        maxBrowsingLevel: publicBrowsingLevelsFlag,
        viewerBrowsingLevel: allBrowsingLevelsFlag,
      })
    ).toBe(publicBrowsingLevelsFlag);
  });
});

describe('getBlockGatedImagesByIds — video rows', () => {
  it('serves a video row as a playable MP4', async () => {
    queryRaw.mockResolvedValue([clean(1, { type: 'video' }), clean(2, { type: 'image' })]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 2],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    const [video, image] = images as Array<{ url: string }>;
    expect(video).toMatchObject({ imageId: 1, status: 'visible' });
    expect(video.url).toMatch(/(^|\/)key-1\/[^/]*transcode=true[^/]*\/key-1\.mp4$/);
    expect(video.url).not.toContain('anim=false');
    // An image row's wire shape is unchanged.
    expect(image.url).toBe('edge:key-2@1200');
  });

  it('serves the viewer their own unrated video, and their own generation-source video, as video', async () => {
    queryRaw.mockResolvedValue([
      clean(1, {
        type: 'video',
        userId: VIEWER,
        nsfwLevel: 0,
        ingestion: ImageIngestionStatus.Pending,
      }),
      clean(2, { type: 'video', userId: VIEWER, viaPublished: false, viaSource: true }),
    ]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1, 2],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images).toHaveLength(2);
    for (const [i, img] of (images as Array<{ url: string }>).entries()) {
      expect(img).toMatchObject({ status: 'visible' });
      expect(img.url).toMatch(
        new RegExp(`(^|/)key-${i + 1}/[^/]*transcode=true[^/]*/key-${i + 1}\\.mp4$`)
      );
    }
    expect(images[0]).toMatchObject({ ratingPending: true });
  });

  it('still hides a video row above the viewer ceiling', async () => {
    queryRaw.mockResolvedValue([clean(1, { type: 'video', nsfwLevel: NsfwLevel.X })]);
    const { images } = await getBlockGatedImagesByIds({
      imageIds: [1],
      browsingLevel: SFW,
      appId: APP,
      userId: VIEWER,
      appRatingCeiling: allBrowsingLevelsFlag,
    });
    expect(images).toEqual([{ imageId: 1, status: 'hidden' }]);
  });
});

// Per the moderation ruling on published app outputs (civitai/civitai#12265), a published row
// shows to others no higher than the app's content rating; its author still sees their own.
describe('published outputs and the app content rating', () => {
  const MATURE_VIEWER = NsfwLevel.PG | NsfwLevel.PG13 | NsfwLevel.R | NsfwLevel.X;
  const appBlock = (contentRating: string, appId = APP) => ({ appId, contentRating });

  async function readAsApp(
    rows: ReturnType<typeof clean>[],
    app: { block: unknown; listing?: unknown; userId?: number }
  ) {
    dbMock.dbRead.appBlock.findUnique.mockResolvedValue(app.block as never);
    dbMock.dbRead.appListing.findUnique.mockResolvedValue((app.listing ?? null) as never);
    // Not a restricted base model, so only the ceilings decide a mature row.
    queryRaw.mockResolvedValue(rows.map((r) => ({ modelRestricted: false, ...r })));
    const { images } = await getBlockGatedImagesByIds({
      imageIds: rows.map((r) => r.id),
      browsingLevel: MATURE_VIEWER,
      appId: APP,
      userId: app.userId ?? VIEWER,
      appRatingCeiling: await appPublishedRatingCeiling({ appId: APP, appBlockId: 'apb_1' }),
    });
    return images;
  }

  it.each([NsfwLevel.R, NsfwLevel.X])(
    'hides a level-%i published row of a "g" app from a viewer whose ceiling admits it',
    async (nsfwLevel) => {
      const images = await readAsApp([clean(1, { nsfwLevel })], { block: appBlock('g') });
      expect(images).toEqual([{ imageId: 1, status: 'hidden' }]);
    }
  );

  it('shows a PG published row of a "g" app', async () => {
    const images = await readAsApp([clean(1)], { block: appBlock('g') });
    expect(images[0]).toMatchObject({ imageId: 1, status: 'visible', nsfwLevel: NsfwLevel.PG });
  });

  it('shows an R published row of an "r" app (control)', async () => {
    const images = await readAsApp([clean(1, { nsfwLevel: NsfwLevel.R })], {
      block: appBlock('r'),
    });
    expect(images[0]).toMatchObject({ status: 'visible', nsfwLevel: NsfwLevel.R });
  });

  it('shows the author their own above-rating row with the reason; another viewer gets plain hidden', async () => {
    const row = clean(1, { nsfwLevel: NsfwLevel.X, userId: VIEWER });
    const own = await readAsApp([row], { block: appBlock('g'), userId: VIEWER });
    expect(own[0]).toMatchObject({
      status: 'visible',
      nsfwLevel: NsfwLevel.X,
      reason: 'above_app_rating',
    });
    const other = await readAsApp([row], { block: appBlock('g'), userId: AUTHOR + 1000 });
    expect(other).toEqual([{ imageId: 1, status: 'hidden' }]);
  });

  it("gives no reason on the author's own row within the app rating", async () => {
    const row = clean(1, { nsfwLevel: NsfwLevel.R, userId: VIEWER });
    const own = await readAsApp([row], { block: appBlock('r'), userId: VIEWER });
    expect(own[0]).toMatchObject({ status: 'visible', nsfwLevel: NsfwLevel.R });
    expect(own[0]).not.toHaveProperty('reason');
  });

  it('reads the listing rating over the block rating', async () => {
    const r = clean(1, { nsfwLevel: NsfwLevel.R });
    expect(await readAsApp([r], { block: appBlock('x'), listing: { contentRating: 'g' } })).toEqual(
      [{ imageId: 1, status: 'hidden' }]
    );
    expect(
      (await readAsApp([r], { block: appBlock('g'), listing: { contentRating: 'r' } }))[0]
    ).toMatchObject({ status: 'visible' });
  });

  it.each([
    ['an unknown rating', appBlock('not-a-rating')],
    ['no app_blocks row', null],
    ['an app_blocks row of another app', appBlock('x', 'app_other')],
  ])('treats %s as PG', async (_label, block) => {
    const images = await readAsApp([clean(1, { nsfwLevel: NsfwLevel.R }), clean(2)], { block });
    expect(images).toEqual([
      { imageId: 1, status: 'hidden' },
      expect.objectContaining({ imageId: 2, status: 'visible' }),
    ]);
  });

  // Shared uploads keep their own SFW ceiling; the app rating bounds published outputs only.
  it('shows another viewer a PG13 shared upload of a "g" app', async () => {
    const upload = clean(1, { nsfwLevel: NsfwLevel.PG13, viaPublished: false });
    expect((await readAsApp([upload], { block: appBlock('g') }))[0]).toMatchObject({
      status: 'visible',
      nsfwLevel: NsfwLevel.PG13,
    });
  });

  it('gives no reason on the author\'s own shared upload above a "g" app rating', async () => {
    const upload = clean(1, { nsfwLevel: NsfwLevel.PG13, viaPublished: false, userId: VIEWER });
    const own = await readAsApp([upload], { block: appBlock('g'), userId: VIEWER });
    expect(own[0]).toMatchObject({ status: 'visible', nsfwLevel: NsfwLevel.PG13 });
    expect(own[0]).not.toHaveProperty('reason');
  });

  it('hides a PG row on the next read once it is re-rated to X', async () => {
    const before = await readAsApp([clean(1)], { block: appBlock('g') });
    expect(before[0]).toMatchObject({ status: 'visible' });
    const after = await readAsApp([clean(1, { nsfwLevel: NsfwLevel.X })], { block: appBlock('g') });
    expect(after).toEqual([{ imageId: 1, status: 'hidden' }]);
  });
});

describe('isWithinAppRating', () => {
  it('never admits an unrated level, whatever the ceiling', () => {
    expect(isWithinAppRating(0, allBrowsingLevelsFlag)).toBe(false);
    expect(isWithinAppRating(NsfwLevel.PG, allBrowsingLevelsFlag)).toBe(true);
  });
});
