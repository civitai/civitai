import { describe, expect, it } from 'vitest';
import { crucibleDetailSelect } from '~/server/selectors/crucible.selector';
import { CrucibleIngestionStatus, CrucibleStatus, MediaType } from '~/shared/utils/prisma/enums';
import {
  getAverageFinishTopPercent,
  getContentLevelRange,
  getCrucibleJudgingBadge,
  getCreatorFinish,
  baseModelMakesMediaType,
  isCrucibleTrackModel,
  canSeeCrucibleEntryDetails,
  getCrucibleCountdown,
  getCrucibleManageActions,
  getCrucibleMinVotes,
  getCrucibleLiveMinVotes,
  getCrucibleTimeAdjustedMinVotes,
  CRUCIBLE_MIN_VOTES_FLOOR,
  getCruciblePrizeAmount,
  getCruciblePrizeWinners,
  getCrucibleRatingLabel,
  getCrucibleStatusBadge,
  getCrucibleTransactionDescription,
  getCrucibleUrl,
  getCrucibleEntriesCost,
  getCrucibleEditEngine,
  getCrucibleTotalPrizePool,
  getFreeEntriesLabel,
  CRUCIBLE_SFW_LEVELS,
  getCrucibleEntryBuzzType,
  isCrucibleFinalStretch,
  areCrucibleEntriesClosed,
  getCrucibleEntriesCloseAt,
  isCrucibleSfw,
  isFreeCrucibleEntry,
  parsePrizePositions,
  rankCrucibleEntries,
} from '~/utils/crucible-helpers';

describe('green-site listing rule', () => {
  it.each([
    [1, false, true],
    [1 | 2, false, true],
    [1, true, false],
    [1 | 4, false, false],
    [1 | 8, false, false],
    [16, false, false],
    [2 | 16, false, false],
    [0, false, false],
    [64, false, false],
    [1 | 64, false, false],
  ])('isCrucibleSfw(level %i, textNsfw %s) is %s', (nsfwLevel, textNsfw, expected) => {
    expect(isCrucibleSfw({ nsfwLevel, textNsfw })).toBe(expected);
  });

  it('lists exactly the PG / PG-13 combinations for a query to match', () => {
    expect(CRUCIBLE_SFW_LEVELS).toEqual([1, 2, 3]);
  });

  it('charges an entrant in the currency of the site they enter on', () => {
    expect(getCrucibleEntryBuzzType(true)).toBe('green');
    expect(getCrucibleEntryBuzzType(false)).toBe('yellow');
  });
});

describe('parsePrizePositions', () => {
  it('parses the object map the database actually stores', () => {
    expect(parsePrizePositions({ '1': 40, '2': 30, '3': 20, '4': 10 })).toEqual([
      { position: 1, percentage: 40 },
      { position: 2, percentage: 30 },
      { position: 3, percentage: 20 },
      { position: 4, percentage: 10 },
    ]);
  });

  it('still parses an array, so an older stored value is not dropped', () => {
    expect(
      parsePrizePositions([
        { position: 1, percentage: 60 },
        { position: 2, percentage: 40 },
      ])
    ).toEqual([
      { position: 1, percentage: 60 },
      { position: 2, percentage: 40 },
    ]);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', '{"1":50}'],
    ['a number', 50],
  ])('returns [] for %s rather than throwing', (_label, input) => {
    expect(parsePrizePositions(input)).toEqual([]);
  });

  it('drops positions that cannot pay out', () => {
    expect(
      parsePrizePositions({ '1': 100, '2': 0, '0': 25, '-1': 10, x: 5, '3': Number.NaN })
    ).toEqual([{ position: 1, percentage: 100 }]);
  });

  it('drops malformed array members without dropping the good ones', () => {
    expect(
      parsePrizePositions([
        { position: 1, percentage: 50 },
        { position: '2', percentage: 50 },
        null,
        { position: 3 },
      ])
    ).toEqual([{ position: 1, percentage: 50 }]);
  });
});

describe('getCrucibleRatingLabel', () => {
  it('reads nsfwLevel as a bitmask of accepted ratings', () => {
    // PG | PG-13 = 3. Treated as one ordered level, 3 fell under "<= 4" and read as "R".
    expect(getCrucibleRatingLabel(1 | 2)).toBe('PG / PG-13');
  });

  it('labels a single rating on its own', () => {
    expect(getCrucibleRatingLabel(1)).toBe('PG');
    expect(getCrucibleRatingLabel(4)).toBe('R');
  });
});

describe('getCrucibleUrl', () => {
  it('slugs the name after the id', () => {
    expect(getCrucibleUrl(21, 'Neon Arena!')).toBe('/crucibles/21/neon-arena');
  });

  it.each(['judge', 'Judge', 'JUDGE!!'])(
    'never produces the judging route for a crucible named %s',
    (name) => {
      expect(getCrucibleUrl(21, name)).toBe('/crucibles/21/judge-crucible');
    }
  );
});

describe('getCrucibleStatusBadge', () => {
  const now = new Date('2026-09-29T12:00:00Z');
  const hoursFromNow = (h: number) => new Date(now.getTime() + h * 60 * 60 * 1000);

  // A 7-day run, so its final stretch (the last 20%) is longer than the 24h cap.
  const sevenDayRun = (hoursLeft: number) => ({
    startAt: hoursFromNow(hoursLeft - 7 * 24),
    endAt: hoursFromNow(hoursLeft),
  });

  it.each([
    [48, 'Active'],
    [23, 'Ending soon'],
    [-1, 'Ended'],
  ])('labels an Active crucible ending in %ih as %s', (hours, label) => {
    expect(getCrucibleStatusBadge(CrucibleStatus.Active, sevenDayRun(hours), now).label).toBe(
      label
    );
  });

  it('keeps a 24h crucible Active until its final stretch', () => {
    const twentyFourHourRun = (hoursLeft: number) => ({
      startAt: hoursFromNow(hoursLeft - 24),
      endAt: hoursFromNow(hoursLeft),
    });
    expect(getCrucibleStatusBadge(CrucibleStatus.Active, twentyFourHourRun(23), now).label).toBe(
      'Active'
    );
    expect(getCrucibleStatusBadge(CrucibleStatus.Active, twentyFourHourRun(4), now).label).toBe(
      'Ending soon'
    );
  });

  it('ignores endAt once the crucible has left Active', () => {
    expect(getCrucibleStatusBadge(CrucibleStatus.Completed, sevenDayRun(-1), now).label).toBe(
      'Completed'
    );
  });
});

describe('getCruciblePrizeWinners', () => {
  const prizePositions = [
    { position: 1, percentage: 50 },
    { position: 2, percentage: 30 },
    { position: 3, percentage: 20 },
  ];
  const place = (entryId: number, userId: number, position: number) => ({
    entryId,
    userId,
    position,
  });
  const winners = (placed: ReturnType<typeof place>[], positions = prizePositions) =>
    getCruciblePrizeWinners({ placed, prizePositions: positions, totalPrizePool: 1000 }).map(
      (w) => [w.entryId, w.prizePlace, w.prizeAmount]
    );

  it("gives a creator's best placing their one prize and moves the next creators up", () => {
    expect(
      winners([place(1, 10, 1), place(2, 10, 2), place(3, 10, 3), place(4, 11, 4), place(5, 12, 5)])
    ).toEqual([
      [1, 1, 500],
      [4, 2, 300],
      [5, 3, 200],
    ]);
  });

  it('reads placings in position order, whatever order they arrive in', () => {
    expect(winners([place(5, 12, 5), place(2, 10, 2), place(4, 11, 4), place(1, 10, 1)])).toEqual([
      [1, 1, 500],
      [4, 2, 300],
      [5, 3, 200],
    ]);
  });

  it('splits the unfilled prizes among the creators there are', () => {
    expect(winners([place(1, 10, 1), place(2, 10, 2), place(3, 11, 3)])).toEqual([
      [1, 1, 625],
      [3, 2, 375],
    ]);
  });

  it('pays no one for a prize place the crucible did not configure', () => {
    const gapped = [
      { position: 1, percentage: 60 },
      { position: 3, percentage: 40 },
    ];
    expect(winners([place(1, 10, 1), place(2, 11, 2), place(3, 12, 3)], gapped)).toEqual([
      [1, 1, 600],
      [3, 3, 400],
    ]);
  });

  it('pays nobody without placings or prize places', () => {
    expect(winners([])).toEqual([]);
    expect(winners([place(1, 10, 1)], [])).toEqual([]);
  });
});

describe('getCruciblePrizeAmount', () => {
  const prizePositions = [
    { position: 1, percentage: 50 },
    { position: 2, percentage: 30 },
    { position: 3, percentage: 20 },
  ];
  const amounts = (entryCount: number, positions = prizePositions) =>
    [1, 2, 3].map((position) =>
      getCruciblePrizeAmount({
        position,
        prizePositions: positions,
        entryCount,
        totalPrizePool: 1000,
      })
    );

  it('pays each place its own share when every place is filled', () => {
    expect(amounts(10)).toEqual([500, 300, 200]);
  });

  it('hands an unfilled place to the winners pro rata', () => {
    expect(amounts(2)).toEqual([625, 375, 0]);
    expect(amounts(1)).toEqual([1000, 0, 0]);
  });

  it('splits evenly when every filled place is 0%, rather than paying NaN', () => {
    const backLoaded = [
      { position: 1, percentage: 0 },
      { position: 2, percentage: 0 },
      { position: 3, percentage: 100 },
    ];
    expect(amounts(2, backLoaded)).toEqual([500, 500, 0]);
  });

  it('leaves a split that never reached 100% short by the same remainder', () => {
    const short = [
      { position: 1, percentage: 60 },
      { position: 2, percentage: 20 },
    ];
    expect(amounts(2, short).slice(0, 2)).toEqual([600, 200]);
    expect(amounts(1, short)[0]).toBe(800);
  });
});

describe('getCrucibleMinVotes', () => {
  it('asks for 75% of the average votes per entry, rounded up', () => {
    // Average 14 → 10.5, and a vote count is whole, so 11.
    expect(getCrucibleMinVotes({ totalVotes: 56, entryCount: 4 })).toBe(11);
  });

  it('does not round an exact 75% up to the next vote', () => {
    // Average 12 → exactly 9.
    expect(getCrucibleMinVotes({ totalVotes: 48, entryCount: 4 })).toBe(9);
  });

  it('asks for nothing when nobody has voted or nobody has entered', () => {
    expect(getCrucibleMinVotes({ totalVotes: 0, entryCount: 5 })).toBe(0);
    expect(getCrucibleMinVotes({ totalVotes: 0, entryCount: 0 })).toBe(0);
  });
});

describe('isCrucibleFinalStretch', () => {
  const startAt = new Date('2026-10-01T00:00:00Z');
  const endAt = new Date('2026-10-02T00:00:00Z'); // 24h, so the last 20% is 4.8h
  const at = (iso: string) => isCrucibleFinalStretch({ startAt, endAt, now: new Date(iso) });

  it('is false while more than a fifth of the crucible is left', () => {
    expect(at('2026-10-01T19:00:00Z')).toBe(false);
  });

  it('is true inside the last fifth', () => {
    expect(at('2026-10-01T19:30:00Z')).toBe(true);
  });

  it('is false once the crucible has ended', () => {
    expect(at('2026-10-02T00:00:01Z')).toBe(false);
  });

  it('is false without both dates', () => {
    expect(isCrucibleFinalStretch({ startAt: null, endAt, now: new Date() })).toBe(false);
    expect(isCrucibleFinalStretch({ startAt, endAt: null, now: new Date() })).toBe(false);
  });

  it("uses the crucible's own share when given one", () => {
    // 40% of 24h is 9.6h: from 14:24.
    const at40 = (iso: string) =>
      isCrucibleFinalStretch({ startAt, endAt, percent: 40, now: new Date(iso) });
    expect(at40('2026-10-01T14:00:00Z')).toBe(false);
    expect(at40('2026-10-01T14:30:00Z')).toBe(true);
  });
});

describe('crucible entry cutoff', () => {
  // The page and modal gate on these; without them a crucible reads as open to the end.
  it('is read by the crucible selector', () => {
    expect(crucibleDetailSelect).toMatchObject({
      startAt: true,
      endAt: true,
      entryWarningPercent: true,
      entryCutoffPercent: true,
    });
  });

  const startAt = new Date('2026-10-01T00:00:00Z');
  const endAt = new Date('2026-10-02T00:00:00Z'); // 24h, so 10% is 2.4h: entries close at 21:36
  const window = (entryCutoffPercent: number) => ({ startAt, endAt, entryCutoffPercent });

  it('closes entries the cutoff share of the run before the end', () => {
    expect(getCrucibleEntriesCloseAt(window(10))).toEqual(new Date('2026-10-01T21:36:00Z'));
  });

  it('is open until the close time and closed from it', () => {
    expect(areCrucibleEntriesClosed(window(10), new Date('2026-10-01T21:35:59Z'))).toBe(false);
    expect(areCrucibleEntriesClosed(window(10), new Date('2026-10-01T21:36:00Z'))).toBe(true);
  });

  it('with no cutoff, closes only at the end', () => {
    expect(getCrucibleEntriesCloseAt(window(0))).toEqual(endAt);
    expect(areCrucibleEntriesClosed(window(0), new Date('2026-10-01T23:59:59Z'))).toBe(false);
    expect(areCrucibleEntriesClosed(window(0), endAt)).toBe(true);
  });

  it('without a start, ignores the cutoff and closes at the end', () => {
    const noStart = { startAt: null, endAt, entryCutoffPercent: 10 };
    expect(areCrucibleEntriesClosed(noStart, new Date('2026-10-01T23:00:00Z'))).toBe(false);
    expect(areCrucibleEntriesClosed(noStart, new Date('2026-10-02T00:00:01Z'))).toBe(true);
  });

  it('never closes a crucible with no end', () => {
    expect(areCrucibleEntriesClosed({ startAt, endAt: null, entryCutoffPercent: 10 })).toBe(false);
  });
});

describe('rankCrucibleEntries', () => {
  const entry = (id: number, score: number, position: number | null) => ({ id, score, position });

  it('orders a completed crucible by its placings and leaves unplaced entries unranked, last', () => {
    const ranked = rankCrucibleEntries(
      [entry(1, 1560, null), entry(2, 1480, 2), entry(3, 1550, 1)],
      { completed: true }
    );

    expect(ranked.map((e) => [e.id, e.rank])).toEqual([
      [3, 1],
      [2, 2],
      [1, null],
    ]);
  });

  it('ranks a cancelled crucible by score, since nobody was placed', () => {
    const ranked = rankCrucibleEntries([entry(1, 1400, null), entry(2, 1600, null)], {
      completed: false,
    });

    expect(ranked.map((e) => [e.id, e.rank])).toEqual([
      [2, 1],
      [1, 2],
    ]);
  });
});

describe('getCrucibleManageActions', () => {
  const past = new Date(Date.now() - 60_000);
  const future = new Date(Date.now() + 60_000);
  const actions = (
    status: CrucibleStatus,
    endAt: Date | null,
    who: { isCreator?: boolean; isModerator?: boolean }
  ) =>
    getCrucibleManageActions({
      status,
      endAt,
      isCreator: !!who.isCreator,
      isModerator: !!who.isModerator,
    });

  it('offers nothing once a running crucible is past its end, even before it is finalized', () => {
    expect(actions(CrucibleStatus.Active, past, { isModerator: true })).toEqual({
      canEdit: false,
      canCancel: false,
      canRemoveEntries: false,
      canTakeDown: false,
    });
    expect(actions(CrucibleStatus.Active, past, { isCreator: true })).toEqual({
      canEdit: false,
      canCancel: false,
      canRemoveEntries: false,
      canTakeDown: false,
    });
  });

  it('offers a moderator only a takedown on a completed crucible', () => {
    expect(actions(CrucibleStatus.Completed, past, { isModerator: true })).toEqual({
      canEdit: false,
      canCancel: false,
      canRemoveEntries: false,
      canTakeDown: true,
    });
  });

  it('lets a moderator edit, cancel, remove entries from and take down a running crucible', () => {
    expect(actions(CrucibleStatus.Active, future, { isModerator: true })).toEqual({
      canEdit: true,
      canCancel: true,
      canRemoveEntries: true,
      canTakeDown: true,
    });
  });

  it('lets the creator edit and remove entries from a running crucible but cancel only before it starts', () => {
    expect(actions(CrucibleStatus.Active, future, { isCreator: true })).toEqual({
      canEdit: true,
      canCancel: false,
      canRemoveEntries: true,
      canTakeDown: false,
    });
    expect(actions(CrucibleStatus.Pending, future, { isCreator: true })).toEqual({
      canEdit: true,
      canCancel: true,
      canRemoveEntries: false,
      canTakeDown: false,
    });
  });

  it('offers a stranger nothing', () => {
    expect(actions(CrucibleStatus.Active, future, {})).toEqual({
      canEdit: false,
      canCancel: false,
      canRemoveEntries: false,
      canTakeDown: false,
    });
  });

  it('offers the takedown to moderators only, and only once', () => {
    const takenDownAt = new Date();
    for (const status of [CrucibleStatus.Pending, CrucibleStatus.Active, CrucibleStatus.Cancelled])
      expect(actions(status, future, { isCreator: true }).canTakeDown).toBe(false);
    expect(
      getCrucibleManageActions({
        status: CrucibleStatus.Cancelled,
        endAt: future,
        isCreator: false,
        isModerator: true,
        takenDownAt,
      }).canTakeDown
    ).toBe(false);
    expect(actions(CrucibleStatus.Cancelled, future, { isModerator: true }).canTakeDown).toBe(true);
  });

  it('offers removing entries only while it runs, since an upcoming one has none', () => {
    expect(actions(CrucibleStatus.Pending, future, { isModerator: true }).canRemoveEntries).toBe(
      false
    );
  });
});

describe('getCrucibleCountdown', () => {
  const now = new Date('2026-10-01T00:00:00Z');
  const inHours = (h: number) => new Date(now.getTime() + h * 60 * 60 * 1000);
  const countdown = (status: CrucibleStatus, startAt: Date | null, endAt: Date | null) =>
    getCrucibleCountdown({ status, startAt, endAt, now });

  it('counts down to the start of an upcoming crucible', () => {
    expect(countdown(CrucibleStatus.Pending, inHours(45), inHours(69))).toEqual({
      label: 'Starts In',
      value: '1d 21h',
      at: inHours(45),
    });
  });

  it('says it is starting once an upcoming crucible is past its start but not yet opened', () => {
    expect(countdown(CrucibleStatus.Pending, inHours(-0.1), inHours(24))).toMatchObject({
      label: 'Starts In',
      value: 'Starting',
    });
  });

  it('counts down to the end of a running crucible', () => {
    expect(countdown(CrucibleStatus.Active, inHours(-5), inHours(2.5))).toEqual({
      label: 'Time Left',
      value: '2h 30m',
      at: inHours(2.5),
    });
  });

  it('says ended once past the end, finalized or not', () => {
    expect(countdown(CrucibleStatus.Active, inHours(-30), inHours(-1)).value).toBe('Ended');
    expect(countdown(CrucibleStatus.Completed, inHours(-30), inHours(-1)).value).toBe('Ended');
  });
});

describe('getCrucibleTransactionDescription', () => {
  const scanned = (name: string) => ({
    name,
    ingestion: CrucibleIngestionStatus.Scanned,
    textNsfw: false,
  });

  it('names the crucible after the transaction text', () => {
    expect(
      getCrucibleTransactionDescription('Crucible prize - 1st place', scanned('Liminal Stuff'))
    ).toBe('Crucible prize - 1st place: Liminal Stuff');
  });

  it.each([
    ['still under review', { ingestion: CrucibleIngestionStatus.Pending, textNsfw: false }],
    ['blocked by the scan', { ingestion: CrucibleIngestionStatus.Blocked, textNsfw: false }],
    ['flagged as adult text', { ingestion: CrucibleIngestionStatus.Scanned, textNsfw: true }],
  ])('leaves out a name %s', (_, scan) => {
    expect(
      getCrucibleTransactionDescription('Crucible prize - 1st place', { name: 'Bad Name', ...scan })
    ).toBe('Crucible prize - 1st place');
  });

  it('cuts a long name so the whole description fits in 100 characters', () => {
    const description = getCrucibleTransactionDescription(
      'Crucible entry fee refund - crucible cancelled',
      scanned('x'.repeat(100))
    );
    expect(description).toHaveLength(100);
    expect(description.endsWith('x…')).toBe(true);
  });

  it('keeps a name that fits exactly', () => {
    const text = 'Crucible entry fee';
    const name = 'y'.repeat(100 - text.length - 2);
    expect(getCrucibleTransactionDescription(text, scanned(name))).toBe(`${text}: ${name}`);
  });

  it('never splits an emoji when cutting', () => {
    const text = 'Crucible entry fee';
    const room = 100 - text.length - 2;
    const description = getCrucibleTransactionDescription(
      text,
      scanned(`${'z'.repeat(room - 2)}😀😀`)
    );
    expect(description.length).toBeLessThanOrEqual(100);
    expect(description).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe('baseModelMakesMediaType', () => {
  it.each([
    ['SDXL 1.0', MediaType.image, true],
    ['SDXL 1.0', MediaType.video, false],
    ['MiniMax H3', MediaType.image, false],
    ['MiniMax H3', MediaType.video, true],
    ['Grok', MediaType.image, true],
    ['Grok', MediaType.video, true],
    ['Other', MediaType.video, true],
    ['Some Unknown Base', MediaType.video, true],
  ])('%s makes %s: %s', (baseModel, mediaType, expected) => {
    expect(baseModelMakesMediaType(baseModel, mediaType)).toBe(expected);
  });
});

describe('isCrucibleTrackModel', () => {
  it.each([
    ['ACE Audio', MediaType.video, true],
    ['MiniMax H3', MediaType.video, false],
    ['Grok', MediaType.video, false],
    ['Other', MediaType.video, false],
    [undefined, MediaType.video, false],
    ['ACE Audio', MediaType.image, false],
  ])('%s in a %s crucible: %s', (baseModel, contentType, expected) => {
    expect(isCrucibleTrackModel(contentType, baseModel)).toBe(expected);
  });
});

describe('free entries', () => {
  it('the prize pool grows with paid entries only', () => {
    expect(
      getCrucibleTotalPrizePool({ entryFee: 100, paidEntryCount: 2, seededPrizePool: 500 })
    ).toBe(700);
  });

  it("a person's entries are free until they've used their free ones", () => {
    expect(isFreeCrucibleEntry({ entriesSoFar: 0, freeEntriesPerUser: 1 })).toBe(true);
    expect(isFreeCrucibleEntry({ entriesSoFar: 1, freeEntriesPerUser: 1 })).toBe(false);
    expect(isFreeCrucibleEntry({ entriesSoFar: 0, freeEntriesPerUser: 0 })).toBe(false);
  });

  it.each([
    ['nothing used, one selected', 0, 1, 0],
    ['nothing used, three selected: one free, two paid', 0, 3, 200],
    ['the free one used, two selected', 1, 2, 200],
    ['more used than free', 3, 1, 100],
  ])('charges for the paid ones only — %s', (_, entriesSoFar, count, cost) => {
    expect(
      getCrucibleEntriesCost({ entriesSoFar, count, freeEntriesPerUser: 1, entryFee: 100 })
    ).toBe(cost);
  });

  it('charges every entry when none are free', () => {
    expect(
      getCrucibleEntriesCost({ entriesSoFar: 0, count: 2, freeEntriesPerUser: 0, entryFee: 100 })
    ).toBe(200);
  });

  it.each([
    [0, 3, null],
    [1, 3, 'First entry free'],
    [2, 3, 'First 2 entries free'],
    [3, 3, 'Free to enter'],
  ])('labels %i free of %i as %s', (freeEntriesPerUser, entryLimit, label) => {
    expect(getFreeEntriesLabel({ freeEntriesPerUser, entryLimit })).toBe(label);
  });
});

describe('canSeeCrucibleEntryDetails', () => {
  const stranger = { isModerator: false, isOwnEntry: false };

  it.each([CrucibleStatus.Pending, CrucibleStatus.Active])(
    "hides other people's entries from a judge while %s",
    (status) => {
      expect(canSeeCrucibleEntryDetails({ status, ...stranger })).toBe(false);
    }
  );

  it.each([CrucibleStatus.Completed, CrucibleStatus.Cancelled])(
    'reveals every entry once %s',
    (status) => {
      expect(canSeeCrucibleEntryDetails({ status, ...stranger })).toBe(true);
    }
  );

  it('shows an entrant their own entries while running', () => {
    expect(
      canSeeCrucibleEntryDetails({
        status: CrucibleStatus.Active,
        isModerator: false,
        isOwnEntry: true,
      })
    ).toBe(true);
  });

  it('shows moderators every entry while running', () => {
    expect(
      canSeeCrucibleEntryDetails({
        status: CrucibleStatus.Active,
        isModerator: true,
        isOwnEntry: false,
      })
    ).toBe(true);
  });
});

describe('getCreatorFinish', () => {
  it('ranks each creator by their best entry, so extra entries take no extra places', () => {
    const placed = [
      { userId: 3, position: 5 },
      { userId: 1, position: 2 },
      { userId: 3, position: 4 },
      { userId: 2, position: 3 },
      { userId: 1, position: 1 },
    ];

    expect(getCreatorFinish({ placed, userId: 3 })).toEqual({ rank: 3, field: 3 });
    expect(getCreatorFinish({ placed, userId: 1 })).toEqual({ rank: 1, field: 3 });
    expect(getCreatorFinish({ placed, userId: 9 })).toBeNull();
  });
});

describe('getAverageFinishTopPercent', () => {
  it('averages the top percent of each counted field and never reads as top 0%', () => {
    const firstOfMany = { rank: 1, field: 400 };
    expect(getAverageFinishTopPercent([firstOfMany, firstOfMany, firstOfMany])).toBe(1);
    expect(
      getAverageFinishTopPercent([
        { rank: 6, field: 6 },
        { rank: 1, field: 10 },
        { rank: 5, field: 10 },
      ])
    ).toBe(53);
  });

  it('rounds to the nearest percent', () => {
    const firstOfEight = { rank: 1, field: 8 };
    expect(getAverageFinishTopPercent([firstOfEight, firstOfEight, firstOfEight])).toBe(13);
  });
});

describe('getCrucibleJudgingBadge', () => {
  it('shows nothing until the viewer has judged the crucible', () => {
    expect(getCrucibleJudgingBadge(undefined)).toBeNull();
    expect(
      getCrucibleJudgingBadge({ judged: false, available: true, votesUsedUp: false })
    ).toBeNull();
  });

  it('says judging is available while pairs are left', () => {
    expect(
      getCrucibleJudgingBadge({ judged: true, available: true, votesUsedUp: false })
    ).toMatchObject({ kind: 'available', label: 'You have pairs to judge here' });
  });

  it('says caught up once the votes are used up', () => {
    expect(
      getCrucibleJudgingBadge({ judged: true, available: false, votesUsedUp: true })
    ).toMatchObject({ kind: 'caughtUp', label: "You're caught up here" });
  });

  it('shows nothing when no pairs are left only because entries are hidden', () => {
    expect(
      getCrucibleJudgingBadge({ judged: true, available: false, votesUsedUp: false })
    ).toBeNull();
  });
});

describe('getContentLevelRange', () => {
  const { PG, PG13, R, X, XXX } = { PG: 1, PG13: 2, R: 4, X: 8, XXX: 16 };

  it('collapses an unbroken run into one range, keyed to the highest level', () => {
    expect(getContentLevelRange(PG | PG13 | R | X | XXX)).toEqual({ label: 'PG–XXX', level: XXX });
    expect(getContentLevelRange(R | X)).toEqual({ label: 'R–X', level: X });
  });

  it('keeps a single level as itself', () => {
    expect(getContentLevelRange(PG13)).toEqual({ label: 'PG-13', level: PG13 });
  });

  it('refuses a run with a gap, which a range would misstate', () => {
    expect(getContentLevelRange(PG | X)).toBeNull();
  });

  it('returns nothing for no displayable level', () => {
    expect(getContentLevelRange(0)).toBeNull();
  });
});

describe('getCrucibleTimeAdjustedMinVotes', () => {
  const HOUR = 3_600_000;
  const startAt = new Date('2026-01-01T00:00:00Z');
  const endAt = new Date(startAt.getTime() + 100 * HOUR);
  const at = (hours: number) => new Date(startAt.getTime() + hours * HOUR);

  it('asks less of a late entry than an early one', () => {
    // Exposures 100h and 20h: expected 500 and 100 of 600 votes. The early entry's 375 is capped
    // at the old bar, 75% of the 300 average.
    const bars = getCrucibleTimeAdjustedMinVotes(
      [
        { voteCount: 500, createdAt: at(0) },
        { voteCount: 100, createdAt: at(80) },
      ],
      { startAt, endAt }
    );
    expect(bars).toEqual([225, 75]);
  });

  it('never asks more than the old bar of an entry that was live longer than the rest', () => {
    const entries = [
      { voteCount: 32, createdAt: at(0) },
      { voteCount: 14, createdAt: at(90) },
      { voteCount: 14, createdAt: at(90) },
    ];
    const oldBar = getCrucibleMinVotes({ totalVotes: 60, entryCount: 3 });
    const bars = getCrucibleTimeAdjustedMinVotes(entries, { startAt, endAt });
    // The early entry's share alone would be 38.
    expect(bars[0]).toBe(oldBar);
    expect(Math.max(...bars)).toBeLessThanOrEqual(oldBar);
  });

  it('floors a last-hour entry at the minimum', () => {
    const [early, late] = getCrucibleTimeAdjustedMinVotes(
      [
        { voteCount: 990, createdAt: at(0) },
        { voteCount: 10, createdAt: at(99) },
      ],
      { startAt, endAt }
    );
    expect(early).toBeGreaterThan(CRUCIBLE_MIN_VOTES_FLOOR);
    expect(late).toBe(CRUCIBLE_MIN_VOTES_FLOOR);
  });

  it('never makes the floor stricter than the old bar in a low-vote crucible', () => {
    const entries = [
      { voteCount: 6, createdAt: at(0) },
      { voteCount: 4, createdAt: at(99) },
    ];
    const bars = getCrucibleTimeAdjustedMinVotes(entries, { startAt, endAt });
    const oldBar = getCrucibleMinVotes({ totalVotes: 10, entryCount: 2 });
    expect(oldBar).toBeLessThan(CRUCIBLE_MIN_VOTES_FLOOR);
    expect(bars[1]).toBe(oldBar);
  });

  it('falls back to the old bar when nobody was live', () => {
    const bars = getCrucibleTimeAdjustedMinVotes(
      [
        { voteCount: 80, createdAt: at(100) },
        { voteCount: 40, createdAt: at(120) },
      ],
      { startAt, endAt }
    );
    const oldBar = getCrucibleMinVotes({ totalVotes: 120, entryCount: 2 });
    expect(bars).toEqual([oldBar, oldBar]);
  });

  it('counts an entry created before the start from the start', () => {
    const bars = getCrucibleTimeAdjustedMinVotes(
      [
        { voteCount: 200, createdAt: at(-50) },
        { voteCount: 200, createdAt: at(0) },
      ],
      { startAt, endAt }
    );
    expect(bars[0]).toBe(bars[1]);
  });

  it('does not round an exact 75% up', () => {
    // Equal exposure: each expects 100 of 200 votes, so exactly 75.
    const bars = getCrucibleTimeAdjustedMinVotes(
      [
        { voteCount: 100, createdAt: at(0) },
        { voteCount: 100, createdAt: at(0) },
      ],
      { startAt, endAt }
    );
    expect(bars).toEqual([75, 75]);
  });

  it('treats a missing start as the entry time', () => {
    const bars = getCrucibleTimeAdjustedMinVotes(
      [
        { voteCount: 100, createdAt: at(0) },
        { voteCount: 100, createdAt: at(50) },
      ],
      { startAt: null, endAt }
    );
    // Exposures 100h and 50h: expected 133.33 and 66.67 of 200 votes, 75% of each is 100 and 50;
    // the first is capped at the old bar, 75.
    expect(bars).toEqual([75, 50]);
  });

  it('returns nothing for no entries', () => {
    expect(getCrucibleTimeAdjustedMinVotes([], { startAt, endAt })).toEqual([]);
  });
});

describe('getCrucibleLiveMinVotes', () => {
  const HOUR = 3_600_000;
  const startAt = new Date('2026-01-01T00:00:00Z');
  const endAt = new Date(startAt.getTime() + 100 * HOUR);
  const at = (hours: number) => new Date(startAt.getTime() + hours * HOUR);

  it('projects the vote rate so far over the time left', () => {
    // 400 votes over 50 entry-hours so far is 8/h; 50h left expects 400, 75% is 300.
    expect(
      getCrucibleLiveMinVotes({
        entries: [{ voteCount: 400, createdAt: at(0) }],
        startAt,
        endAt,
        now: at(50),
      })
    ).toBe(300);
  });

  it('asks less the later it is', () => {
    const entries = [{ voteCount: 400, createdAt: at(0) }];
    const early = getCrucibleLiveMinVotes({ entries, startAt, endAt, now: at(50) });
    const late = getCrucibleLiveMinVotes({ entries, startAt, endAt, now: at(75) });
    expect(late).toBeLessThan(early);
  });

  it('never asks more than the old bar early in the run', () => {
    // 10h in, 90h left would project 3600 votes, but the old bar is 75% of the 400 so far.
    expect(
      getCrucibleLiveMinVotes({
        entries: [{ voteCount: 400, createdAt: at(0) }],
        startAt,
        endAt,
        now: at(10),
      })
    ).toBe(getCrucibleMinVotes({ totalVotes: 400, entryCount: 1 }));
  });

  it('floors at the minimum when little time is left', () => {
    expect(
      getCrucibleLiveMinVotes({
        entries: [{ voteCount: 1000, createdAt: at(0) }],
        startAt,
        endAt,
        now: at(99),
      })
    ).toBe(CRUCIBLE_MIN_VOTES_FLOOR);
  });

  it('caps the floor at the old bar when votes are scarce', () => {
    expect(
      getCrucibleLiveMinVotes({
        entries: [{ voteCount: 4, createdAt: at(0) }],
        startAt,
        endAt,
        now: at(99),
      })
    ).toBe(getCrucibleMinVotes({ totalVotes: 4, entryCount: 1 }));
  });

  it('returns the old bar when no entry has been live yet', () => {
    const entries = [{ voteCount: 40, createdAt: at(10) }];
    expect(getCrucibleLiveMinVotes({ entries, startAt, endAt, now: at(10) })).toBe(
      getCrucibleMinVotes({ totalVotes: 40, entryCount: 1 })
    );
  });

  it('is zero with no entries', () => {
    expect(getCrucibleLiveMinVotes({ entries: [], startAt, endAt, now: at(10) })).toBe(0);
  });
});

describe('getCrucibleEditEngine', () => {
  const pg = { id: 1, url: 'u', type: 'image', nsfwLevel: 1 } as const;
  const r = { ...pg, nsfwLevel: 4 } as const;

  it('edits on the required model when its base model can edit', () => {
    expect(getCrucibleEditEngine([{ baseModel: 'Fibo 2.0', modelVersionId: 77 }], pg)).toEqual({
      workflow: 'img2img:edit',
      baseModel: 'Fibo 2.0',
      modelVersionId: 77,
    });
  });

  it('skips a required model that cannot edit and takes the next that can', () => {
    expect(
      getCrucibleEditEngine(
        [
          { baseModel: 'SD 1.5', modelVersionId: 1 },
          { baseModel: 'Fibo 2.0', modelVersionId: 2 },
        ],
        pg
      )?.modelVersionId
    ).toBe(2);
  });

  it('is undefined when no required model can edit, so the default engine runs', () => {
    expect(getCrucibleEditEngine([{ baseModel: 'SD 1.5', modelVersionId: 1 }], pg)).toBeUndefined();
    expect(getCrucibleEditEngine([], pg)).toBeUndefined();
  });

  it('is undefined for a mature image, so it never reaches an external provider that refuses it', () => {
    expect(
      getCrucibleEditEngine([{ baseModel: 'Fibo 2.0', modelVersionId: 77 }], r)
    ).toBeUndefined();
  });
});
