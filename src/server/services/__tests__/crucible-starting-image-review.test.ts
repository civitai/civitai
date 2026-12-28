import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks';
import type * as FliptClient from '~/server/flipt/client';
import type { StartingImage } from '~/server/services/crucible-starting-image-rules';

const isFlipt = vi.fn();
const getFliptVariant = vi.fn();
const readFliptBoolean = vi.fn();
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt,
  getFliptVariant,
  readFliptBoolean,
}));
// setup.ts stands in a stub client for every file; answer its createNotification here.
const { notifications } = await import('~/server/notifications/client');
const createNotification = vi.mocked(notifications.createNotification);
const QUEUE_FLAG = 'crucible-check-review-queue';
/** The check job's own flag on; the review queue on only when `queueOn`. */
const flags = (queueOn: boolean) =>
  isFlipt.mockImplementation(async (flag: string) => flag !== QUEUE_FLAG || queueOn);

const {
  agreedVerdict,
  checkEntry,
  pickStartingImageJudges,
  runCrucibleStartingImageReview,
  STARTING_IMAGE_JUDGE_PRESETS,
  startingImageVerdict,
} = await import('~/server/services/crucible-starting-image-review');
const { STARTING_IMAGE_REMOVAL_REASON } = await import('~/server/services/crucible-check-review');
const { MAX_UNSCORED_ATTEMPTS } = await import('~/server/services/crucible-theme-review-config');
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
  userId: 5,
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
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
}

const MISS = { verdict: 'does_not_qualify', matched: null };
const EDITS_S2 = { verdict: 'qualifies', matched: 'S2' };
/** A check whose deciding judge replies `reply`, read by the real parser. */
const answer = (reply: Record<string, unknown>) =>
  vi.fn(async (_entry: unknown, images: { id: number }[]) => {
    const verdict = startingImageVerdict(
      reply,
      images.map((i) => i.id)
    );
    return {
      decision: {
        model: 'test-judge',
        verdict,
        reason: 'looks like it',
        promptTokens: 300,
        completionTokens: 20,
        buzzCost: 2,
      },
      recorded: [],
      verdict,
    };
  });
/** A check whose two judges disagree: the first passes the entry, the second fails it. */
const disputed = () =>
  vi.fn(async () => ({
    decision: {
      model: 'luna',
      verdict: { verdict: 'pass' as const, matchedImageId: 41022 },
      reason: 'same cat, new hat',
      promptTokens: 300,
      completionTokens: 20,
      buzzCost: 2,
    },
    recorded: [
      {
        model: 'qwen',
        verdict: { verdict: 'fail' as const },
        reason: 'no starting image in it',
        promptTokens: 300,
        completionTokens: 20,
        buzzCost: 1,
      },
    ],
    verdict: { verdict: 'disputed' as const },
    agree: 'both' as const,
  }));

const sqlOf = (strings: unknown) => (strings as string[]).join('?');
/** Each write to an entry, in order: verdict writes (raw SQL) and the catch path's try count. */
const written = () => {
  const raw = dbMock.dbWrite.$executeRaw.mock;
  const verdicts = raw.calls.flatMap(([strings, ...values], i) =>
    sqlOf(strings).includes('"referenceVerdict" =')
      ? [
          {
            order: raw.invocationCallOrder[i],
            data: {
              referenceVerdict: values[0],
              referenceAttempts: values[1],
              referenceDetail: JSON.parse(values[3] as string),
            } as Record<string, unknown>,
          },
        ]
      : []
  );
  const updates = dbMock.dbWrite.crucibleEntry.updateMany.mock;
  const tries = updates.calls.map(([args], i) => ({
    order: updates.invocationCallOrder[i],
    data: args.data as Record<string, unknown>,
  }));
  return [...verdicts, ...tries].sort((a, b) => a.order - b.order).map((w) => w.data);
};
/** Flags set outside a verdict write (the catch path): [key, flag]. */
const flagsSet = () =>
  dbMock.dbWrite.$executeRaw.mock.calls
    .filter(([strings]) => sqlOf(strings).includes('jsonb_build_object'))
    .map(([, key, flag]) => [key, JSON.parse(flag as string)]);
const noticeKeys = () => createNotification.mock.calls.map(([n]) => n.key);

beforeEach(() => {
  vi.clearAllMocks();
  flags(false);
  getFliptVariant.mockResolvedValue(null);
  // The hand-back's read of flagged entries: none.
  dbMock.dbRead.$queryRaw.mockResolvedValue([]);
  createNotification.mockResolvedValue(undefined);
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

// Pins the external-judge routing rule set in civitai/civitai#11056.
describe('pickStartingImageJudges', () => {
  const { luna, qwen, 'luna+qwen': lunaDecides } = STARTING_IMAGE_JUDGE_PRESETS;
  it('lets an external judge see a call whose images are all PG or PG-13', () => {
    expect(pickStartingImageJudges(luna, [1, 2, 1])).toEqual({
      decider: 'openai/gpt-5.6-luna',
      recorders: [],
    });
    expect(pickStartingImageJudges(lunaDecides, [2]).recorders).toEqual(['civitai/qwen3.8']);
    expect(pickStartingImageJudges(qwen, [1])).toEqual({
      decider: 'civitai/qwen3.8',
      recorders: [],
    });
  });
  it.each([[[1, R]], [[X, 1]], [[1, 16]], [[0, 1]]])(
    'sends only the self-hosted judge a call carrying levels %j',
    (levels) => {
      for (const preset of [luna, lunaDecides, qwen])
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
    // Editable on a self-hosted engine, which refuses an acceptable-minor source.
    expect(isUsableStartingImage(image(6, { acceptableMinor: true }), levels)).toBe(false);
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

describe('agreedVerdict', () => {
  const PASS = { verdict: 'pass', matchedImageId: 41022 } as const;
  const PASS_OTHER = { verdict: 'pass', matchedImageId: 41077 } as const;
  const FAIL = { verdict: 'fail' } as const;
  const UNSCORED = { verdict: 'unscored' } as const;

  it.each([
    ['both pass, naming the deciding judge’s match', PASS, [PASS_OTHER], PASS],
    ['both fail', FAIL, [FAIL], FAIL],
    ['a pass against a fail', PASS, [FAIL], { verdict: 'disputed' }],
    ['a fail against a pass', FAIL, [PASS], { verdict: 'disputed' }],
    ['a lone judge passes', PASS, [], PASS],
    ['a lone judge fails, which alone never removes', FAIL, [], { verdict: 'disputed' }],
    ['the deciding judge is unscored', UNSCORED, [FAIL], UNSCORED],
    ['the other judge is unscored', FAIL, [UNSCORED], UNSCORED],
    ['the other judge errored', FAIL, [undefined], UNSCORED],
  ] as const)('%s', (_case, decision, others, expected) => {
    expect(agreedVerdict(decision, [...others])).toEqual(expected);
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

  it('with the review queue on, flags a miss for the owner instead of reporting it', async () => {
    flags(true);
    setUp({ mode: 'flag' });
    const report = vi.fn();
    const result = await runCrucibleStartingImageReview({ check: answer(MISS), report });
    expect(report).not.toHaveBeenCalled();
    expect(result).toMatchObject({ flagged: 1, reported: 0 });
    expect(written()).toEqual([
      expect.objectContaining({
        referenceVerdict: 'fail',
        referenceDetail: expect.objectContaining({
          flag: expect.objectContaining({
            verdict: 'fail',
            mode: 'flag',
            judges: [{ verdict: 'fail', reason: 'looks like it', matchedImageId: null }],
          }),
        }),
      }),
    ]);
    expect(createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 5, type: 'crucible-entries-flagged' })
    );
  });

  it('with the review queue on, flags an entry out of tries with no verdict', async () => {
    flags(true);
    setUp({ mode: 'enforce', entries: [entry(1, MAX_UNSCORED_ATTEMPTS - 1)] });
    const report = vi.fn();
    const check = vi.fn().mockRejectedValue(new Error('judge down'));
    // The check's own failure is caught as unscored; make the write throw to reach the catch path.
    dbMock.dbWrite.$executeRaw.mockImplementation((async (strings: unknown) => {
      if (sqlOf(strings).includes('"referenceVerdict" =')) throw new Error('write failed');
      return 1;
    }) as never);
    await runCrucibleStartingImageReview({ check, report });
    expect(report).not.toHaveBeenCalled();
    expect(flagsSet()).toEqual([
      ['flag', expect.objectContaining({ verdict: 'unscored', mode: 'enforce', judges: [] })],
    ]);
  });

  it("an owner's 'entries need a look' and 'no usable starting images' both deliver", async () => {
    flags(true);
    const dayBefore = new Date().toISOString().slice(0, 10);
    setUp({ mode: 'flag' });
    await runCrucibleStartingImageReview({ check: answer(MISS), report: vi.fn() });
    setUp({ mode: 'flag', starting: [image(9, { tosViolation: true })] });
    await runCrucibleStartingImageReview({ check: answer(MISS), report: vi.fn() });
    const dayAfter = new Date().toISOString().slice(0, 10);
    // A run across UTC midnight may use either day.
    expect(
      [dayBefore, dayAfter].map((day) => [`crucible-flagged:7:${day}`, 'crucible-no-usable:7'])
    ).toContainEqual(noticeKeys());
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
    dbMock.dbWrite.$executeRaw.mockImplementation((async () => {
      order.push('write');
      return 0;
    }) as never);
    await runCrucibleStartingImageReview({ check: answer(MISS), remove, report: vi.fn() });
    expect(remove).toHaveBeenCalledWith({ entryId: 1, reasonText: STARTING_IMAGE_REMOVAL_REASON });
    expect(order).toEqual(['remove', 'write']);
  });

  it.each(['shadow', 'flag', 'enforce'])(
    'never removes an entry its judges dispute (%s)',
    async (mode) => {
      setUp({ mode });
      const remove = vi.fn();
      const report = vi.fn();
      const result = await runCrucibleStartingImageReview({ check: disputed(), remove, report });
      expect(remove).not.toHaveBeenCalled();
      expect(result).toMatchObject({ disputed: 1, removed: 0 });
      expect(written()).toEqual([
        expect.objectContaining({
          referenceVerdict: 'disputed',
          referenceDetail: expect.objectContaining({ agree: 'both', deciderVerdict: 'pass' }),
        }),
      ]);
      expect(report).toHaveBeenCalledTimes(mode === 'shadow' ? 0 : 1);
    }
  );

  it("reports a disputed entry with each judge's verdict, match and reason", async () => {
    setUp({ mode: 'enforce' });
    const report = vi.fn();
    await runCrucibleStartingImageReview({ check: disputed(), remove: vi.fn(), report });
    const details = JSON.stringify(report.mock.calls[0][0]);
    expect(details).toContain('judges disagree');
    expect(details).toContain('edits starting image 41022');
    expect(details).toContain('same cat, new hat');
    expect(details).toContain('no starting image in it');
  });

  it("says so when a lone judge's fail is what disputes an entry", async () => {
    setUp({ mode: 'flag' });
    const report = vi.fn();
    const both = await disputed()();
    const check = vi.fn(async () => ({
      ...both,
      decision: { ...both.decision, verdict: { verdict: 'fail' as const } },
      recorded: [],
      agree: 'single-judge' as const,
    }));
    await runCrucibleStartingImageReview({ check, remove: vi.fn(), report });
    expect(JSON.stringify(report.mock.calls[0][0])).toContain(
      'one judge failed it, and one judge alone cannot remove it'
    );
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

  it('hands an entry to a moderator once its removal has failed on every try', async () => {
    setUp({
      mode: 'enforce',
      entries: [entry(1, MAX_UNSCORED_ATTEMPTS - 2), entry(2, MAX_UNSCORED_ATTEMPTS - 1)],
    });
    const report = vi.fn();
    await runCrucibleStartingImageReview({
      check: answer(MISS),
      remove: vi.fn().mockRejectedValue(new Error('refund failed')),
      report,
    });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ id: 1002 });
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

  it('reports a crucible with no usable starting image only once across runs', async () => {
    setUp({ mode: 'enforce', starting: [image(9, { tosViolation: true })] });
    // An entry already passed for want of one: the crucible was reported then.
    dbMock.dbRead.crucibleEntry.count.mockResolvedValue(1);
    const report = vi.fn();
    await runCrucibleStartingImageReview({ check: answer(MISS), report });
    expect(report).not.toHaveBeenCalled();
    expect(written()).toEqual([expect.objectContaining({ referenceVerdict: 'pass' })]);
  });

  it('stops asking about an entry once its tries are used up', async () => {
    setUp({ mode: 'enforce' });
    await runCrucibleStartingImageReview({ check: answer(EDITS_S2) });
    const [[{ where }]] = dbMock.dbRead.crucibleEntry.findMany.mock.calls;
    expect(where.AND).toContainEqual({ referenceAttempts: { lt: MAX_UNSCORED_ATTEMPTS } });
  });
});

describe('checkEntry', () => {
  const QWEN = STARTING_IMAGE_JUDGE_PRESETS.qwen.decide;
  const LUNA = STARTING_IMAGE_JUDGE_PRESETS.luna.decide;
  /** The completion call: replies by model, and records which images each call carried. */
  const completion = (replies: Record<string, (call: number) => Record<string, unknown>>) => {
    const calls: { model: string; images: number }[] = [];
    const complete = vi.fn(async (model: string, messages: { content: unknown[] }[]) => {
      // One image_url for the entry, then one per starting image.
      calls.push({ model, images: messages[0].content.length - 2 });
      const reply = replies[model];
      if (!reply) throw new Error(`no reply for ${model}`);
      return {
        content: reply(calls.filter((c) => c.model === model).length),
        usage: { promptTokens: 100, completionTokens: 10 },
      };
    });
    return { complete, calls };
  };
  const pendingEntry = (nsfwLevel = PG) => ({
    ...entry(1),
    image: { ...entry(1).image, nsfwLevel },
  });

  it('sends an R entry to the self-hosted judge even when the preset decides with an external one', async () => {
    getFliptVariant.mockResolvedValue('luna+qwen');
    const { complete, calls } = completion({ [QWEN]: () => EDITS_S2 });

    const result = await checkEntry(
      pendingEntry(R),
      [image(41022), image(41077)],
      complete as never
    );

    expect(calls.map((c) => c.model)).toEqual([QWEN]);
    expect(result.decision).toMatchObject({
      model: QWEN,
      verdict: { verdict: 'pass', matchedImageId: 41077 },
      promptTokens: 100,
      completionTokens: 10,
    });
    expect(result.recorded).toEqual([]);
  });

  it('sends a PG entry to the self-hosted judge when a starting image is rated R', async () => {
    getFliptVariant.mockResolvedValue('luna');
    const { complete, calls } = completion({ [QWEN]: () => EDITS_S2 });

    await checkEntry(
      pendingEntry(),
      [image(41022), image(41077, { nsfwLevel: R })],
      complete as never
    );

    expect(calls.map((c) => c.model)).toEqual([QWEN]);
  });

  it('lets the external judge decide a PG call and records the self-hosted one beside it', async () => {
    getFliptVariant.mockResolvedValue('luna+qwen');
    const { complete } = completion({ [LUNA]: () => EDITS_S2, [QWEN]: () => MISS });

    const result = await checkEntry(
      pendingEntry(),
      [image(41022), image(41077)],
      complete as never
    );

    expect(result.decision).toMatchObject({ model: LUNA, verdict: { verdict: 'pass' } });
    expect(result.recorded).toEqual([
      expect.objectContaining({ model: QWEN, verdict: { verdict: 'fail' } }),
    ]);
    // Without the agreeing preset, a judge recorded against the decision never disputes it.
    expect(result.verdict).toEqual({ verdict: 'pass', matchedImageId: 41077 });
    expect(result.agree).toBeUndefined();
  });

  it('without an agreeing preset, fails an entry its lone judge fails', async () => {
    getFliptVariant.mockResolvedValue('qwen');
    const { complete } = completion({ [QWEN]: () => MISS });

    const result = await checkEntry(
      pendingEntry(),
      [image(41022), image(41077)],
      complete as never
    );

    expect(result.verdict).toEqual({ verdict: 'fail' });
    expect(result.agree).toBeUndefined();
  });

  it('keeps the decision when a recording judge fails, noting its error', async () => {
    getFliptVariant.mockResolvedValue('luna+qwen');
    const { complete } = completion({ [LUNA]: () => EDITS_S2 });

    const result = await checkEntry(
      pendingEntry(),
      [image(41022), image(41077)],
      complete as never
    );

    expect(result.decision.verdict.verdict).toBe('pass');
    expect(result.verdict.verdict).toBe('pass');
    expect(result.recorded).toEqual([{ model: QWEN, error: `no reply for ${QWEN}` }]);
  });

  it('asks per image until one passes, naming that image', async () => {
    getFliptVariant.mockResolvedValue('qwen-per-image');
    const { complete, calls } = completion({
      [QWEN]: (n) => (n === 2 ? { verdict: 'qualifies', matched: 'S1' } : MISS),
    });

    const result = await checkEntry(
      pendingEntry(),
      [image(1), image(2), image(3)],
      complete as never
    );

    expect(calls).toEqual([
      { model: QWEN, images: 1 },
      { model: QWEN, images: 1 },
    ]);
    expect(result.decision.verdict).toEqual({ verdict: 'pass', matchedImageId: 2 });
    expect(result.decision.promptTokens).toBe(200);
  });

  it('under the agreeing preset, disputes an entry its judges disagree on', async () => {
    getFliptVariant.mockResolvedValue('luna+qwen-agree');
    const { complete, calls } = completion({ [LUNA]: () => EDITS_S2, [QWEN]: () => MISS });

    const result = await checkEntry(
      pendingEntry(),
      [image(41022), image(41077)],
      complete as never
    );

    expect(calls.map((c) => c.model).sort()).toEqual([LUNA, QWEN].sort());
    expect(result).toMatchObject({ verdict: { verdict: 'disputed' }, agree: 'both' });
    expect(result.decision.verdict).toEqual({ verdict: 'pass', matchedImageId: 41077 });
  });

  it('under the agreeing preset, fails an entry both judges fail', async () => {
    getFliptVariant.mockResolvedValue('luna+qwen-agree');
    const { complete } = completion({ [LUNA]: () => MISS, [QWEN]: () => MISS });

    const result = await checkEntry(
      pendingEntry(),
      [image(41022), image(41077)],
      complete as never
    );

    expect(result.verdict).toEqual({ verdict: 'fail' });
  });

  it('under the agreeing preset, retries when the second judge errors', async () => {
    getFliptVariant.mockResolvedValue('luna+qwen-agree');
    const { complete } = completion({ [LUNA]: () => MISS });

    const result = await checkEntry(
      pendingEntry(),
      [image(41022), image(41077)],
      complete as never
    );

    expect(result.verdict).toEqual({ verdict: 'unscored' });
  });

  it.each([
    ['passes', EDITS_S2, { verdict: 'pass', matchedImageId: 41077 }],
    ['disputes, never fails,', MISS, { verdict: 'disputed' }],
  ])(
    'under the agreeing preset, %s an R entry only the self-hosted judge may see',
    async (_case, reply, expected) => {
      getFliptVariant.mockResolvedValue('luna+qwen-agree');
      const { complete, calls } = completion({ [QWEN]: () => reply });

      const result = await checkEntry(
        pendingEntry(R),
        [image(41022), image(41077)],
        complete as never
      );

      expect(calls.map((c) => c.model)).toEqual([QWEN]);
      expect(result).toMatchObject({ verdict: expected, agree: 'single-judge' });
    }
  );

  it('per image, keeps one unreadable answer from turning a miss into a fail', async () => {
    getFliptVariant.mockResolvedValue('qwen-per-image');
    const { complete } = completion({
      [QWEN]: (n) => (n === 1 ? { verdict: 'maybe' } : MISS),
    });

    const result = await checkEntry(pendingEntry(), [image(1), image(2)], complete as never);

    expect(result.decision.verdict.verdict).toBe('unscored');
  });
});
