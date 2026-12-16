import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { imageMayLeaveSiteSql } from '~/server/common/image-visibility';
import type * as EngineRegistry from '~/server/games/daily-challenge/challenge-engine-registry';
import type * as ChallengeHelpers from '~/server/games/daily-challenge/challenge-helpers';
import type * as DailyChallengeUtils from '~/server/games/daily-challenge/daily-challenge.utils';
import type * as GenerativeContent from '~/server/games/daily-challenge/generative-content';
import type * as Flipt from '~/server/flipt/client';
import { ChallengeSource } from '~/shared/utils/prisma/enums';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

const {
  mockGenerateReview,
  mockWriteJudgeComment,
  mockGetActiveChallenges,
  mockSaveReviewState,
  mockRecordEntry,
  mockToggleReaction,
} = vi.hoisted(() => ({
  mockSaveReviewState: vi.fn(),
  mockGenerateReview: vi.fn(),
  mockWriteJudgeComment: vi.fn(),
  mockGetActiveChallenges: vi.fn(),
  mockRecordEntry: vi.fn(),
  mockToggleReaction: vi.fn(),
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof Flipt>()),
  isFlipt: vi.fn().mockResolvedValue(true),
}));
vi.mock('~/server/games/daily-challenge/challenge-engine-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof EngineRegistry>()),
  resolveJudgingEngine: vi
    .fn()
    .mockResolvedValue({ key: 'absolute', recordEntry: mockRecordEntry }),
}));
vi.mock('~/server/games/daily-challenge/daily-challenge.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof DailyChallengeUtils>()),
  getActiveChallenges: mockGetActiveChallenges,
  getChallengeConfig: vi.fn().mockResolvedValue({
    judgedTagId: 11,
    reviewMeTagId: 12,
    reviewAmount: { min: 6, max: 12 },
    maxScoredPerUser: 5,
    defaultJudgeId: 1,
    defaultJudge: null,
  }),
  getJudgingConfig: vi.fn().mockResolvedValue({ judgeId: 1, userId: 999, prompts: {} }),
}));
vi.mock('~/server/games/daily-challenge/challenge-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof ChallengeHelpers>()),
  incrementOperationSpent: vi.fn().mockResolvedValue(undefined),
  saveReviewState: mockSaveReviewState,
}));
vi.mock('~/server/games/daily-challenge/challenge-rewards', () => ({
  distributeParticipationPrizes: vi.fn().mockResolvedValue([]),
  refundBannedEntrantReviews: vi.fn().mockResolvedValue([]),
  promoteChallengeEntries: vi.fn().mockResolvedValue(0),
}));
vi.mock('~/server/games/daily-challenge/generative-content', async (importOriginal) => ({
  ...(await importOriginal<typeof GenerativeContent>()),
  estimateBuzzCost: vi.fn().mockReturnValue(0),
  generateReview: mockGenerateReview,
}));
vi.mock('~/server/services/commentv3/comment-write.service', () => ({
  writeJudgeComment: mockWriteJudgeComment,
}));
vi.mock('~/server/services/reaction.service', () => ({
  toggleReaction: mockToggleReaction,
}));
vi.mock('~/server/services/notification.service', () => ({
  createNotification: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('~/server/events', () => ({
  eventEngine: { processEngagement: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('~/utils/logging', () => ({ createLogger: vi.fn(() => vi.fn()) }));

const actual = await vi.importActual<typeof GenerativeContent>(
  '~/server/games/daily-challenge/generative-content'
);
const {
  reviewEntries,
  settlePendingReview,
  MAX_PENDING_REVIEW_ATTEMPTS,
  MAX_OWED_REVIEWS_PER_TICK,
} = await import('~/server/jobs/daily-challenge-processing');

const entry = (imageId: number) => ({
  imageId,
  userId: imageId * 10,
  username: `user${imageId}`,
  url: `uuid-${imageId}`,
  width: 1024,
  height: 1024,
  nsfwLevel: 1,
});
const review = { score: { theme: 8 }, summary: 's', comment: 'nice', reaction: 'Like' };

/**
 * One review tick. `rows` answers the job's dbWrite reads by the table or clause each one names,
 * so a new read elsewhere in the tick does not shift what these cases are fed.
 */
function tick({
  pendingReview,
  sampled = [],
  pending = [],
  mayLeaveSite = () => true,
}: {
  pendingReview?: Record<string, number>;
  sampled?: ReturnType<typeof entry>[];
  pending?: (ReturnType<typeof entry> & { mayLeaveSite?: boolean })[];
  /** The primary's answer when the job checks an image again before a send; nth counts from 1. */
  mayLeaveSite?: (imageId: number, nth: number) => boolean;
}) {
  const checks = new Map<number, number>();
  mockGetActiveChallenges.mockResolvedValue([
    { challengeId: 1, collectionId: 100, date: new Date(), theme: 't', modelVersionIds: [] },
  ]);
  vi.mocked(dbMock.dbRead.$queryRaw).mockImplementation((async (strings: string[]) => {
    const sql = strings.join('?');
    if (sql.includes('"judgingEngine"'))
      return [
        {
          allowedNsfwLevel: 1,
          judgeId: null,
          metadata: pendingReview ? { pendingReview } : null,
          source: ChallengeSource.System,
          entryFee: 0,
          prizeMode: 'Fixed',
        },
      ];
    return [];
  }) as never);
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation((async (
    strings: string[] | { strings: string[]; values: unknown[] },
    ...templateValues: unknown[]
  ) => {
    // The job's own reads are tagged templates; the image check passes a built Prisma.Sql.
    const values = Array.isArray(strings) ? templateValues : strings.values;
    const sql = (Array.isArray(strings) ? strings : strings.strings).join('?');
    if (sql.includes('"imageId" = ANY('))
      return pending.map((row) => ({ mayLeaveSite: true, ...row }));
    if (sql.includes('SELECT i.id FROM "Image" i')) {
      const [ids] = values as [number[]];
      return ids.flatMap((id) => {
        const nth = (checks.get(id) ?? 0) + 1;
        checks.set(id, nth);
        return mayLeaveSite(id, nth) ? [{ id }] : [];
      });
    }
    if (sql.includes('ci."tagId" IS NULL')) return sampled;
    if (sql.includes('AS "exists"')) return [{ exists: false }];
    return [];
  }) as never);
}

/** What the tick settled on Challenge.metadata: removed keys and the retry object. */
function metadataWrite() {
  expect(mockSaveReviewState).toHaveBeenCalledTimes(1);
  const { resolved, retry } = mockSaveReviewState.mock.calls[0][0];
  return { resolved, retry };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockWriteJudgeComment.mockResolvedValue(undefined);
  mockToggleReaction.mockResolvedValue('created');
});

describe('reviewEntries — owed reviews', () => {
  it('reviews an owed entry the sampling did not pick, then clears it', async () => {
    tick({ pendingReview: { '7': 0 }, pending: [entry(7)] });
    mockGenerateReview.mockResolvedValue(review);

    await reviewEntries();

    expect(mockWriteJudgeComment).toHaveBeenCalledWith(expect.objectContaining({ imageId: 7 }));
    expect(metadataWrite()).toEqual({ resolved: ['7'], retry: {} });
  });

  it('reviews an entry that is both sampled and owed once', async () => {
    tick({ pendingReview: { '7': 0 }, sampled: [entry(7)], pending: [entry(7)] });
    mockGenerateReview.mockResolvedValue(review);

    await reviewEntries();

    expect(mockGenerateReview).toHaveBeenCalledTimes(1);
    expect(metadataWrite()).toEqual({ resolved: ['7'], retry: {} });
  });

  it('draws a bounded number of owed entries per tick and keeps the rest owed', async () => {
    const owed = Array.from({ length: MAX_OWED_REVIEWS_PER_TICK + 2 }, (_, i) => entry(i + 1));
    tick({
      pendingReview: Object.fromEntries(owed.map((e) => [e.imageId, 1])),
      pending: owed,
    });
    mockGenerateReview.mockResolvedValue(review);

    await reviewEntries();

    expect(mockGenerateReview).toHaveBeenCalledTimes(MAX_OWED_REVIEWS_PER_TICK);
    const { resolved, retry } = metadataWrite();
    expect(resolved).toHaveLength(MAX_OWED_REVIEWS_PER_TICK);
    expect(Object.values(retry)).toEqual([1, 1]);
  });

  it('clears an owed entry that is no longer eligible, without reviewing it', async () => {
    tick({ pendingReview: { '7': 1 }, pending: [] });

    await reviewEntries();

    expect(mockGenerateReview).not.toHaveBeenCalled();
    expect(metadataWrite()).toEqual({ resolved: ['7'], retry: {} });
  });

  it('owes a review to a sampled entry whose review failed', async () => {
    tick({ sampled: [entry(1), entry(2)] });
    mockGenerateReview.mockImplementation(async ({ creator }: { creator: string }) => {
      if (creator === 'user2') throw new Error('bad image');
      return review;
    });

    await reviewEntries();

    expect(metadataWrite()).toEqual({ resolved: [], retry: { '2': 1 } });
  });

  it('does not use up attempts while every review fails', async () => {
    tick({ pendingReview: { '1': 2 }, sampled: [entry(2)], pending: [entry(1)] });
    mockGenerateReview.mockRejectedValue(new Error('provider down'));

    await reviewEntries();

    expect(metadataWrite()).toEqual({ resolved: [], retry: { '1': 2, '2': 0 } });
  });
});

describe('reviewEntries — an entrant who blocked the judge', () => {
  const dropped = () =>
    loggingMock.logToAxiom.mock.calls.filter(
      ([event]) => (event as { name?: string }).name === 'daily-challenge-review-dropped'
    );

  // That a block yields 'blocked' rather than a throw is pinned in judge-comment.test.ts; this pins
  // what the job does with it.
  it('treats a blocked comment as a finished review: scored, placed, no reaction', async () => {
    tick({ pendingReview: { '7': MAX_PENDING_REVIEW_ATTEMPTS - 1 }, pending: [entry(7)] });
    mockGenerateReview.mockResolvedValue(review);
    mockWriteJudgeComment.mockResolvedValue('blocked');

    await reviewEntries();

    expect(mockGenerateReview).toHaveBeenCalledTimes(1);
    const scored = vi
      .mocked(dbMock.dbWrite.$executeRaw)
      .mock.calls.filter(([strings]) => (strings as string[]).join('?').includes('note = '));
    expect(scored).toHaveLength(1);
    expect(mockToggleReaction).not.toHaveBeenCalled();
    expect(mockRecordEntry).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ imageId: 7 })
    );
    expect(metadataWrite()).toEqual({ resolved: ['7'], retry: {} });
    expect(dropped()).toEqual([]);
  });

  // Control for the case above: only the block is a success, every other comment failure retries.
  it('still retries, then drops, a review whose comment failed for another reason', async () => {
    tick({
      pendingReview: { '7': MAX_PENDING_REVIEW_ATTEMPTS - 1 },
      sampled: [entry(8)],
      pending: [entry(7)],
    });
    mockGenerateReview.mockResolvedValue(review);
    mockWriteJudgeComment.mockImplementation(async ({ imageId }: { imageId: number }) => {
      if (imageId === 7) throw new Error('comment write failed');
    });

    await reviewEntries();

    expect(mockRecordEntry).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ imageId: 7 })
    );
    expect(dropped()).toHaveLength(1);
    expect(dropped()[0][0]).toEqual(expect.objectContaining({ imageIds: [7] }));
  });
});

describe('reviewEntries — the image each model is sent, and who scored', () => {
  const { DEFAULT_REVIEW_MODEL, REVIEW_FALLBACK_MODEL } = actual;
  const scoredBy = () =>
    loggingMock.logToAxiom.mock.calls
      .map(([event]) => event as { type?: string })
      .filter((event) => event.type === 'daily-challenge-review-model');
  const sent = () =>
    mockGenerateReview.mock.calls.map(([input]) => [input.model, input.imageUrl as string]);

  it('sends the hosted model a smaller square image and its fallback 1200, and logs the fallback', async () => {
    tick({ sampled: [entry(7)] });
    mockGenerateReview.mockImplementation(async ({ model }: { model?: string }) => {
      if (!model) throw new Error('hosted model failed');
      return { ...review, model };
    });

    await reviewEntries();

    expect(sent()).toEqual([
      [undefined, expect.stringContaining('/width=800/')],
      [REVIEW_FALLBACK_MODEL, expect.stringContaining('/width=1200/')],
    ]);
    expect(scoredBy()).toEqual([
      expect.objectContaining({
        challengeId: 1,
        imageId: 7,
        model: REVIEW_FALLBACK_MODEL,
        payload: { width: 1200 },
      }),
    ]);
  });

  it('logs the hosted model when it scored', async () => {
    tick({ sampled: [entry(7)] });
    mockGenerateReview.mockResolvedValue({ ...review, model: DEFAULT_REVIEW_MODEL });

    await reviewEntries();

    expect(sent()).toEqual([[undefined, expect.stringContaining('/width=800/')]]);
    expect(scoredBy()).toEqual([
      expect.objectContaining({ imageId: 7, model: DEFAULT_REVIEW_MODEL, payload: { width: 800 } }),
    ]);
  });

  it('logs the smaller width a tall image was sent', async () => {
    tick({ sampled: [{ ...entry(7), width: 832, height: 1216 }] });
    mockGenerateReview.mockResolvedValue({ ...review, model: DEFAULT_REVIEW_MODEL });

    await reviewEntries();

    expect(scoredBy()).toEqual([
      expect.objectContaining({ imageId: 7, model: DEFAULT_REVIEW_MODEL, payload: { width: 512 } }),
    ]);
  });
});

describe('reviewEntries — images that may not leave Civitai', () => {
  it('keeps an owed entry owed, attempts untouched, until its image may leave', async () => {
    tick({ pendingReview: { '7': 1 }, pending: [{ ...entry(7), mayLeaveSite: false }] });
    mockGenerateReview.mockResolvedValue(review);

    await reviewEntries();

    expect(mockGenerateReview).not.toHaveBeenCalled();
    const held = metadataWrite();
    expect(held).toEqual({ resolved: [], retry: { '7': 1 } });

    vi.clearAllMocks();
    tick({ pendingReview: held.retry, pending: [entry(7)] });

    await reviewEntries();

    expect(mockWriteJudgeComment).toHaveBeenCalledWith(expect.objectContaining({ imageId: 7 }));
    expect(metadataWrite()).toEqual({ resolved: ['7'], retry: {} });
  });

  it('withholds an entry blocked after it was selected without holding back the rest', async () => {
    tick({
      pendingReview: { '7': MAX_PENDING_REVIEW_ATTEMPTS - 1 },
      pending: [entry(7)],
      sampled: [entry(8)],
      mayLeaveSite: (imageId) => imageId !== 7,
    });
    mockGenerateReview.mockResolvedValue(review);

    await reviewEntries();

    expect(mockGenerateReview).toHaveBeenCalledTimes(1);
    expect(mockWriteJudgeComment).toHaveBeenCalledTimes(1);
    expect(mockWriteJudgeComment).toHaveBeenCalledWith(expect.objectContaining({ imageId: 8 }));
    // A review succeeded this tick, so a counted failure would have dropped entry 7.
    expect(metadataWrite()).toEqual({
      resolved: [],
      retry: { '7': MAX_PENDING_REVIEW_ATTEMPTS - 1 },
    });
  });

  it('does not post a review for an image blocked while the model was reviewing it', async () => {
    tick({
      pendingReview: { '7': 0 },
      pending: [entry(7)],
      mayLeaveSite: (_, nth) => nth === 1,
    });
    mockGenerateReview.mockResolvedValue(review);

    await reviewEntries();

    expect(mockGenerateReview).toHaveBeenCalledTimes(1);
    expect(mockWriteJudgeComment).not.toHaveBeenCalled();
    expect(metadataWrite()).toEqual({ resolved: [], retry: { '7': 0 } });
  });

  it('sends nothing when the image check itself fails', async () => {
    tick({ pendingReview: { '7': 0 }, pending: [entry(7)] });
    const answer = vi.mocked(dbMock.dbWrite.$queryRaw).getMockImplementation() as (
      ...args: unknown[]
    ) => unknown;
    vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation(((query: unknown, ...rest: unknown[]) =>
      !Array.isArray(query) && String((query as { strings: string[] }).strings).includes('i.id')
        ? Promise.reject(new Error('primary unavailable'))
        : answer(query, ...rest)) as never);
    mockGenerateReview.mockResolvedValue(review);

    await reviewEntries();

    expect(mockGenerateReview).not.toHaveBeenCalled();
    expect(metadataWrite()).toEqual({ resolved: [], retry: { '7': 0 } });
  });

  it('does not owe a review to a withheld entry of a free challenge (not retried)', async () => {
    tick({ sampled: [entry(1)], mayLeaveSite: () => false });
    mockGenerateReview.mockResolvedValue(review);

    await reviewEntries();

    expect(mockGenerateReview).not.toHaveBeenCalled();
    expect(metadataWrite()).toEqual({ resolved: [], retry: {} });
  });

  // A blocked entry drawn into the sample takes a review slot and its entrant's per-user turn,
  // so a clean entry goes unjudged that tick: the sampled and requested reads skip it up front.
  it.each<[string, (sql: string, values: unknown[]) => boolean]>([
    ['sampled', (sql) => sql.includes('ci."tagId" IS NULL')],
    // The requested read is the one keyed on the review-me tag (12 in the config above).
    [
      'requested',
      (sql, values) => /ci\."tagId" = \?\s+AND u\."bannedAt"/.test(sql) && values.includes(12),
    ],
  ])('draws %s entries only from images that may leave Civitai', async (_, isRead) => {
    tick({});

    await reviewEntries();

    const rule = imageMayLeaveSiteSql().text;
    const calls = vi.mocked(dbMock.dbWrite.$queryRaw).mock.calls as unknown as unknown[][];
    const reads = calls.filter(
      ([strings, ...values]) =>
        Array.isArray(strings) && isRead((strings as string[]).join('?'), values)
    );
    expect(reads).toHaveLength(1);
    const [, ...values] = reads[0] as unknown as [string[], ...unknown[]];
    expect(values.some((value) => (value as { text?: string })?.text === rule)).toBe(true);
  });
});

describe('settlePendingReview', () => {
  it(`drops an entry on its ${MAX_PENDING_REVIEW_ATTEMPTS}th counted failure`, () => {
    const settled = settlePendingReview({
      pending: { '1': MAX_PENDING_REVIEW_ATTEMPTS - 1, '2': 0 },
      failed: new Set([1, 2]),
      deferred: new Set(),
      withheld: new Set(),
      succeeded: 1,
    });

    expect(settled).toEqual({ retry: { '2': 1 }, resolved: ['1'], dropped: [1] });
  });
});
