import { describe, expect, it, vi } from 'vitest';
import type { EventScoring } from '~/server/events/base.event';

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: undefined }));

const { changedHats, refereeQueryParams, refereeTotals, refereeWindow } = await import(
  '~/server/events/points/referee'
);
const { eventPointsRefereeSql, eventPointsRefereeUsersSql } = await import(
  '~/server/events/points/referee.sql'
);
const { diffHats } = await import('~/server/events/points/sync');
const { REFEREE_FULL_PLAN, inQuietHours } = await import('~/server/events/points/referee-shards');
const { liveBucketRange } = await import('~/server/events/points/read');
const { LIVE_BUCKET_MS, LIVE_BUCKET_TTL_S, liveBucket, hatTopicId, parseHatField, hatField } =
  await import('~/server/events/points/keys');

const scoring = {
  capPerActorPerOwnerPerDay: 50,
  types: {},
  newAccountDays: 7,
  finalizeAfterMs: 0,
} satisfies EventScoring;
const EVENT = {
  name: 'e',
  previewFrom: new Date('2026-10-09T00:00:00.000Z'),
  startDate: new Date('2026-11-01T00:00:00.000Z'),
  endDate: new Date('2026-12-01T00:00:00.000Z'),
  teams: [],
  scoring,
};

describe('refereeWindow', () => {
  it('settles to a bucket boundary at least ten minutes back', () => {
    const { start, cut } = refereeWindow(EVENT, 'live', new Date('2026-11-05T12:07:30.000Z'));
    expect(start.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(cut.toISOString()).toBe('2026-11-05T11:55:00.000Z');
  });

  it('never settles past the season end: the preview stops at the launch', () => {
    const { start, cut } = refereeWindow(EVENT, 'preview', new Date('2026-11-01T03:00:00.000Z'));
    expect(start.toISOString()).toBe('2026-10-09T00:00:00.000Z');
    expect(cut.toISOString()).toBe('2026-11-01T00:00:00.000Z');
  });

  it('never settles adds past the end of the live season either', () => {
    const { cut } = refereeWindow(EVENT, 'live', new Date('2026-12-01T12:07:00.000Z'));
    expect(cut.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  // The winner is decided on the totals after the finalize window, so a takedown inside it must
  // still net out its add, whichever day that add was on.
  describe('after the live season ends', () => {
    const FINALIZING = { ...EVENT, scoring: { ...scoring, finalizeAfterMs: 24 * 60 * 60 * 1000 } };

    it('settles removals on through the finalize window, and recomputes the whole season', () => {
      const { cut, removeCut, recomputeFrom } = refereeWindow(
        FINALIZING,
        'live',
        new Date('2026-12-01T12:07:00.000Z'),
        Date.parse('2026-12-01T11:07:00.000Z')
      );
      expect(cut.toISOString()).toBe('2026-12-01T00:00:00.000Z');
      expect(removeCut.toISOString()).toBe('2026-12-01T11:55:00.000Z');
      expect(recomputeFrom.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    });

    it('settles removals up to the close of the finalize window, and no further', () => {
      const { removeCut } = refereeWindow(FINALIZING, 'live', new Date('2026-12-02T05:00:00.000Z'));
      expect(removeCut.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    });

    // The winner is named on the first final run, so final must mean every removal is in.
    it('is final only from the first run that settles the whole finalize window', () => {
      const close = new Date('2026-12-02T00:00:00.000Z').getTime();
      for (let minute = -60; minute <= 60; minute++) {
        const run = new Date(close + minute * 60 * 1000);
        // The whole-season settles since the end have landed, the last an hour back.
        const landed = run.getTime() - 60 * 60 * 1000;
        const { removeCut, final } = refereeWindow(FINALIZING, 'live', run, landed);
        expect(final, run.toISOString()).toBe(minute >= 10);
        if (final) expect(removeCut.getTime(), run.toISOString()).toBe(close);
      }
    });

    // A winner named on totals with takedowns not netted cannot be taken back.
    describe('while the whole-season settle is falling back', () => {
      const at = (time: string, landed?: string, failed = '2026-12-01T00:07:00.000Z') =>
        refereeWindow(
          FINALIZING,
          'live',
          new Date(time),
          landed ? Date.parse(landed) : undefined,
          Date.parse(failed),
          false,
          { shards: 4, perRun: 4 }
        );

      it('holds final past the close for a run plus two hours, then gives it flagged', () => {
        expect(at('2026-12-02T00:10:00.000Z')).toMatchObject({ full: false, final: false });
        expect(at('2026-12-02T02:59:00.000Z').final).toBe(false);
        expect(at('2026-12-02T05:10:00.000Z')).toMatchObject({
          full: false,
          final: true,
          finalOnFallback: true,
        });
      });

      // Landed, and a later one failed: this run is on the hourly window.
      it('gives final unflagged once a whole-season settle up to the close has landed', () => {
        const failed = '2026-12-02T00:40:00.000Z';
        expect(at('2026-12-02T01:10:00.000Z', '2026-12-02T00:10:00.000Z', failed)).toMatchObject({
          full: false,
          final: true,
          finalOnFallback: false,
        });
        // One that settled to before the close missed the window's last removals.
        expect(at('2026-12-02T01:10:00.000Z', '2026-12-02T00:09:00.000Z', failed)).toMatchObject({
          full: false,
          final: false,
        });
      });

      // A whole-season queue opened at the close takes shards / perRun runs to land.
      it('holds final for as many more hours as a queue takes to land', () => {
        const hold = (time: string) =>
          refereeWindow(
            FINALIZING,
            'live',
            new Date(time),
            undefined,
            Date.parse('2026-12-01T00:07:00.000Z'),
            true,
            { shards: 16, perRun: 4 }
          ).final;
        expect(hold('2026-12-02T05:59:00.000Z')).toBe(false);
        expect(hold('2026-12-02T06:00:00.000Z')).toBe(true);
      });

      // The plan's queue runs only in quiet hours, so the hold waits for the window before it
      // counts the queue's runs, plus one spare to make up a failed step: 03:00 to 06:00 after a
      // midnight close, then 03:00 the next night, then three hours.
      it('holds final until a queue in quiet hours could land with one step made up, plus three hours', () => {
        const hold = (time: string) =>
          refereeWindow(
            FINALIZING,
            'live',
            new Date(time),
            undefined,
            Date.parse('2026-12-01T00:07:00.000Z')
          );
        expect(hold('2026-12-03T05:59:00.000Z').final).toBe(false);
        expect(hold('2026-12-03T06:00:00.000Z')).toMatchObject({
          final: true,
          finalOnFallback: true,
        });
      });

      it('gives final on a run that is itself whole-season', () => {
        expect(at('2026-12-02T03:10:00.000Z')).toMatchObject({
          full: true,
          final: true,
          finalOnFallback: false,
        });
      });
    });

    it('runs whole-season shards from 03:00 to before 07:00 UTC only', () => {
      const quiet = (time: string) => inQuietHours(REFEREE_FULL_PLAN, new Date(time));
      expect(quiet('2026-11-30T02:59:59.999Z')).toBe(false);
      expect(quiet('2026-11-30T03:00:00.000Z')).toBe(true);
      expect(quiet('2026-11-30T06:59:59.999Z')).toBe(true);
      expect(quiet('2026-11-30T07:00:00.000Z')).toBe(false);
    });

    it('is never final mid-season or in the preview', () => {
      expect(refereeWindow(FINALIZING, 'live', new Date('2026-11-05T12:07:00.000Z')).final).toBe(
        false
      );
      expect(refereeWindow(FINALIZING, 'preview', new Date('2026-12-05T00:00:00.000Z')).final).toBe(
        false
      );
    });

    it('recomputes the whole season from the first run whose cut reaches the end', () => {
      const at = (time: string) => refereeWindow(FINALIZING, 'live', new Date(time)).recomputeFrom;
      expect(at('2026-12-01T00:10:00.000Z').toISOString()).toBe('2026-11-01T00:00:00.000Z');
      expect(at('2026-11-30T23:59:00.000Z').toISOString()).toBe('2026-11-29T00:00:00.000Z');
    });
  });

  // A short finalize window: removals run on to its close and stop there, and never stop before
  // the adds do.
  it('settles removals to the close of a short finalize window', () => {
    const at = (finalizeAfterMs: number, time: string) =>
      refereeWindow({ ...EVENT, scoring: { ...scoring, finalizeAfterMs } }, 'live', new Date(time));
    for (const finalizeAfterMs of [0, 30 * 60 * 1000]) {
      const before = at(finalizeAfterMs, '2026-11-30T23:40:00.000Z');
      expect(before.removeCut, `${finalizeAfterMs}`).toEqual(before.cut);
    }
    expect(at(0, '2026-12-01T12:07:00.000Z').removeCut.toISOString()).toBe(
      '2026-12-01T00:00:00.000Z'
    );
    expect(at(30 * 60 * 1000, '2026-12-01T12:07:00.000Z').removeCut.toISOString()).toBe(
      '2026-12-01T00:30:00.000Z'
    );
  });

  it('settles removals to the same cut as adds while the season runs, and in the preview', () => {
    const live = refereeWindow(EVENT, 'live', new Date('2026-11-05T12:07:30.000Z'));
    expect(live.removeCut).toEqual(live.cut);
    const preview = refereeWindow(
      { ...EVENT, scoring: { ...scoring, finalizeAfterMs: 24 * 60 * 60 * 1000 } },
      'preview',
      new Date('2026-11-01T03:00:00.000Z')
    );
    expect(preview.removeCut.toISOString()).toBe('2026-11-01T00:00:00.000Z');
  });

  it('recomputes from the day before the cut on an hourly run', () => {
    const { recomputeFrom } = refereeWindow(EVENT, 'live', new Date('2026-11-05T12:07:30.000Z'));
    expect(recomputeFrom.toISOString()).toBe('2026-11-04T00:00:00.000Z');
  });

  // Just after midnight the cut is still on the previous day, so that day is the one still open.
  it('counts back from the cut’s day, not the clock’s, just after midnight', () => {
    const { cut, recomputeFrom } = refereeWindow(
      EVENT,
      'live',
      new Date('2026-11-05T00:07:00.000Z')
    );
    expect(cut.toISOString()).toBe('2026-11-04T23:55:00.000Z');
    expect(recomputeFrom.toISOString()).toBe('2026-11-03T00:00:00.000Z');
  });

  it('recomputes the whole season on the 03:00 UTC run, and only then once it has landed', () => {
    const landed = Date.parse('2026-11-05T03:20:00.000Z');
    const at = (time: string) =>
      refereeWindow(EVENT, 'live', new Date(time), landed).recomputeFrom.toISOString();
    expect(at('2026-11-05T03:07:00.000Z')).toBe('2026-11-01T00:00:00.000Z');
    expect(at('2026-11-05T02:59:00.000Z')).toBe('2026-11-04T00:00:00.000Z');
    expect(at('2026-11-05T04:00:00.000Z')).toBe('2026-11-04T00:00:00.000Z');
  });

  it('recomputes the whole season the hour after, when none has landed since 03:00 UTC', () => {
    const at = (time: string, lastFullAt?: string) =>
      refereeWindow(
        EVENT,
        'live',
        new Date(time),
        lastFullAt ? Date.parse(lastFullAt) : undefined
      ).recomputeFrom.toISOString();
    // The last one landed the night before: 03:00 today failed.
    expect(at('2026-11-05T04:07:00.000Z', '2026-11-04T03:20:00.000Z')).toBe(
      '2026-11-01T00:00:00.000Z'
    );
    expect(at('2026-11-05T04:07:00.000Z')).toBe('2026-11-01T00:00:00.000Z');
    // Once only: the hour after that is hourly again.
    expect(at('2026-11-05T05:07:00.000Z', '2026-11-04T03:20:00.000Z')).toBe(
      '2026-11-04T00:00:00.000Z'
    );
  });

  // A whole-season settle that cannot fit must not leave the ended season unsettled: the runs fall
  // back to the hourly window, and the nightly hour keeps trying the whole season.
  describe('after the season ends, when a whole-season settle fails or does not land', () => {
    const SEASON_START = '2026-11-01T00:00:00.000Z';
    const HOURLY_FROM = '2026-11-30T00:00:00.000Z';
    const at = (time: string, landed?: string, failed?: string) =>
      refereeWindow(
        EVENT,
        'live',
        new Date(time),
        landed ? Date.parse(landed) : undefined,
        failed ? Date.parse(failed) : undefined
      ).recomputeFrom.toISOString();

    it('recomputes the whole season until three hours past the end, if none has landed', () => {
      expect(at('2026-12-01T00:10:00.000Z')).toBe(SEASON_START);
      expect(at('2026-12-01T02:59:00.000Z')).toBe(SEASON_START);
      expect(at('2026-12-01T05:07:00.000Z')).toBe(HOURLY_FROM);
    });

    it('keeps recomputing the whole season while the last one since the end has landed', () => {
      expect(at('2026-12-01T05:07:00.000Z', '2026-12-01T01:07:00.000Z')).toBe(SEASON_START);
      // One that landed before the end is not one since.
      expect(at('2026-12-01T05:07:00.000Z', '2026-11-30T03:20:00.000Z')).toBe(HOURLY_FROM);
    });

    it('falls back to the hourly window from the run after one fails', () => {
      expect(at('2026-12-01T01:07:00.000Z', undefined, '2026-12-01T00:07:00.000Z')).toBe(
        HOURLY_FROM
      );
      expect(
        at('2026-12-01T06:07:00.000Z', '2026-12-01T01:07:00.000Z', '2026-12-01T02:07:00.000Z')
      ).toBe(HOURLY_FROM);
      // A failure before the end, or older than the last that landed, does not count.
      expect(at('2026-12-01T01:07:00.000Z', undefined, '2026-11-30T03:07:00.000Z')).toBe(
        SEASON_START
      );
      expect(
        at('2026-12-01T06:07:00.000Z', '2026-12-01T02:07:00.000Z', '2026-12-01T01:07:00.000Z')
      ).toBe(SEASON_START);
    });

    it('still tries the whole season at 03:00 UTC, and the hour after, while falling back', () => {
      const failed = '2026-12-01T00:07:00.000Z';
      expect(at('2026-12-02T03:07:00.000Z', undefined, failed)).toBe(SEASON_START);
      expect(at('2026-12-02T04:07:00.000Z', undefined, failed)).toBe(SEASON_START);
      expect(at('2026-12-02T05:07:00.000Z', undefined, failed)).toBe(HOURLY_FROM);
    });
  });

  it('never recomputes from before the season start', () => {
    const { recomputeFrom } = refereeWindow(EVENT, 'live', new Date('2026-11-01T12:07:00.000Z'));
    expect(recomputeFrom.toISOString()).toBe('2026-11-01T00:00:00.000Z');
  });
});

// The queries' placeholders are only checked by a real ClickHouse (scripts/check-event-points-sql.mjs),
// so a param renamed on one side would otherwise surface only in production.
describe('referee query params', () => {
  const placeholders = (sql: string) =>
    new Map([...sql.matchAll(/\{(\w+):([^}]+)\}/g)].map(([, name, type]) => [name, type]));
  const params = refereeQueryParams(
    {
      ...EVENT,
      scoring: { ...scoring, types: { view: { weight: 1, once: 'day', entities: ['Image'] } } },
    },
    refereeWindow(EVENT, 'live', new Date('2026-11-05T12:07:30.000Z')),
    undefined,
    { hidden: [{ id: 1, fromMs: 0 }], newAccountMinId: 2 }
  );

  it('supplies every placeholder in both queries, and nothing neither uses', () => {
    const used = new Map([
      ...placeholders(eventPointsRefereeSql),
      ...placeholders(eventPointsRefereeUsersSql),
    ]);
    expect(used.size).toBeGreaterThan(5);
    for (const sql of [eventPointsRefereeSql, eventPointsRefereeUsersSql])
      for (const name of placeholders(sql).keys()) expect(Object.keys(params)).toContain(name);
    expect(Object.keys(params).sort()).toEqual([...used.keys()].sort());
  });

  it('weights each type by its live weight, aligned with the types, falling back to the config', () => {
    const withWeights = refereeQueryParams(
      {
        ...EVENT,
        scoring: {
          ...scoring,
          types: {
            view: { weight: 1, once: 'day', entities: ['Image'] },
            reaction: { weight: 5, once: 'event', entities: ['Image'] },
            remix: { weight: 25, once: 'event', entities: ['Image'] },
          },
        },
      },
      refereeWindow(EVENT, 'live', new Date('2026-11-05T12:07:30.000Z')),
      { reaction: '7', remix: 'not a number' },
      { hidden: [], newAccountMinId: 1 }
    );
    expect(withWeights.types).toEqual(['view', 'reaction', 'remix']);
    expect(withWeights.weights).toEqual([1, 7, 25]);
    expect(withWeights.dailyTypes).toEqual(['view']);
  });

  it('bounds adds by the cut and removals by the removal cut', () => {
    const finalizing = { ...EVENT, scoring: { ...scoring, finalizeAfterMs: 24 * 60 * 60 * 1000 } };
    const ended = refereeQueryParams(
      finalizing,
      refereeWindow(finalizing, 'live', new Date('2026-12-01T12:07:00.000Z')),
      undefined,
      { hidden: [], newAccountMinId: 1 }
    );
    expect({ cut: ended.cut, removeCut: ended.removeCut }).toEqual({
      cut: '2026-12-01 00:00:00.000',
      removeCut: '2026-12-01 11:55:00.000',
    });
  });

  it('passes an array for every Array placeholder and a scalar otherwise', () => {
    const used = new Map([
      ...placeholders(eventPointsRefereeSql),
      ...placeholders(eventPointsRefereeUsersSql),
    ]);
    for (const [name, type] of used)
      expect([name, Array.isArray(params[name as keyof typeof params])]).toEqual([
        name,
        type.startsWith('Array('),
      ]);
  });
});

const row = (
  userId: number,
  cosmeticId: number,
  team: string,
  points: number,
  day = '2026-11-02'
) => ({
  day,
  userId,
  cosmeticId,
  claimKey: 'claimed',
  team,
  points,
  views: 0,
  reactions: 0,
  comments: 0,
  stickers: 0,
  remixes: 0,
  modelLikes: 0,
});

describe('refereeTotals', () => {
  it('sums every day of the season per hat, team and owner', () => {
    const totals = refereeTotals([
      row(1, 7, 'Yellow', 10),
      row(1, 7, 'Yellow', 5, '2026-11-03'),
      row(1, 8, 'Yellow', 2),
      row(2, 7, 'Blue', 4),
    ]);
    expect(Object.fromEntries(totals.hat)).toEqual({
      '1:7:claimed': 15,
      '1:8:claimed': 2,
      '2:7:claimed': 4,
    });
    expect(Object.fromEntries(totals.team)).toEqual({ Yellow: 17, Blue: 4 });
    expect(Object.fromEntries(totals.owner)).toEqual({ '1': 17, '2': 4 });
  });

  // finalDayTotals' rows have no day: the final days' sums go in beside the recomputed rows.
  it('sums each type of count per hat across the final days and the recomputed rows', () => {
    const { day: _day, ...final } = {
      ...row(1, 7, 'Yellow', 40),
      views: 10,
      reactions: 2,
      comments: 3,
      stickers: 4,
      remixes: 5,
      modelLikes: 6,
    };
    const totals = refereeTotals([
      final,
      { ...row(1, 7, 'Yellow', 9), views: 1, reactions: 1 },
      { ...row(2, 7, 'Blue', 5), comments: 1 },
    ]);
    expect(Object.fromEntries(totals.count)).toEqual({
      'view:1:7:claimed': 11,
      'reaction:1:7:claimed': 3,
      'comment:1:7:claimed': 3,
      'sticker:1:7:claimed': 4,
      'remix:1:7:claimed': 5,
      'modelLike:1:7:claimed': 6,
      'comment:2:7:claimed': 1,
    });
  });
});

describe('changedHats', () => {
  it('reports a hat only when the shown total moves: settled live points already shown are not a change', () => {
    const changed = changedHats(
      { a: '10', b: '5', gone: '3' },
      [{ a: '5' }, { c: '1' }],
      new Map([
        ['a', 15], // 10 + 5 live: same total, no push
        ['b', 4], // a correction down
        ['c', 1], // came from live only, unchanged
      ])
    );
    expect(changed.sort()).toEqual(['b', 'gone']);
  });
});

describe('diffHats', () => {
  it('writes new and changed hats and removes the ones that came off', () => {
    expect(
      diffHats(
        { 'Image:1': 'a', 'Image:2': 'b', 'Image:3': 'c' },
        new Map([
          ['Image:1', 'a'],
          ['Image:2', 'B'],
          ['Image:4', 'd'],
        ])
      )
    ).toEqual({
      set: [
        ['Image:2', 'B'],
        ['Image:4', 'd'],
      ],
      remove: ['Image:3'],
    });
  });
});

describe('liveBucketRange', () => {
  it('reads from the cut to now, and back no further than a bucket lives when the referee has stopped', () => {
    const now = new Date('2026-11-05T12:07:00.000Z');
    const last = liveBucket(now);
    expect(liveBucketRange(last - 2, now)).toEqual([last - 2, last - 1, last]);
    const stale = liveBucketRange(0, now);
    expect(stale).toHaveLength((LIVE_BUCKET_TTL_S * 1000) / LIVE_BUCKET_MS);
    expect(stale.at(-1)).toBe(last);
  });
});

describe('hat ids', () => {
  const hat = { ownerId: 1, cosmeticId: 2, claimKey: 'cosmetic-purchase-v2-abc:def' };
  it('round-trips a claim key that contains colons', () => {
    expect(parseHatField(hatField(hat))).toEqual(hat);
  });
  it('gives a hat an opaque public id that does not contain its claim key', () => {
    const id = hatTopicId(hat);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(id).not.toContain('abc');
    expect(hatTopicId({ ...hat, claimKey: 'claimed' })).not.toBe(id);
  });
});
