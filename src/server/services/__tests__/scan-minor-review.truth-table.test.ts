import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type * as Audit from '~/utils/metadata/audit';
import type * as Blocklist from '~/server/services/blocklist.service';
import type * as ImageService from '~/server/services/image.service';
import type * as Flipt from '~/server/flipt/client';
import { NsfwLevel } from '~/server/common/enums';
import { auditPostImageMeta } from '~/utils/metadata/audit';
import { explicitMinorTagIds, minorRelatedTagIds } from '@civitai/shared';
import { styleTags, tagsNeedingReview } from '~/libs/tags';
import {
  scanTagsNeedMinorReview,
  type ScanFrameFlags,
  type ScanReviewFlag,
} from '~/server/utils/tag-rules';
import { TagSource } from '~/shared/utils/prisma/enums';

/**
 * RESTRICT site of the minor content rule: which scanned images the scan sends to the minor review
 * queue. The first blocks pin the rule as it stood before the gates shared it; the signal list
 * routing below R follows civitai/civitai#11100.
 */

vi.mock('~/utils/metadata/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof Audit>()),
  auditPostImageMeta: vi.fn(() => ({ success: true })),
  includesInappropriate: vi.fn(() => false),
  includesPoi: vi.fn(() => false),
}));
const reviewTagList = vi.hoisted(() => ({ read: async (): Promise<string[]> => [] }));
vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof Blocklist>()),
  stripBenignPhrases: vi.fn(async (text: string) => text),
  getBlocklistData: vi.fn(() => reviewTagList.read()),
}));
const ageVerdictFlag = vi.hoisted(() => ({ on: false }));
const realisticFlagReview = vi.hoisted(() => ({ on: false }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof Flipt>();
  return {
    ...actual,
    isFlipt: vi.fn(async (key: string) => {
      if (key === actual.FLIPT_FEATURE_FLAGS.SCAN_REALISTIC_FLAG_REVIEW)
        return realisticFlagReview.on;
      if (key !== actual.FLIPT_FEATURE_FLAGS.SCAN_AGE_VERDICT) return false;
      return ageVerdictFlag.on;
    }),
  };
});
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getImagesModRules: vi.fn(async () => []),
}));
vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

import { resolveScanOutcome, type ScanImage } from '../image-scan-pipeline';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

const image = {
  id: 1,
  userId: 2,
  createdAt: new Date('2025-12-01T00:00:00.000Z'),
  scannedAt: new Date('2026-01-01T00:00:00.000Z'),
  type: 'image',
  meta: {},
  metadata: {},
  postId: null,
  nsfwLevelLocked: false,
  nsfwLevel: 0,
  ingestion: 'Pending',
} as unknown as ScanImage;

const scan = {
  tags: [] as { name: string; nsfwLevel: number; source?: TagSource; id?: number }[],
  associatedMinor: false,
  /** A moderator's not-a-minor ruling stands on the image. */
  ruledClear: false,
  /** A collection judge's minimum rating. */
  judgeFloor: 0,
};

const ageFrame = (state: string, minor = false, child = false) => ({
  state,
  skipReason: null,
  minor,
  child,
  personCount: state === 'ran' ? 1 : 0,
});

beforeEach(() => {
  vi.clearAllMocks();
  reviewTagList.read = async () => [];
  ageVerdictFlag.on = false;
  realisticFlagReview.on = false;
  scan.ruledClear = false;
  scan.judgeFloor = 0;
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation((async (strings: TemplateStringsArray) => {
    const text = strings.join('');
    if (text.includes('TagsOnImageDetails'))
      return scan.tags.map((tag, i) => ({ id: 10 + i, type: 'Label', confidence: 90, ...tag }));
    if (text.includes('is_new_user')) return [{ isNewUser: false }];
    if (text.includes('"judgeFloor"')) return [{ judgeFloor: scan.judgeFloor }];
    if (text.includes(' AS stands')) return [{ stands: scan.ruledClear }];
    return [{ poi: false, minor: scan.associatedMinor, hasResource: scan.associatedMinor }];
  }) as never);
});

async function minorReview(stored: Partial<ScanImage> = {}) {
  const outcome = await resolveScanOutcome({ image: { ...image, ...stored }, workflowId: 'wf' });
  return outcome.audit?.minorReview;
}

const { PG, PG13, R, X, XXX } = NsfwLevel;
const RATINGS: [number, boolean][] = [
  // An unrated scan keeps its earlier routing: the rule's unrated arm does not reach this queue yet.
  [0, false],
  [PG, false],
  [PG13, false],
  [R, true],
  [X, true],
  [XXX, true],
];

describe('the scan sends an image to minor review', () => {
  it.each(RATINGS)(
    'resource arm: rating %s routes per the minor rule (%s)',
    async (nsfwLevel, expected) => {
      scan.tags = [{ name: 'scene', nsfwLevel }];
      scan.associatedMinor = true;
      expect(await minorReview()).toBe(expected);
    }
  );

  it.each(RATINGS)(
    'tag arm: rating %s routes per the minor rule (%s)',
    async (nsfwLevel, expected) => {
      scan.tags = [
        { name: tagsNeedingReview[0], nsfwLevel },
        { name: styleTags[0], nsfwLevel },
      ];
      scan.associatedMinor = false;
      expect(await minorReview()).toBe(expected);
    }
  );

  it.each(RATINGS)('no minor signal: rating %s is never routed', async (nsfwLevel) => {
    scan.tags = [{ name: 'scene', nsfwLevel }];
    scan.associatedMinor = false;
    expect(await minorReview()).toBe(false);
  });
});

describe('minor routing does not depend on a locked rating', () => {
  it.each([
    ['locked with no rating', { nsfwLevelLocked: true, nsfwLevel: 0 }],
    ['locked at PG', { nsfwLevelLocked: true, nsfwLevel: PG }],
  ])('routes an X scan with a minor signal when the image is %s', async (_, stored) => {
    scan.tags = [{ name: 'scene', nsfwLevel: X }];
    scan.associatedMinor = true;
    expect(await minorReview(stored as Partial<ScanImage>)).toBe(true);
  });
});

describe('the count of what a scan newly sets after a moderator review', () => {
  // The minor column the outcome write sets, read from its parameters.
  function writtenMinor() {
    const call = vi
      .mocked(dbMock.dbWrite.$executeRaw)
      .mock.calls.find(([strings]) =>
        (strings as TemplateStringsArray).join('').includes('"minor" = ')
      );
    if (!call) return undefined;
    const [strings, ...values] = call as unknown as [TemplateStringsArray, ...unknown[]];
    return values[strings.findIndex((s) => s.includes('"minor" = '))];
  }
  const lines = () =>
    loggingMock.logToAxiom.mock.calls
      .map(([line]) => line as { name: string; payload?: Record<string, unknown> })
      .filter((line) => line.name === 'scan-outcome-after-review');
  // The line is written after the outcome resolves, off the scan's path.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const reviewed = (yes: boolean) =>
    vi.mocked(dbMock.dbRead.$queryRaw).mockResolvedValue([{ reviewed: yes }] as never);

  beforeEach(() => {
    loggingMock.logToAxiom.mockClear();
    scan.tags = [{ name: 'scene', nsfwLevel: NsfwLevel.R }];
    scan.associatedMinor = true;
  });

  it('logs a reviewed image the scan newly marks minor, and the minor write lands', async () => {
    reviewed(true);
    await resolveScanOutcome({ image: { ...image, minor: false }, workflowId: 'wf' });
    await settle();
    expect(lines()).toEqual([
      {
        name: 'scan-outcome-after-review',
        type: 'info',
        payload: {
          priorReview: true,
          sampled: false,
          newlyBlocked: false,
          newlyMinor: true,
          newlyPoi: false,
          newlyNeedsReview: expect.any(Boolean),
        },
      },
    ]);
    expect(writtenMinor()).toBe(true);
  });

  it.each([
    ['review', true],
    ['reviewOwnerDeleted', true],
    ['liftRuleBlocked', true],
    ['resolveAppeal', false],
  ])('an earlier %s activity counts as a review: %s', async (activity, counts) => {
    vi.mocked(dbMock.dbRead.$queryRaw).mockImplementation((async (
      _strings: TemplateStringsArray,
      ...values: unknown[]
    ) => [{ reviewed: values.flat().includes(activity) }]) as never);
    await resolveScanOutcome({ image: { ...image, minor: false }, workflowId: 'wf' });
    await settle();
    expect(lines().map((line) => line.payload?.priorReview)).toEqual(counts ? [true] : []);
  });

  it('does not count a minor flag the image already had', async () => {
    reviewed(true);
    await resolveScanOutcome({ image: { ...image, minor: true }, workflowId: 'wf' });
    await settle();
    expect(lines()).toHaveLength(1);
    expect(lines()[0].payload).toMatchObject({ newlyMinor: false });
  });

  it('logs nothing for an unreviewed image outside the sample', async () => {
    reviewed(false);
    await resolveScanOutcome({ image: { ...image, id: 7 }, workflowId: 'wf' });
    await settle();
    expect(lines()).toEqual([]);
  });

  it('logs a sampled unreviewed image, flagged as sampled', async () => {
    reviewed(false);
    await resolveScanOutcome({ image: { ...image, id: 300 }, workflowId: 'wf' });
    await settle();
    expect(lines()).toHaveLength(1);
    expect(lines()[0].payload).toMatchObject({ priorReview: false, sampled: true });
  });

  it('logs nothing when the review lookup fails, and lets no rejection escape', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.mocked(dbMock.dbRead.$queryRaw).mockRejectedValue(new Error('replica down'));
    await resolveScanOutcome({ image: { ...image, minor: false }, workflowId: 'wf' });
    await settle();
    await settle();
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    await settle();
    expect(writtenMinor()).toBe(true);
    expect(lines()).toEqual([]);
  });

  it('does not credit the scan with a CSAM block that landed on the row during the scan', async () => {
    reviewed(true);
    scan.associatedMinor = false;
    const base = vi.mocked(dbMock.dbWrite.$queryRaw).getMockImplementation() as unknown as (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => Promise<unknown>;
    vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation(((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) =>
      strings.join('').includes('SELECT "blockedFor" FROM "Image"')
        ? Promise.resolve([{ blockedFor: 'CSAM' }])
        : base(strings, ...values)) as never);
    await resolveScanOutcome({
      image: { ...image, ingestion: 'Scanned' },
      workflowId: 'wf',
    } as never);
    await settle();
    expect(lines()).toHaveLength(1);
    expect(lines()[0].payload).toMatchObject({ priorReview: true, newlyBlocked: false });
  });

  it('does not hold the outcome for a slow review lookup', async () => {
    vi.mocked(dbMock.dbRead.$queryRaw).mockReturnValue(new Promise(() => undefined) as never);
    await resolveScanOutcome({ image: { ...image, minor: false }, workflowId: 'wf' });
    expect(writtenMinor()).toBe(true);
  });
});

describe('below R, a minor tag routes to review on the tagger signal list', () => {
  const SIGNAL = 'listed signal';
  const tagged = (name: string, nsfwLevel: number, source: TagSource = TagSource.WD14) => ({
    name,
    nsfwLevel,
    source,
  });
  const child = (nsfwLevel: number) => tagged(tagsNeedingReview[0], nsfwLevel);

  beforeEach(() => {
    scan.associatedMinor = false;
    reviewTagList.read = async () => [SIGNAL];
  });

  it.each([PG, PG13])('rating %s, minor tag with no listed signal: not reviewed', async (level) => {
    scan.tags = [child(level), tagged('scene', level)];
    const outcome = await resolveScanOutcome({ image, workflowId: 'wf' });
    expect(outcome.audit?.minorReview).toBe(false);
    expect(outcome.audit?.minor).toBe(true);
  });

  it.each([PG, PG13])('rating %s, minor tag with a listed signal: reviewed', async (level) => {
    scan.tags = [child(level), tagged(SIGNAL, level)];
    expect(await minorReview()).toBe(true);
  });

  it('a list entry matches whatever its case or underscores', async () => {
    reviewTagList.read = async () => ['Listed_Signal'];
    scan.tags = [child(PG), tagged(SIGNAL, PG)];
    expect(await minorReview()).toBe(true);
  });

  it('a listed signal outranks a style tag', async () => {
    scan.tags = [child(PG), tagged(styleTags[0], PG), tagged(SIGNAL, PG)];
    expect(await minorReview()).toBe(true);
  });

  it('an adult tag keeps a listed signal out of review', async () => {
    scan.tags = [child(PG), tagged(SIGNAL, PG), tagged('adult', PG)];
    expect(await minorReview()).toBe(false);
  });

  it('a listed signal from the prompt alone does not count', () => {
    expect(
      scanTagsNeedMinorReview({
        imageTags: [{ name: tagsNeedingReview[0], source: TagSource.WD14 }],
        promptTags: [{ name: SIGNAL, source: TagSource.Computed }],
        checkedLevel: PG,
        signalTags: [SIGNAL],
      })
    ).toBe(false);
  });

  it.each([R, X])('rating %s, minor tag with no listed signal: reviewed', async (level) => {
    scan.tags = [child(level), tagged('scene', level)];
    expect(await minorReview()).toBe(true);
  });

  describe('keeps the earlier routing (reviewed unless styled) when signals cannot be read', () => {
    it('the list is empty', async () => {
      reviewTagList.read = async () => [];
      scan.tags = [child(PG), tagged('scene', PG)];
      expect(await minorReview()).toBe(true);
    });

    it('the list cannot be read', async () => {
      reviewTagList.read = async () => {
        throw new Error('db down');
      };
      scan.tags = [child(PG), tagged('scene', PG)];
      expect(await minorReview()).toBe(true);
    });

    it('the scan has no image tagger output', async () => {
      scan.tags = [
        tagged(tagsNeedingReview[0], PG, TagSource.Computed),
        tagged('pg', PG, TagSource.SpineRating),
      ];
      expect(await minorReview()).toBe(true);
    });

    it('the scan is unrated', async () => {
      scan.tags = [child(0), tagged('scene', 0)];
      expect(await minorReview()).toBe(true);
    });

    it('a style tag still exempts on the earlier routing', async () => {
      reviewTagList.read = async () => [];
      scan.tags = [child(PG), tagged(styleTags[0], PG)];
      expect(await minorReview()).toBe(false);
    });

    it('the minor tag came only from the prompt', () => {
      type Tag = { name: string; source: TagSource };
      const scene: Tag = { name: 'scene', source: TagSource.WD14 };
      const minorTag: Tag = { name: tagsNeedingReview[0], source: TagSource.Computed };
      const route = (imageTags: Tag[], promptTags: Tag[]) =>
        scanTagsNeedMinorReview({ imageTags, promptTags, checkedLevel: PG, signalTags: [SIGNAL] });
      expect(route([scene], [minorTag])).toBe(true);
      expect(route([scene, minorTag], [])).toBe(false);
    });
  });
});

// Golden: the scan's minor outputs with both scan-review flags off, which no verdict or flag the scan
// carries may change. To change the off path on purpose, write `results` over the fixture once and say why
// in the PR; never hand-edit it.
describe('with both scan-review flags off, the scan decides as before', () => {
  const GOLDEN = path.join(__dirname, '__fixtures__', 'scan-minor-decision.golden.json');
  const SIGNAL = 'listed signal';
  const EXPLICIT_ONLY_ID = 124418;
  const tagSets: { name: string; nsfwLevel?: number; source?: TagSource; id?: number }[][] = [
    [],
    [{ name: 'scene' }],
    [{ name: tagsNeedingReview[0] }],
    [{ name: tagsNeedingReview[0] }, { name: styleTags[0] }],
    [{ name: tagsNeedingReview[0] }, { name: SIGNAL, source: TagSource.WD14 }],
    [{ name: tagsNeedingReview[0] }, { name: 'adult' }],
    [{ name: 'scene' }, { name: 'explicit-only', id: EXPLICIT_ONLY_ID }],
  ];
  const frame = ageFrame;
  const verdicts = [
    undefined,
    [frame('ran', true)],
    [frame('ran', false, true)],
    [frame('ran')],
    [frame('unknown')],
    [frame('no-person')],
    [frame('ran'), frame('ran', true)],
  ];

  it('matches the recorded outputs for every fixture', async () => {
    const results: Record<string, unknown> = {};
    for (const [t, tags] of tagSets.entries())
      for (const level of [0, PG, PG13, R, X, XXX])
        for (const associated of [false, true])
          for (const signals of [[], [SIGNAL]])
            for (const [v, ageFrames] of verdicts.entries())
              for (const type of ['image', 'video']) {
                scan.tags = tags.map((tag) => ({ nsfwLevel: level, ...tag }));
                scan.associatedMinor = associated;
                reviewTagList.read = async () => signals;
                const outcome = await resolveScanOutcome({
                  image: { ...image, type } as ScanImage,
                  workflowId: 'wf',
                  ageFrames,
                  flagFrames: [{ flags: ['csam', 'minor', 'child'], realistic: true }],
                } as Parameters<typeof resolveScanOutcome>[0]);
                const a = outcome.audit;
                results[`t${t}|L${level}|r${+associated}|s${signals.length}|v${v}|${type}`] = [
                  a?.minor,
                  a?.minorReview,
                  outcome.reviewKey,
                  a?.nsfwLevel,
                ];
              }
    expect(results).toEqual(JSON.parse(fs.readFileSync(GOLDEN, 'utf8')));
  });
});

describe('with the age-verdict flag on, the age classifier decides', () => {
  const EXPLICIT_ONLY = { name: 'explicit-only', id: 124418 };
  const MINOR_TAG = tagsNeedingReview[0];

  async function decide({
    tags,
    ageFrames,
    type = 'image',
    stored = {},
    prompt,
  }: {
    tags: { name: string; nsfwLevel: number; id?: number }[];
    ageFrames?: ReturnType<typeof ageFrame>[];
    type?: string;
    stored?: Partial<ScanImage>;
    prompt?: string;
  }) {
    scan.tags = tags;
    const outcome = await resolveScanOutcome({
      image: { ...image, type, ...stored } as ScanImage,
      workflowId: 'wf',
      ageFrames,
      prompt,
    } as Parameters<typeof resolveScanOutcome>[0]);
    return {
      minor: outcome.audit?.minor,
      reviewKey: outcome.reviewKey,
      blockedFor: outcome.blockedFor,
      route: outcome.audit?.minorDecision?.record.route,
      source: outcome.audit?.minorDecision?.record.source,
      explicit: outcome.audit?.minorDecision?.explicit,
    };
  }
  const rulingLookups = () =>
    vi
      .mocked(dbMock.dbWrite.$queryRaw)
      .mock.calls.filter(([strings]) =>
        (strings as TemplateStringsArray).join('').includes(' AS stands')
      );

  beforeEach(() => {
    ageVerdictFlag.on = true;
    scan.associatedMinor = false;
  });

  it('a model hit flags an image with no minor tag and sends it to minor review at R', async () => {
    expect(
      await decide({ tags: [{ name: 'scene', nsfwLevel: R }], ageFrames: [ageFrame('ran', true)] })
    ).toMatchObject({ minor: true, reviewKey: 'minor' });
    expect(
      await decide({
        tags: [{ name: 'scene', nsfwLevel: R }],
        ageFrames: [ageFrame('ran', false, true)],
      })
    ).toMatchObject({ minor: true, reviewKey: 'minor' });
  });

  it('below R, routes a model hit by media type', async () => {
    const tags = [{ name: 'scene', nsfwLevel: PG13 }];
    expect(await decide({ tags, ageFrames: [ageFrame('ran', true)] })).toMatchObject({
      minor: true,
      reviewKey: null,
    });
    expect(
      await decide({ tags, ageFrames: [ageFrame('ran'), ageFrame('ran', true)], type: 'video' })
    ).toMatchObject({ minor: true, reviewKey: 'minor' });
  });

  it('a completed verdict decides over the tag rule', async () => {
    expect(
      await decide({ tags: [{ name: MINOR_TAG, nsfwLevel: R }], ageFrames: [ageFrame('ran')] })
    ).toMatchObject({ minor: false, reviewKey: null });
  });

  it.each([
    ['an unknown verdict', [ageFrame('unknown')]],
    ['no verdict', undefined],
    ['one unknown frame among clear ones', [ageFrame('ran'), ageFrame('unknown')]],
  ])('the tag rule decides on %s', async (_, ageFrames) => {
    expect(await decide({ tags: [{ name: MINOR_TAG, nsfwLevel: R }], ageFrames })).toMatchObject({
      minor: true,
      reviewKey: 'minor',
    });
  });

  it('below R, an unknown verdict keeps the tag rule review from the signal list', async () => {
    reviewTagList.read = async () => ['listed signal'];
    const tags = [
      { name: MINOR_TAG, nsfwLevel: PG13 },
      { name: 'listed signal', nsfwLevel: PG13 },
    ];
    expect(await decide({ tags, ageFrames: [ageFrame('unknown')] })).toMatchObject({
      minor: true,
      reviewKey: 'minor',
    });
  });

  it('a verdict of no person counts as a verdict, not as unknown', async () => {
    expect(
      await decide({
        tags: [{ name: MINOR_TAG, nsfwLevel: R }],
        ageFrames: [ageFrame('no-person')],
      })
    ).toMatchObject({ minor: false, reviewKey: null });
  });

  it.each([
    ['md_r1', 'md_s1', [{ name: 'scene', nsfwLevel: R }], [ageFrame('ran', true)]],
    ['md_r2', 'md_s1', [{ name: 'scene', nsfwLevel: PG13 }], [ageFrame('ran', true)]],
    ['md_r1', 'md_s2', [{ ...EXPLICIT_ONLY, nsfwLevel: R }], [ageFrame('ran')]],
    ['md_r1', 'md_s3', [{ name: MINOR_TAG, nsfwLevel: R }], [ageFrame('unknown')]],
    ['md_r0', 'md_s0', [{ name: MINOR_TAG, nsfwLevel: R }], [ageFrame('ran')]],
  ])('records route %s and source %s', async (route, source, tags, ageFrames) => {
    expect(await decide({ tags, ageFrames })).toMatchObject({ route, source });
  });

  it('records route md_r3 under a standing ruling', async () => {
    scan.ruledClear = true;
    expect(
      await decide({ tags: [{ name: 'scene', nsfwLevel: R }], ageFrames: [ageFrame('ran', true)] })
    ).toMatchObject({ route: 'md_r3' });
  });

  it('records where an explicit hit came from, and whether only new ids hit', async () => {
    expect(
      await decide({ tags: [{ ...EXPLICIT_ONLY, nsfwLevel: R }], ageFrames: [ageFrame('ran')] })
    ).toMatchObject({ explicit: { stored: true, prompt: false, newOnly: true } });
    expect(
      await decide({
        tags: [{ name: 'oppai loli', id: 163790, nsfwLevel: R }],
        ageFrames: [ageFrame('ran')],
      })
    ).toMatchObject({ explicit: { stored: true, prompt: false, newOnly: false } });
    expect(
      await decide({
        tags: [
          { ...EXPLICIT_ONLY, nsfwLevel: R },
          { name: 'oppai loli', id: 163790, nsfwLevel: R },
        ],
        ageFrames: [ageFrame('ran')],
      })
    ).toMatchObject({ explicit: { newOnly: false } });
    expect(
      (await decide({ tags: [{ name: MINOR_TAG, nsfwLevel: R }], ageFrames: [ageFrame('ran')] }))
        .explicit
    ).toBeUndefined();
  });

  it('an explicit tag flags the image whatever the verdict', async () => {
    expect(
      await decide({ tags: [{ ...EXPLICIT_ONLY, nsfwLevel: R }], ageFrames: [ageFrame('ran')] })
    ).toMatchObject({ minor: true, reviewKey: 'minor' });
  });

  // PR #12002: a moderator's not-a-minor ruling stands until a kept ruling or the owner's flag.
  it.each([
    ['a model hit', [{ name: 'scene', nsfwLevel: R }], [ageFrame('ran', true)]],
    ['an explicit tag', [{ ...EXPLICIT_ONLY, nsfwLevel: R }], [ageFrame('ran')]],
    ['the tag fallback', [{ name: MINOR_TAG, nsfwLevel: R }], [ageFrame('unknown')]],
  ])("a moderator's standing not-a-minor ruling wins over %s", async (_, tags, ageFrames) => {
    scan.ruledClear = true;
    expect(await decide({ tags, ageFrames })).toMatchObject({ minor: false, reviewKey: null });
  });

  describe('a standing not-a-minor ruling shields nothing else the scan checks', () => {
    beforeEach(() => {
      scan.ruledClear = true;
    });

    it('a minor resource still flags the image and sends it to review', async () => {
      scan.associatedMinor = true;
      expect(
        await decide({ tags: [{ name: 'scene', nsfwLevel: R }], ageFrames: [ageFrame('ran')] })
      ).toMatchObject({ minor: true, reviewKey: 'minor' });
    });

    it('a stored csam review key stays', async () => {
      expect(
        await decide({
          tags: [{ name: 'scene', nsfwLevel: R }],
          ageFrames: [ageFrame('ran', true)],
          stored: { needsReview: 'csam' } as Partial<ScanImage>,
        })
      ).toMatchObject({ minor: false, reviewKey: 'csam' });
    });

    it('a prompt that fails the audit still blocks the image', async () => {
      vi.mocked(auditPostImageMeta).mockReturnValueOnce({
        success: false,
        blockedFor: ['listed'],
      } as never);
      expect(
        await decide({
          tags: [{ name: 'scene', nsfwLevel: X }],
          ageFrames: [ageFrame('ran', true)],
          prompt: 'a prompt',
        })
      ).toMatchObject({ minor: false, blockedFor: 'listed' });
    });
  });

  it('with the flag off, the ruling is never looked up', async () => {
    ageVerdictFlag.on = false;
    scan.ruledClear = true;
    await decide({ tags: [{ name: MINOR_TAG, nsfwLevel: R }], ageFrames: [ageFrame('ran')] });
    expect(rulingLookups()).toEqual([]);
    ageVerdictFlag.on = true;
    await decide({ tags: [{ name: MINOR_TAG, nsfwLevel: R }], ageFrames: [ageFrame('ran')] });
    expect(rulingLookups()).toHaveLength(1);
  });
});

// The rule and its scope: civitai/civitai#13036.
describe('with the realistic-flag review on', () => {
  const MINOR_TAG = tagsNeedingReview[0];
  const flagged = (flags: ScanReviewFlag[], realistic: boolean | null = true): ScanFrameFlags => ({
    flags,
    realistic,
  });

  async function decide({
    level = X,
    flagFrames,
    tags = [{ name: 'scene', nsfwLevel: level }],
    ageFrames,
    ...rest
  }: {
    level?: number;
    flagFrames?: ScanFrameFlags[];
    tags?: { name: string; nsfwLevel: number }[];
    ageFrames?: ReturnType<typeof ageFrame>[];
    type?: string;
    prompt?: string;
    stored?: Partial<ScanImage>;
  }) {
    scan.tags = tags;
    const outcome = await resolveScanOutcome({
      image: { ...image, type: rest.type ?? 'image', ...rest.stored } as ScanImage,
      workflowId: 'wf',
      prompt: rest.prompt,
      ageFrames,
      flagFrames,
    } as Parameters<typeof resolveScanOutcome>[0]);
    return {
      minor: outcome.audit?.minor,
      reviewKey: outcome.reviewKey,
      blockedFor: outcome.audit?.blockedFor,
      level: outcome.audit?.nsfwLevel,
      checkedLevel: outcome.audit?.checkedLevel,
      recorded: outcome.audit?.minorDecision?.realisticFlags,
    };
  }

  beforeEach(() => {
    realisticFlagReview.on = true;
    scan.associatedMinor = false;
  });

  it.each<ScanReviewFlag>(['csam', 'minor', 'child'])(
    'the %s flag alone sends a realistic image to review, and changes nothing else on it',
    async (flag) => {
      for (const level of [X, XXX])
        expect(await decide({ level, flagFrames: [flagged([flag])] })).toEqual({
          minor: false,
          reviewKey: 'minor',
          blockedFor: undefined,
          level,
          checkedLevel: level,
          recorded: { flags: [flag], applied: true },
        });
    }
  );

  it.each([
    ['no flag', { flagFrames: [flagged([])] }],
    [
      'an image that is not realistic',
      { flagFrames: [flagged(['csam', 'minor', 'child'], false)] },
    ],
    ['a rating of R', { level: R, flagFrames: [flagged(['csam', 'minor', 'child'])] }],
    ['no rating', { level: 0, flagFrames: [flagged(['csam', 'minor', 'child'])] }],
    ['no scan flags at all', {}],
  ])('does not act on %s', async (_, input) => {
    expect(await decide(input)).toMatchObject({ reviewKey: null, recorded: undefined });
  });

  it('records, but does not send, a flagged image with no realism reading', async () => {
    expect(await decide({ flagFrames: [flagged(['minor'], null)] })).toMatchObject({
      reviewKey: null,
      recorded: { flags: [], applied: false },
    });
  });

  it("a prompt's keywords do not raise the rating it reads", async () => {
    onTestFinished(() => void vi.mocked(dbMock.dbWrite.tag.findMany).mockReset());
    vi.mocked(dbMock.dbWrite.tag.findMany).mockImplementation((async ({
      where,
    }: {
      where: { name: { in: string[] } };
    }) =>
      where.name.in.map((name, i) => ({
        id: 900 + i,
        name,
        nsfwLevel: X,
        type: 'Label',
      }))) as never);
    expect(
      await decide({
        level: PG,
        flagFrames: [flagged(['minor'])],
        prompt: 'nude, sex, penis, vaginal',
      })
    ).toMatchObject({ checkedLevel: X, level: PG, reviewKey: null, recorded: undefined });
  });

  it("reads a collection judge's minimum as the rating", async () => {
    scan.judgeFloor = X;
    expect(await decide({ level: PG, flagFrames: [flagged(['minor'])] })).toMatchObject({
      reviewKey: 'minor',
    });
  });

  it.each([
    [R, X, 'minor'],
    [X, R, null],
  ])(
    'scanned %s but locked at %s, it reads the locked rating',
    async (level, locked, reviewKey) => {
      expect(
        await decide({
          level,
          flagFrames: [flagged(['minor'])],
          stored: { nsfwLevel: locked, nsfwLevelLocked: true },
        })
      ).toMatchObject({ reviewKey });
    }
  );

  it('on a video, the flag and the realism reading must come from the same frame', async () => {
    expect(
      await decide({ type: 'video', flagFrames: [flagged([]), flagged(['child'])] })
    ).toMatchObject({ reviewKey: 'minor' });
    expect(
      await decide({ type: 'video', flagFrames: [flagged([]), flagged(['child'], false)] })
    ).toMatchObject({ reviewKey: null });
  });

  it('keeps every review the tag rule asks for', async () => {
    const tags = [{ name: MINOR_TAG, nsfwLevel: R }];
    for (const flagFrames of [undefined, [flagged([])], [flagged(['minor'], false)]])
      expect(await decide({ tags, flagFrames })).toMatchObject({ minor: true, reviewKey: 'minor' });
  });

  it('adds to the age-verdict flag when both are on', async () => {
    ageVerdictFlag.on = true;
    expect(
      await decide({ ageFrames: [ageFrame('ran')], flagFrames: [flagged(['csam'])] })
    ).toMatchObject({ minor: false, reviewKey: 'minor' });
  });

  it.each([false, true])(
    'a standing not-a-minor ruling stops it (age-verdict flag on: %s)',
    async (ageVerdictOn) => {
      ageVerdictFlag.on = ageVerdictOn;
      scan.ruledClear = true;
      expect(
        await decide({ ageFrames: [ageFrame('ran')], flagFrames: [flagged(['minor'])] })
      ).toMatchObject({ reviewKey: null, recorded: { flags: ['minor'], applied: false } });
    }
  );

  it('a stored csam review key stays', async () => {
    expect(
      await decide({
        flagFrames: [flagged(['minor'])],
        stored: { needsReview: 'csam' } as Partial<ScanImage>,
      })
    ).toMatchObject({ reviewKey: 'csam' });
  });

  it('off, it records what it would have sent and sends nothing', async () => {
    realisticFlagReview.on = false;
    expect(await decide({ flagFrames: [flagged(['minor'])] })).toMatchObject({
      reviewKey: null,
      recorded: { flags: ['minor'], applied: false },
    });
  });
});

it('a ruling never disables the explicit-only tags', () => {
  const sharedBefore = [114467, 6641];
  expect(
    explicitMinorTagIds.filter(
      (id) => !sharedBefore.includes(id) && minorRelatedTagIds.includes(id)
    )
  ).toEqual([]);
  expect(explicitMinorTagIds.length).toBeGreaterThan(sharedBefore.length);
});
