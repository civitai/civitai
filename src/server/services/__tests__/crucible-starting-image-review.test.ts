import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks';
import type * as FliptClient from '~/server/flipt/client';
import type { StartingImage } from '~/server/services/crucible-starting-image-rules';

const isFlipt = vi.fn();
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt,
}));

const {
  pickStartingImageJudges,
  runCrucibleStartingImageReview,
  STARTING_IMAGE_JUDGE_PRESETS,
  STARTING_IMAGE_REMOVAL_REASON,
  startingImageVerdict,
} = await import('~/server/services/crucible-starting-image-review');
const { isUsableStartingImage, startingImagesNsfwLevel } = await import(
  '~/server/services/crucible-starting-image-rules'
);

const PG = 1;
const R = 4;
const X = 8;

const image = (id: number, overrides: Record<string, unknown> = {}) =>
  ({
    id,
    url: `url-${id}`,
    type: 'image',
    width: 512,
    height: 512,
    nsfwLevel: PG,
    ingestion: 'Scanned',
    needsReview: null,
    tosViolation: false,
    minor: false,
    poi: false,
    acceptableMinor: false,
    blockedFor: null,
    modelRestricted: false,
    ...overrides,
  } as StartingImage);

const crucible = (mode: string) => ({
  id: 7,
  name: 'Edit the cat',
  nsfwLevel: PG | R | X,
  startingImageMode: mode,
});

const entry = (id: number, referenceAttempts = 0) => ({
  id,
  crucibleId: 7,
  userId: 100 + id,
  referenceAttempts,
  image: { id: 1000 + id, url: `entry-${id}`, nsfwLevel: PG, meta: null },
});

function setUp({
  mode,
  starting = [image(41022), image(41077, { nsfwLevel: X })],
  entries = [entry(1)],
}: {
  mode: string;
  starting?: ReturnType<typeof image>[];
  entries?: ReturnType<typeof entry>[];
}) {
  dbMock.dbRead.crucible.findMany.mockResolvedValue([crucible(mode)]);
  dbMock.dbRead.imageConnection.findMany.mockResolvedValue(
    starting.map((i) => ({ entityId: 7, image: i }))
  );
  dbMock.dbRead.crucibleEntry.findMany.mockResolvedValue(entries);
  dbMock.dbRead.crucibleEntry.count.mockResolvedValue(0);
  dbMock.dbWrite.crucibleEntry.updateMany.mockResolvedValue({ count: 1 });
}

const MISS = { verdict: 'does_not_qualify', matched: null };
const EDITS_S2 = { verdict: 'qualifies', matched: 'S2' };
/** A check whose deciding judge replies `reply`, read by the real parser. */
const answer = (reply: Record<string, unknown>) =>
  vi.fn(async (_entry: unknown, images: { id: number }[]) => ({
    decision: {
      model: 'test-judge',
      verdict: startingImageVerdict(
        reply,
        images.map((i) => i.id)
      ),
      reason: 'looks like it',
      promptTokens: 300,
      completionTokens: 20,
      buzzCost: 2,
    },
    recorded: [],
  }));

const written = () => dbMock.dbWrite.crucibleEntry.updateMany.mock.calls.map(([args]) => args.data);

beforeEach(() => {
  vi.clearAllMocks();
  isFlipt.mockResolvedValue(true);
});

describe('startingImageVerdict', () => {
  const ids = [41022, 41077];
  it('names the starting image the entry edits', () => {
    expect(startingImageVerdict(EDITS_S2, ids)).toEqual({ verdict: 'pass', matchedImageId: 41077 });
    expect(startingImageVerdict({ verdict: 'qualifies', matched: ' s1 ' }, ids)).toEqual({
      verdict: 'pass',
      matchedImageId: 41022,
    });
  });
  it('fails an entry that edits none of them, or copies one unchanged', () => {
    expect(startingImageVerdict(MISS, ids)).toEqual({ verdict: 'fail' });
    expect(startingImageVerdict({ verdict: 'does_not_qualify', matched: 'S1' }, ids)).toEqual({
      verdict: 'fail',
    });
  });
  it.each([
    [{ verdict: 'qualifies', matched: 'S3' }],
    [{ verdict: 'qualifies', matched: null }],
    [{ verdict: 'qualifies', matched: 2 }],
    [{ verdict: 'yes' }],
    [{}],
    [undefined],
  ])('never fails a reply it cannot read (%j)', (reply) => {
    expect(startingImageVerdict(reply, ids)).toEqual({ verdict: 'unscored' });
  });
});

describe('pickStartingImageJudges', () => {
  const { luna, 'luna+qwen': lunaDecides, 'qwen+luna': qwenDecides } = STARTING_IMAGE_JUDGE_PRESETS;
  it('lets an external judge see a call whose images are all PG or PG-13', () => {
    expect(pickStartingImageJudges(luna, [1, 2, 1])).toEqual({
      decider: 'openai/gpt-5.6-luna',
      recorders: [],
    });
    expect(pickStartingImageJudges(lunaDecides, [2]).recorders).toEqual(['civitai/qwen3.8']);
    expect(pickStartingImageJudges(qwenDecides, [1]).recorders).toEqual(['openai/gpt-5.6-luna']);
  });
  it.each([[[1, R]], [[X, 1]], [[1, 16]], [[0, 1]]])(
    'sends only the self-hosted judge a call carrying levels %j',
    (levels) => {
      for (const preset of [luna, lunaDecides, qwenDecides])
        expect(pickStartingImageJudges(preset, levels)).toEqual({
          decider: 'civitai/qwen3.8',
          recorders: [],
        });
    }
  );
});

describe('which starting images count', () => {
  it('drops images outside the crucible levels, restricted, minors and unscanned uploads', () => {
    const levels = PG | R;
    expect(isUsableStartingImage(image(1), levels)).toBe(true);
    expect(isUsableStartingImage(image(2, { nsfwLevel: X }), levels)).toBe(false);
    expect(isUsableStartingImage(image(3, { nsfwLevel: R, modelRestricted: true }), levels)).toBe(
      false
    );
    expect(isUsableStartingImage(image(4, { minor: true }), levels)).toBe(false);
    expect(isUsableStartingImage(image(5, { ingestion: 'Pending', nsfwLevel: 0 }), levels)).toBe(
      false
    );
  });

  it("rates the crucible by the OR of its usable images' levels", () => {
    const images = [image(1), image(2, { nsfwLevel: X }), image(3, { nsfwLevel: R, poi: true })];
    expect(startingImagesNsfwLevel(images, PG | R | X)).toBe(PG | X);
    expect(startingImagesNsfwLevel(images, PG | R)).toBe(PG);
    expect(startingImagesNsfwLevel([], PG)).toBe(0);
  });
});

describe('runCrucibleStartingImageReview', () => {
  it('does nothing while its flag is off, so entries wait', async () => {
    isFlipt.mockResolvedValue(false);
    setUp({ mode: 'enforce' });
    const check = answer(MISS);
    const result = await runCrucibleStartingImageReview({ check });
    expect(result.paused).toBe(true);
    expect(check).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.crucibleEntry.updateMany).not.toHaveBeenCalled();
  });

  it('only records a miss in shadow mode', async () => {
    setUp({ mode: 'shadow' });
    const remove = vi.fn();
    const report = vi.fn();
    await runCrucibleStartingImageReview({ check: answer(MISS), remove, report });
    expect(remove).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(written()).toEqual([expect.objectContaining({ referenceVerdict: 'fail' })]);
  });

  it('reports a miss and keeps the entry in flag mode', async () => {
    setUp({ mode: 'flag' });
    const remove = vi.fn();
    const report = vi.fn();
    await runCrucibleStartingImageReview({ check: answer(MISS), remove, report });
    expect(remove).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
    expect(written()).toEqual([expect.objectContaining({ referenceVerdict: 'fail' })]);
  });

  it('removes a miss in enforce mode before recording the verdict', async () => {
    setUp({ mode: 'enforce' });
    const order: string[] = [];
    const remove = vi.fn(async () => {
      order.push('remove');
    }) as never;
    dbMock.dbWrite.crucibleEntry.updateMany.mockImplementation(async () => {
      order.push('write');
      return { count: 0 };
    });
    await runCrucibleStartingImageReview({ check: answer(MISS), remove, report: vi.fn() });
    expect(remove).toHaveBeenCalledWith({ entryId: 1, reasonText: STARTING_IMAGE_REMOVAL_REASON });
    expect(order).toEqual(['remove', 'write']);
  });

  it('records which starting image a passing entry edits', async () => {
    setUp({ mode: 'enforce' });
    const remove = vi.fn();
    await runCrucibleStartingImageReview({ check: answer(EDITS_S2), remove, report: vi.fn() });
    expect(remove).not.toHaveBeenCalled();
    expect(written()).toEqual([
      expect.objectContaining({
        referenceVerdict: 'pass',
        referenceAttempts: 1,
        referenceDetail: expect.objectContaining({ matchedImageId: 41077, buzzCost: 2 }),
      }),
    ]);
  });

  it('leaves the verdict unwritten when the removal fails, so the next run tries again', async () => {
    setUp({ mode: 'enforce' });
    const remove = vi.fn().mockRejectedValue(new Error('refund failed'));
    const result = await runCrucibleStartingImageReview({
      check: answer(MISS),
      remove,
      report: vi.fn(),
    });
    expect(result.errors).toBe(1);
    expect(written()).toEqual([{ referenceAttempts: 1 }]);
  });

  it('retries an unreadable answer, then reports it on the last try without removing', async () => {
    setUp({ mode: 'enforce', entries: [entry(1, 0), entry(2, 2)] });
    const remove = vi.fn();
    const report = vi.fn();
    await runCrucibleStartingImageReview({ check: answer({ verdict: 'maybe' }), remove, report });
    expect(remove).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0].id).toBe(1002);
    expect(written()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ referenceVerdict: 'unscored', referenceAttempts: 1 }),
        expect.objectContaining({ referenceVerdict: 'unscored', referenceAttempts: 3 }),
      ])
    );
  });

  it('waits while its only starting image is still being scanned', async () => {
    setUp({ mode: 'enforce', starting: [image(9, { ingestion: 'Pending', nsfwLevel: 0 })] });
    const check = answer({ verdict: 'qualifies', matched: 'S1' });
    const result = await runCrucibleStartingImageReview({ check });
    expect(result.waiting).toBe(1);
    expect(check).not.toHaveBeenCalled();
    expect(dbMock.dbRead.crucibleEntry.findMany).not.toHaveBeenCalled();
  });

  it('passes entries and reports the crucible once when no starting image is usable', async () => {
    setUp({
      mode: 'enforce',
      starting: [image(9, { tosViolation: true })],
      entries: [entry(1), entry(2)],
    });
    const check = answer(MISS);
    const remove = vi.fn();
    const report = vi.fn();
    await runCrucibleStartingImageReview({ check, remove, report });
    expect(check).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ type: 'crucible', id: 7 });
    expect(written()).toEqual([
      expect.objectContaining({ referenceVerdict: 'pass' }),
      expect.objectContaining({ referenceVerdict: 'pass' }),
    ]);
  });
});
