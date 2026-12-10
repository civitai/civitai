// @vitest-environment happy-dom
import { act } from 'react';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the telemetry sink so the emit is observable without touching Faro. After the
// render-purity fix the emit no longer fires from `filterPreferences` (render phase) — it
// fires from the hook's commit `useEffect`. These tests pin both halves of that contract.
vi.mock('~/utils/faro/feedDrop', () => ({ emitFeedNoImagesDrop: vi.fn() }));

// The hook pulls its inputs from five React contexts. Stub them so the hook can render in
// isolation (node + happy-dom) — `filterPreferences` itself takes everything as explicit args
// and needs none of these mocks. browsingLevel = 1 (a single-bit "SFW" level) mirrors the
// pure-filter setup below.
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', () => ({
  useBrowsingLevelDebounced: () => 1,
}));
const viewer = vi.hoisted(() => ({
  user: null as { id: number } | null,
  prefs: null as Record<string, unknown> | null,
}));
vi.mock('~/components/HiddenPreferences/HiddenPreferencesProvider', () => ({
  useHiddenPreferencesContext: () =>
    viewer.prefs ?? {
      hiddenUsers: new Map(),
      hiddenTags: new Map(),
      hiddenModels: new Map(),
      hiddenModel3Ds: new Map(),
      hiddenImages: new Map(),
      hiddenLoading: false,
      moderatedTags: [],
      systemHiddenTags: new Map(),
      moderatedHiddenImages: new Map(),
    },
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => viewer.user }));
vi.mock('~/providers/BrowsingSettingsAddonsProvider', () => ({
  useBrowsingSettingsAddons: () => ({ settings: { disablePoi: false, disableMinor: false } }),
}));
vi.mock('~/providers/FeatureFlagsProvider', () => ({
  useFeatureFlags: () => ({ canViewNsfw: true }),
}));

import {
  filterPreferences,
  useApplyHiddenPreferences,
} from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import type { HiddenPreferencesState } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { emitFeedNoImagesDrop } from '~/utils/faro/feedDrop';

/**
 * Covers the browsing-level feed-drop instrumentation for the `case 'models'` branch AND the
 * render-purity fix (fast-follow to #3037): the emit was moved out of the render-phase memo
 * into a commit `useEffect`.
 *
 *  - `filterPreferences` is now PURE: it RETURNS the aggregate `{ droppedNoImages, total,
 *    browsingLevel }` drop-metadata for the models page and NEVER calls the telemetry sink.
 *  - `useApplyHiddenPreferences` emits exactly ONE aggregate event per commit (never per
 *    dropped model) from an effect, gated on a real drop. The emit/sampling/shape contract
 *    itself is covered in `~/utils/faro/__tests__/feedDrop.test.ts`.
 *
 * Setup: browsingLevel = 1 (a single-bit "SFW" level). A model row with `nsfwLevel: 1` passes
 * the row gate; its images are then kept iff `nsfwLevel & 1 !== 0`. So an image of `nsfwLevel: 2`
 * is filtered out — a model whose ONLY image is `nsfwLevel: 2` drops for `noImages`.
 */

const BROWSING_LEVEL = 1;

const emptyPrefs = (): HiddenPreferencesState => ({
  hiddenUsers: new Map(),
  blockRelations: new Map(),
  hiddenTags: new Map(),
  hiddenModels: new Map(),
  hiddenModel3Ds: new Map(),
  hiddenImages: new Map(),
  hiddenLoading: false,
  moderatedTags: [],
  systemHiddenTags: new Map(),
  moderatedHiddenImages: new Map(),
});

let nextId = 1;
/** A model that KEEPS (has a browsing-safe image) or DROPS (only unsafe images). */
const makeModel = (kind: 'keep' | 'drop') => ({
  id: nextId++,
  user: { id: 9999 },
  nsfwLevel: 1, // intersects browsingLevel → row passes the browsing-level gate
  nsfw: false,
  name: 'm',
  images: [{ id: nextId++, nsfwLevel: kind === 'keep' ? 1 : 2 }],
});

const runModels = (models: ReturnType<typeof makeModel>[]) =>
  filterPreferences({
    type: 'models',
    data: models,
    hiddenPreferences: emptyPrefs(),
    browsingLevel: BROWSING_LEVEL,
    currentUser: null as never,
    canViewNsfw: true,
  });

// Minimal renderHook (no @testing-library/react in this repo): render a null component that
// calls the hook, driven under React 18 `act` so commit effects flush. happy-dom supplies the
// DOM `createRoot` needs.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
function renderHook<T>(useHook: () => T) {
  const result = { current: undefined as T };
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe() {
    result.current = useHook();
    return null;
  }
  act(() => {
    root.render(createElement(Probe));
  });
  return { result, unmount: () => act(() => root.unmount()) };
}

beforeEach(() => {
  vi.mocked(emitFeedNoImagesDrop).mockClear();
  nextId = 1;
});

describe('filterPreferences — models drop metadata is PURE (no telemetry side-effect)', () => {
  it('returns aggregate feedDrop { droppedNoImages=M, total=N } and does NOT call the sink', () => {
    // 5 models in, 2 drop for noImages, 3 survive.
    const models = [
      makeModel('keep'),
      makeModel('drop'),
      makeModel('keep'),
      makeModel('drop'),
      makeModel('keep'),
    ];

    const { items, hidden, feedDrop } = runModels(models);

    // sanity: the filter itself dropped 2 and kept 3
    expect(hidden.noImages).toBe(2);
    expect(items).toHaveLength(3);

    // the drop-metadata is RETURNED (aggregate, per page — not per dropped model)…
    expect(feedDrop).toEqual({
      droppedNoImages: 2,
      total: 5,
      browsingLevel: BROWSING_LEVEL,
    });
    // …and the side-effect is GONE from render: the filter never touches the sink.
    expect(emitFeedNoImagesDrop).not.toHaveBeenCalled();
  });

  it('still returns feedDrop (droppedNoImages=0) when nothing drops — the M=0 gate lives downstream', () => {
    const { hidden, feedDrop } = runModels([makeModel('keep'), makeModel('keep')]);

    expect(hidden.noImages).toBe(0);
    expect(feedDrop).toEqual({ droppedNoImages: 0, total: 2, browsingLevel: BROWSING_LEVEL });
    expect(emitFeedNoImagesDrop).not.toHaveBeenCalled();
  });
});

describe('useApplyHiddenPreferences — feed-drop emit fires from the commit effect', () => {
  it('emits exactly ONE aggregate event when a page drops M>0 models', () => {
    const models = [
      makeModel('keep'),
      makeModel('drop'),
      makeModel('keep'),
      makeModel('drop'),
      makeModel('keep'),
    ];

    const { unmount } = renderHook(() =>
      useApplyHiddenPreferences({ type: 'models', data: models })
    );

    expect(emitFeedNoImagesDrop).toHaveBeenCalledTimes(1);
    expect(emitFeedNoImagesDrop).toHaveBeenCalledWith({
      droppedNoImages: 2,
      total: 5,
      browsingLevel: BROWSING_LEVEL,
    });

    unmount();
  });

  it('is silent when M=0 (no page drop → the effect never calls the sink)', () => {
    const { unmount } = renderHook(() =>
      useApplyHiddenPreferences({ type: 'models', data: [makeModel('keep'), makeModel('keep')] })
    );

    expect(emitFeedNoImagesDrop).not.toHaveBeenCalled();

    unmount();
  });
});

// ============================================================================
// `case 'images'` branch — the content-safety filter the gallery's LAZY per-post
// carousel re-applies to its fetched tail (`useApplyHiddenPreferences({ type:
// 'images' })` in `LazyPostImagesCarousel`, #3071). #3071 shipped this branch
// UNTESTED — the browser test stubbed the hook to identity, so it would have
// passed even if the filter were deleted. These pin the REAL pure filter so a
// hidden image can never silently leak into the lazily-loaded tail.
// ============================================================================

type ImgOverrides = Partial<{
  id: number;
  userId: number;
  nsfwLevel: number;
  tagIds: number[];
  poi: boolean;
  minor: boolean;
  prompt: string;
}>;

// A single browsing-visible image (nsfwLevel 1 intersects BROWSING_LEVEL 1). Each
// override flips exactly one drop dimension so a failing case isolates one rule.
const makeImage = (o: ImgOverrides = {}) => ({
  id: o.id ?? nextId++,
  userId: o.userId ?? 9999,
  nsfwLevel: o.nsfwLevel ?? 1,
  tagIds: o.tagIds ?? [],
  poi: o.poi ?? false,
  minor: o.minor ?? false,
  prompt: o.prompt ?? '',
});

const prefsWith = (
  o: Partial<{ images: number[]; users: number[]; tags: number[]; systemTags: number[] }> = {}
): HiddenPreferencesState => ({
  ...emptyPrefs(),
  hiddenImages: new Map((o.images ?? []).map((id): [number, boolean] => [id, true])),
  hiddenUsers: new Map((o.users ?? []).map((id): [number, boolean] => [id, true])),
  hiddenTags: new Map((o.tags ?? []).map((id): [number, boolean] => [id, true])),
  systemHiddenTags: new Map((o.systemTags ?? []).map((id): [number, boolean] => [id, true])),
  moderatedHiddenImages: new Map(),
});

type RunImagesOpts = {
  hiddenPreferences?: HiddenPreferencesState;
  poiDisabled?: boolean;
  minorDisabled?: boolean;
  currentUser?: unknown;
};
const runImages = (data: ReturnType<typeof makeImage>[], opts: RunImagesOpts = {}) =>
  filterPreferences({
    type: 'images',
    data,
    hiddenPreferences: opts.hiddenPreferences ?? emptyPrefs(),
    browsingLevel: BROWSING_LEVEL,
    currentUser: (opts.currentUser ?? null) as never,
    canViewNsfw: true,
    poiDisabled: opts.poiDisabled ?? false,
    minorDisabled: opts.minorDisabled ?? false,
  });

describe("filterPreferences — 'images' branch drops every hidden dimension (lazy-tail safety)", () => {
  it('keeps a browsing-visible image untouched', () => {
    const { items } = runImages([makeImage({ id: 1 })]);
    expect(items.map((i) => i.id)).toEqual([1]);
  });

  // [label, the-image-that-must-drop, filter opts]. Each pairs the dirty image with
  // a clean sibling (id 1) and asserts the clean one survives while the dirty drops.
  const cases: Array<
    [
      string,
      ReturnType<typeof makeImage>,
      RunImagesOpts,
      keyof ReturnType<typeof runImages>['hidden']
    ]
  > = [
    ['browsing-level mismatch', makeImage({ id: 2, nsfwLevel: 2 }), {}, 'browsingLevel'],
    [
      'hidden image id',
      makeImage({ id: 3 }),
      { hiddenPreferences: prefsWith({ images: [3] }) },
      'images',
    ],
    [
      'hidden user',
      makeImage({ id: 4, userId: 555 }),
      { hiddenPreferences: prefsWith({ users: [555] }) },
      'users',
    ],
    [
      'hidden tag',
      makeImage({ id: 5, tagIds: [88] }),
      { hiddenPreferences: prefsWith({ tags: [88] }) },
      'tags',
    ],
    [
      'system hidden tag',
      makeImage({ id: 6, tagIds: [77] }),
      { hiddenPreferences: prefsWith({ systemTags: [77] }) },
      'tags',
    ],
    ['poi (disablePoi)', makeImage({ id: 7, poi: true }), { poiDisabled: true }, 'poi'],
    ['minor (disableMinor)', makeImage({ id: 8, minor: true }), { minorDisabled: true }, 'minor'],
  ];

  it.each(cases)('drops a %s image and keeps the clean sibling', (_label, dirty, opts, counter) => {
    const { items, hidden } = runImages([makeImage({ id: 1 }), dirty], opts);
    const ids = items.map((i) => i.id);
    expect(ids).toContain(1); // the clean image survives
    expect(ids).not.toContain(dirty.id); // the hidden one is filtered out
    expect(hidden[counter]).toBe(1); // …and attributed to the right dimension
  });

  it('does NOT drop a poi/minor image when the respective toggle is OFF', () => {
    const { items } = runImages([makeImage({ id: 9, poi: true, minor: true })], {
      poiDisabled: false,
      minorDisabled: false,
    });
    expect(items.map((i) => i.id)).toEqual([9]);
  });
});

// ----------------------------------------------------------------------------
// Seed ↔ tail parity. The feed seed runs the `posts` per-image filter; the lazy
// carousel's tail runs the `images` filter. For the shared drop dimensions the
// `images` branch is a superset, so nothing the seed drops can reappear via the
// tail, and a tail-only image that clears the bar is admitted.
// ----------------------------------------------------------------------------
describe("seed ('posts') ↔ tail ('images') filter parity — no reappear-via-tail", () => {
  it('an image the posts-seed filter drops (hidden tag) is also dropped by the images tail', () => {
    const clean = makeImage({ id: 10 });
    const dirty = makeImage({ id: 11, tagIds: [42] });
    const hiddenTag = prefsWith({ tags: [42] });

    // Seed: the `posts` branch filters each post's images.
    const posts = filterPreferences({
      type: 'posts',
      data: [{ userId: 9999, nsfwLevel: 1, images: [clean, dirty] }],
      hiddenPreferences: hiddenTag,
      browsingLevel: BROWSING_LEVEL,
      currentUser: null as never,
      canViewNsfw: true,
    });
    expect(posts.items[0].images.map((i: { id: number }) => i.id)).toEqual([10]);

    // Tail: the same dirty image is dropped by the `images` branch.
    const tail = runImages([clean, dirty], { hiddenPreferences: hiddenTag });
    expect(tail.items.map((i) => i.id)).toEqual([10]);
  });

  it('a tail-only image that clears the bar survives the images filter', () => {
    const tailOnly = makeImage({ id: 12 });
    expect(runImages([tailOnly]).items.map((i) => i.id)).toEqual([12]);
  });
});

// ============================================================================
// `case 'challenges'` branch — `isOwner` must key off `createdById` (the real
// creator), not `createdBy.id` (the judge assigned to non-`User`-source
// challenges, e.g. CivBot). A challenge failing every other gate must still
// survive when the viewer is its real creator.
// ============================================================================

const makeChallenge = (o: { createdById: number; createdBy?: { id: number } }) => ({
  id: nextId++,
  nsfwLevel: 0,
  allowedNsfwLevel: 0, // 0 never intersects a nonzero browsingLevel — fails that gate
  coverImage: null, // also fails the cover-image gate
  createdById: o.createdById,
  createdBy: o.createdBy,
});

const runChallenges = (data: ReturnType<typeof makeChallenge>[], currentUserId: number) =>
  filterPreferences({
    type: 'challenges',
    data,
    hiddenPreferences: emptyPrefs(),
    browsingLevel: BROWSING_LEVEL,
    currentUser: { id: currentUserId } as never,
    canViewNsfw: true,
  });

describe("filterPreferences — 'challenges' isOwner keys off createdById, not the judge's createdBy.id", () => {
  it('keeps a challenge the viewer created, even though it fails the browsing-level/cover-image gates', () => {
    // createdById is the real creator (the viewer); createdBy.id simulates a judge (e.g.
    // CivBot) assigned to a non-`User`-source challenge — a different id entirely.
    const own = makeChallenge({ createdById: 1, createdBy: { id: 999 } });

    const { items } = runChallenges([own], 1);

    expect(items.map((c) => c.id)).toEqual([own.id]);
  });

  it('drops a challenge that fails the gates when the viewer did not create it', () => {
    const other = makeChallenge({ createdById: 2, createdBy: { id: 2 } });

    const { items } = runChallenges([other], 1);

    expect(items).toEqual([]);
  });
});

// ============================================================================
// `case 'comics'` branch — a comic's nsfwLevel is a bit_or aggregate of all its
// chapters, so the gate is "ALL bits within browsingLevel" (deliberately stricter
// than the single-bit `intersects` rule the models/images branches use). The bug
// this covers was NOT here: `ComicsInfinite` fetched at the raw saved browsing
// level while re-filtering at the domain-capped one, so the server returned a
// wider set than this branch would keep. These pin the branch's real semantics so
// a PG+PG-13 comic (nsfwLevel 3, e.g. project 3682) shows at the logged-in green
// level (PG|PG-13 = 3) that the fetch now also uses, and is correctly hidden from
// an anonymous PG-only viewer.
// ============================================================================

const makeComic = (o: { id?: number; nsfwLevel: number; name?: string }) => ({
  id: o.id ?? nextId++,
  nsfwLevel: o.nsfwLevel,
  name: o.name ?? 'comic',
});

const runComics = (data: ReturnType<typeof makeComic>[], browsingLevel: number) =>
  filterPreferences({
    type: 'comics',
    data,
    hiddenPreferences: emptyPrefs(),
    browsingLevel,
    currentUser: null as never,
    canViewNsfw: true,
  });

describe("filterPreferences — 'comics' gates on ALL aggregate bits within the browsing level", () => {
  it('keeps a PG+PG-13 comic (nsfwLevel 3) at the PG|PG-13 level (3)', () => {
    const { items, hidden } = runComics([makeComic({ id: 3682, nsfwLevel: 3 })], 3);
    expect(items.map((c) => c.id)).toEqual([3682]);
    expect(hidden.browsingLevel).toBe(0);
  });

  it('drops that same comic for an anonymous PG-only viewer (level 1)', () => {
    const { items, hidden } = runComics([makeComic({ id: 3682, nsfwLevel: 3 })], 1);
    expect(items).toEqual([]);
    expect(hidden.browsingLevel).toBe(1);
  });

  it('drops a comic carrying an R chapter (bit outside 3) even though it also has PG chapters', () => {
    // nsfwLevel 5 = PG(1) | R(4). One out-of-range bit → the whole aggregate hides.
    const { items, hidden } = runComics(
      [makeComic({ id: 1, nsfwLevel: 3 }), makeComic({ id: 2, nsfwLevel: 5 })],
      3
    );
    expect(items.map((c) => c.id)).toEqual([1]);
    expect(hidden.browsingLevel).toBe(1);
  });
});

describe('filterPreferences: a cover featured from someone else', () => {
  // A model whose card image is by another author: a cover the creator featured in its showcase.
  const featuredCover = (authorId: number) => ({
    id: 1,
    user: { id: 9999 },
    nsfwLevel: 1,
    nsfw: false,
    name: 'm',
    images: [
      { id: 10, nsfwLevel: 1, userId: authorId },
      { id: 11, nsfwLevel: 1, userId: 9999 },
    ],
  });
  const run = (model: ReturnType<typeof featuredCover>, hiddenUserId: number) =>
    filterPreferences({
      type: 'models',
      data: [model],
      hiddenPreferences: { ...emptyPrefs(), hiddenUsers: new Map([[hiddenUserId, true]]) },
      browsingLevel: BROWSING_LEVEL,
      currentUser: null as never,
      canViewNsfw: true,
    });

  it("drops the image of an author the viewer hid, keeping the creator's", () => {
    const { items } = run(featuredCover(77), 77);
    expect((items[0] as ReturnType<typeof featuredCover>).images.map((image) => image.id)).toEqual([
      11,
    ]);
  });

  it('keeps it when the viewer hid someone else', () => {
    const { items } = run(featuredCover(77), 78);
    expect((items[0] as ReturnType<typeof featuredCover>).images.map((image) => image.id)).toEqual([
      10, 11,
    ]);
  });
});

describe('filterPreferences — collection covers', () => {
  const collection = (
    images: { id: number; nsfwLevel: number }[],
    image?: { id: number; nsfwLevel: number }
  ) => ({
    id: 1,
    userId: 2,
    nsfwLevel: 1,
    image: image ?? null,
    images,
    srcs: ['a', 'b'],
  });
  const run = (data: unknown[]) =>
    filterPreferences({
      type: 'collections',
      data: data as never,
      hiddenPreferences: emptyPrefs(),
      browsingLevel: BROWSING_LEVEL,
      currentUser: null as never,
      canViewNsfw: true,
    }).items as { images: { id: number }[]; srcs?: string[] }[];

  it('drops the unrated srcs with an image above the viewer level', () => {
    const [hit] = run([
      collection([
        { id: 10, nsfwLevel: 1 },
        { id: 11, nsfwLevel: 2 },
      ]),
    ]);
    expect(hit.images.map((i) => i.id)).toEqual([10]);
    expect(hit.srcs).toEqual([]);
  });

  it('drops them when only the cover is above the viewer level', () => {
    const [hit] = run([collection([{ id: 10, nsfwLevel: 1 }], { id: 12, nsfwLevel: 2 })]);
    expect(hit.srcs).toEqual([]);
  });

  it('keeps them when every image is within the viewer level (control)', () => {
    const [hit] = run([collection([{ id: 10, nsfwLevel: 1 }])]);
    expect(hit.srcs).toEqual(['a', 'b']);
  });
});

describe("filterPreferences — 'comics' applies the system hidden tags to the cover", () => {
  const SYSTEM_TAG = 9911;
  const comic = (id: number, coverImageTagIds: number[]) => ({
    id,
    nsfwLevel: 4,
    name: 'comic',
    userId: 77,
    coverImageTagIds,
  });
  const ids = (r: { items: unknown[] }) => (r.items as { id: number }[]).map((c) => c.id);
  const asMap = (ids: number[]) => new Map(ids.map((id): [number, boolean] => [id, true]));
  const run = (systemTags: number[], o: { userTags?: number[]; viewerId?: number } = {}) =>
    filterPreferences({
      type: 'comics',
      data: [comic(1, [5, SYSTEM_TAG]), comic(2, [5])],
      hiddenPreferences: {
        ...emptyPrefs(),
        hiddenTags: asMap(o.userTags ?? []),
        systemHiddenTags: asMap(systemTags),
        moderatedHiddenImages: new Map(),
      },
      browsingLevel: 31,
      currentUser: (o.viewerId ? { id: o.viewerId } : null) as never,
      canViewNsfw: true,
    });

  it('hides a comic whose cover carries a system-hidden tag, keeping the control', () => {
    const result = run([SYSTEM_TAG]);
    expect(ids(result)).toEqual([2]);
    expect(result.hidden.tags).toBe(1);
  });

  it('shows both when the add-on hides no tags', () => {
    expect(ids(run([]))).toEqual([1, 2]);
  });

  it('shows the owner their own comic despite a system-hidden cover tag', () => {
    expect(ids(run([SYSTEM_TAG], { viewerId: 77 }))).toEqual([1, 2]);
  });

  it("hides a comic whose cover carries one of the viewer's own hidden tags, even for the owner", () => {
    expect(ids(run([], { userTags: [SYSTEM_TAG], viewerId: 77 }))).toEqual([2]);
  });
});

// Show anyway (#10115) sets the viewer's own hides aside only when a caller asks; every other feed keeps them.
describe('useApplyHiddenPreferences without ignoreViewerHidden', () => {
  it("still drops a signed-in viewer's hidden user and hidden tag", () => {
    viewer.user = { id: 1 };
    viewer.prefs = {
      ...emptyPrefs(),
      hiddenUsers: new Map([[9, true]]),
      hiddenTags: new Map([[500, true]]),
    };
    const images = [
      { id: 1, userId: 9, nsfwLevel: 1, tagIds: [], prompt: '' },
      { id: 2, userId: 2, nsfwLevel: 1, tagIds: [500], prompt: '' },
      { id: 3, userId: 2, nsfwLevel: 1, tagIds: [], prompt: '' },
    ];
    try {
      const { result, unmount } = renderHook(() =>
        useApplyHiddenPreferences({ type: 'images', data: images as never })
      );
      expect((result.current.items as { id: number }[]).map((i) => i.id)).toEqual([3]);
      unmount();
    } finally {
      viewer.user = null;
      viewer.prefs = null;
    }
  });
});

describe('useApplyHiddenPreferences with ignoreViewerHidden (#10115)', () => {
  const MATURE = 501;
  const image = (id: number, userId: number, tagIds: number[] = []) => ({
    id,
    userId,
    nsfwLevel: 1,
    tagIds,
    prompt: '',
  });
  // 1 by a user the viewer hid, 2 with a tag they hid, 3 by a creator who blocked them,
  // 4 with a moderated tag they hid.
  const images = [image(1, 9), image(2, 2, [500]), image(3, 7), image(4, 2, [MATURE])];
  const run = (user: { id: number } | null) => {
    viewer.user = user;
    viewer.prefs = {
      ...emptyPrefs(),
      hiddenUsers: new Map([
        [9, true],
        [7, true],
      ]),
      blockRelations: new Map([[7, true]]),
      blockedByUsers: new Map([[7, true]]),
      hiddenTags: new Map([
        [500, true],
        [MATURE, true],
      ]),
      moderatedTags: [{ id: MATURE, name: 'mature', nsfwLevel: 4 }],
    };
    try {
      const { result, unmount } = renderHook(() =>
        useApplyHiddenPreferences({
          type: 'images',
          data: images as never,
          ignoreViewerHidden: true,
        })
      );
      const ids = (result.current.items as { id: number }[]).map((i) => i.id);
      unmount();
      return ids;
    } finally {
      viewer.user = null;
      viewer.prefs = null;
    }
  };

  it("sets aside a signed-in viewer's hidden user and ordinary tag, but not a blocker or a moderated tag", () => {
    expect(run({ id: 1 })).toEqual([1, 2]);
  });

  it('sets nothing aside for a signed-out viewer', () => {
    expect(run(null)).toEqual([]);
  });
});

// ============================================================================
// Resource picker notice: models the browsing level hides, including the ones the
// row-level check lets through but whose every image is above the viewer's level.
// `hiddenCount` (what feeds read) must not change.
// ============================================================================
describe('useApplyHiddenPreferences — hiddenByBrowsingLevel', () => {
  const hiddenFor = (models: Parameters<typeof runModels>[0]) => {
    const { result, unmount } = renderHook(() =>
      useApplyHiddenPreferences({ type: 'models', data: models })
    );
    const out = {
      hiddenByBrowsingLevel: result.current.hiddenByBrowsingLevel,
      hiddenByPreferences: result.current.hiddenByPreferences,
      hiddenCount: result.current.hiddenCount,
    };
    unmount();
    return out;
  };

  it('counts a model whose only images are above the level, without touching hiddenCount', () => {
    const out = hiddenFor([makeModel('keep'), makeModel('drop')]);

    expect(out.hiddenByBrowsingLevel).toBe(1);
    expect(out.hiddenCount).toBe(0);
    expect(out.hiddenByPreferences).toBe(0);
  });

  it('counts a model the row-level check hides, once, and keeps it in hiddenCount', () => {
    const rowHidden = { ...makeModel('keep'), nsfwLevel: 4 };

    const out = hiddenFor([makeModel('keep'), rowHidden]);

    expect(out.hiddenByBrowsingLevel).toBe(1);
    expect(out.hiddenCount).toBe(1);
    expect(out.hiddenByPreferences).toBe(0);
  });

  it('is zero when nothing is hidden', () => {
    const out = hiddenFor([makeModel('keep'), makeModel('keep')]);

    expect(out.hiddenByBrowsingLevel).toBe(0);
    expect(out.hiddenByPreferences).toBe(0);
  });

  it('does not count an imageless model as level-hidden', () => {
    const imageless = { ...makeModel('keep'), images: [] };

    const out = hiddenFor([imageless]);

    expect(out.hiddenByBrowsingLevel).toBe(0);
  });
});
