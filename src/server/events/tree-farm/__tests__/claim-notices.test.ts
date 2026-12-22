import { describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';
import { MAX_NOTICE_RECIPIENTS, type SendSystemNoticesInput } from '@civitai/notifications';
import { TREE_FARM_CLAIM_END } from '~/shared/constants/treefarm2026.constants';
import { sendDueTreeFarmNotices } from '~/server/events/tree-farm/claim-notices';
import {
  TREE_FARM_2026_ENDS_AT as ENDS_AT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

/** Which claim notices the boards job sends, when, to whom and in what words. Ids are invented. */

// The times pinned here are claim-notices.ts's: CLOSING_NOTICES (16:00Z sends; January 7 and
// "8 hours" are in the approved copy) and UNLOCK_WINDOW_MS (6 h). Change them there first.
const HOUR = 60 * 60 * 1000;
const at = (base: Date, hours: number) => new Date(base.getTime() + hours * HOUR);
const REMINDER_AT = new Date('2027-01-01T16:00:00.000Z');
const LAST_CALL_AT = new Date('2027-01-07T16:00:00.000Z');

type Rung = Awaited<
  ReturnType<NonNullable<Parameters<typeof sendDueTreeFarmNotices>[1]>['getOpenedRungs']>
>[number];
const rung = (
  over: Partial<Rung> & Pick<Rung, 'rung' | 'cosmeticId' | 'availableStart'>
): Rung => ({
  at: 177,
  availableEnd: TREE_FARM_CLAIM_END,
  ...over,
});

function harness(rungs: Rung[], unclaimed: { userId: number; unclaimed: number }[] = []) {
  const sent = new Set<string>();
  const calls: SendSystemNoticesInput[] = [];
  const deps = {
    launched: vi.fn(async () => true),
    getOpenedRungs: vi.fn(async () => rungs),
    getUnclaimed: vi.fn(async (ids: number[]) => (ids.length ? unclaimed : [])),
    sendSystemNotices: vi.fn(async (input: SendSystemNoticesInput) => {
      calls.push(input);
      const n = input.recipients?.length ?? 0;
      return {
        sendId: input.sendId,
        mode: 'send' as const,
        requested: n,
        counts: { queued: n, optedOut: 0, unknownUser: 0, inactiveUser: 0, alreadySent: 0 },
        samples: [],
        dropped: {},
      };
    }),
    isSent: vi.fn(async (key: string) => sent.has(key)),
    markSent: vi.fn(async (key: string) => sent.add(key)),
  };
  return { deps, calls, sent };
}

describe('unlock notices', () => {
  const opened = at(START, 24);

  it('tells every eligible user the rung, its target and its reward, as a titled event push', async () => {
    const { deps, calls } = harness(
      [rung({ rung: 'garland', cosmeticId: 1001, availableStart: opened, at: 1999 })],
      [
        { userId: 7, unclaimed: 1 },
        { userId: 8, unclaimed: 1 },
      ]
    );
    await sendDueTreeFarmNotices(at(opened, 0.1), deps);

    expect(deps.getUnclaimed).toHaveBeenCalledWith([1001]);
    expect(calls).toEqual([
      expect.objectContaining({
        sendId: 'treefarm2026-unlock-garland',
        mode: 'send',
        type: 'event-reminder',
        title: 'Holiday Tree Farm',
        url: '/events/treefarm2026',
        message:
          'The farm shipped 1,999 trees! Ornament Garland is unlocked. Claim it on the Tree Farm page by January 7.',
        recipients: [
          { userId: 7, params: {} },
          { userId: 8, params: {} },
        ],
      }),
    ]);
  });

  // The notices route refuses a call over its recipient cap, so a big audience must go in parts.
  it('splits an audience over the route cap into parts under one sendId, and adds up the counts', async () => {
    const users = Array.from({ length: MAX_NOTICE_RECIPIENTS + 1 }, (_, i) => ({
      userId: i + 1,
      unclaimed: 1,
    }));
    const { deps, calls } = harness(
      [rung({ rung: 'badge', cosmeticId: 1000, availableStart: opened })],
      users
    );
    const results = await sendDueTreeFarmNotices(at(opened, 0.1), deps);

    expect(calls.map((c) => [c.sendId, c.recipients?.length])).toEqual([
      ['treefarm2026-unlock-badge', MAX_NOTICE_RECIPIENTS],
      ['treefarm2026-unlock-badge', 1],
    ]);
    expect(calls.flatMap((c) => c.recipients?.map((r) => r.userId))).toEqual(
      users.map((u) => u.userId)
    );
    expect(results).toEqual([
      { notice: 'unlock-badge', counts: expect.objectContaining({ queued: users.length }) },
    ]);
  });

  it('sends a rung once: a run after the marker sends nothing', async () => {
    const { deps, calls } = harness(
      [rung({ rung: 'badge', cosmeticId: 1000, availableStart: opened })],
      [{ userId: 7, unclaimed: 1 }]
    );
    await sendDueTreeFarmNotices(at(opened, 0.1), deps);
    await sendDueTreeFarmNotices(at(opened, 0.2), deps);
    expect(calls.map((c) => c.sendId)).toEqual(['treefarm2026-unlock-badge']);
  });

  it('retries a failed send on the next run instead of marking it sent', async () => {
    const { deps, calls } = harness(
      [rung({ rung: 'badge', cosmeticId: 1000, availableStart: opened })],
      [{ userId: 7, unclaimed: 1 }]
    );
    const realSend = deps.sendSystemNotices.getMockImplementation()!;
    deps.sendSystemNotices.mockRejectedValueOnce(new Error('429 ceiling'));
    expect(await sendDueTreeFarmNotices(at(opened, 0.1), deps)).toEqual([]);
    expect(deps.markSent).not.toHaveBeenCalled();

    deps.sendSystemNotices.mockImplementation(realSend);
    await sendDueTreeFarmNotices(at(opened, 0.2), deps);
    expect(deps.markSent).toHaveBeenCalledWith('unlock-badge');
    expect(calls.map((c) => c.sendId)).toEqual(['treefarm2026-unlock-badge']);
  });

  it('sends nothing for a rung opened 6 hours or more ago', async () => {
    const { deps } = harness(
      [rung({ rung: 'badge', cosmeticId: 1000, availableStart: opened })],
      [{ userId: 7, unclaimed: 1 }]
    );
    expect(await sendDueTreeFarmNotices(at(opened, 6), deps)).toEqual([]);
    expect(deps.sendSystemNotices).not.toHaveBeenCalled();
  });

  it('skips for good a rung opened by hand with no target: there is no number to send', async () => {
    const { deps } = harness(
      [rung({ rung: 'badge', cosmeticId: 1000, availableStart: opened, at: null })],
      [{ userId: 7, unclaimed: 1 }]
    );
    await sendDueTreeFarmNotices(at(opened, 0.1), deps);
    expect(deps.sendSystemNotices).not.toHaveBeenCalled();
    expect(deps.markSent).toHaveBeenCalledWith('unlock-badge');
  });

  it('sends nothing for a rung whose claims already closed', async () => {
    const { deps } = harness(
      [
        rung({
          rung: 'badge',
          cosmeticId: 1000,
          availableStart: opened,
          availableEnd: at(START, 23),
        }),
      ],
      [{ userId: 7, unclaimed: 1 }]
    );
    await sendDueTreeFarmNotices(at(opened, 0.1), deps);
    expect(deps.sendSystemNotices).not.toHaveBeenCalled();
    // Never claimable, so not a skip for good: no marker.
    expect(deps.markSent).not.toHaveBeenCalled();
  });

  // The message promises January 7; an eventOnly rung's claims close at the event end.
  it('skips for good a rung whose claims close before January 7', async () => {
    const { deps } = harness(
      [rung({ rung: 'badge', cosmeticId: 1000, availableStart: opened, availableEnd: ENDS_AT })],
      [{ userId: 7, unclaimed: 1 }]
    );
    await sendDueTreeFarmNotices(at(opened, 0.1), deps);
    expect(deps.sendSystemNotices).not.toHaveBeenCalled();
    expect(deps.markSent).toHaveBeenCalledWith('unlock-badge');
  });

  it('goes on to the next notice when the marker cannot be read', async () => {
    const { deps, calls } = harness(
      [
        rung({ rung: 'badge', cosmeticId: 1000, availableStart: opened }),
        rung({ rung: 'garland', cosmeticId: 1001, availableStart: opened }),
      ],
      [{ userId: 7, unclaimed: 1 }]
    );
    deps.isSent.mockRejectedValueOnce(new Error('redis down'));
    await sendDueTreeFarmNotices(at(opened, 0.1), deps);
    expect(calls.map((c) => c.sendId)).toEqual(['treefarm2026-unlock-garland']);
  });

  it('does nothing before the start or from the claim end', async () => {
    const { deps } = harness(
      [rung({ rung: 'badge', cosmeticId: 1000, availableStart: at(START, -1) })],
      [{ userId: 7, unclaimed: 1 }]
    );
    await sendDueTreeFarmNotices(at(START, -0.5), deps);
    await sendDueTreeFarmNotices(TREE_FARM_CLAIM_END, deps);
    expect(deps.getOpenedRungs).not.toHaveBeenCalled();
  });
});

describe('closing notices', () => {
  const rungs = [
    rung({ rung: 'badge', cosmeticId: 1000, availableStart: at(START, 2) }),
    rung({ rung: 'garland', cosmeticId: 1001, availableStart: at(START, 50) }),
    // eventOnly: its claims closed at the event end, so it is not waiting for anyone.
    rung({
      rung: 'frame-anim',
      cosmeticId: 1002,
      availableStart: at(START, 90),
      availableEnd: ENDS_AT,
    }),
    // Still claimable on January 1, but closes before the January 7 the message promises.
    rung({
      rung: 'background-anim',
      cosmeticId: 1003,
      availableStart: at(START, 95),
      availableEnd: new Date('2027-01-03T00:00:00.000Z'),
    }),
    // No end: the claim path reads it as closed.
    rung({
      rung: 'nameplate',
      cosmeticId: 1004,
      availableStart: at(START, 99),
      availableEnd: null,
    }),
  ];
  const users = [
    { userId: 7, unclaimed: 1 },
    { userId: 8, unclaimed: 2 },
  ];

  it('reminds at 16:00Z on January 1, singular and plural in their own words', async () => {
    const { deps, calls } = harness(rungs, users);
    await sendDueTreeFarmNotices(at(REMINDER_AT, 0.5), deps);

    expect(deps.getUnclaimed).toHaveBeenCalledWith([1000, 1001]);
    expect(calls).toEqual([
      expect.objectContaining({
        sendId: 'treefarm2026-closed-reminder-one',
        excludeSendIds: ['treefarm2026-closed-reminder'],
        message: 'The Tree Farm has closed. You have 1 reward waiting. Claim it by January 7.',
        recipients: [{ userId: 7, params: {} }],
      }),
      expect.objectContaining({
        sendId: 'treefarm2026-closed-reminder',
        excludeSendIds: ['treefarm2026-closed-reminder-one'],
        message:
          'The Tree Farm has closed. You have {count} rewards waiting. Claim them by January 7.',
        recipients: [{ userId: 8, params: { count: '2' } }],
      }),
    ]);
  });

  it('sends the last call at 16:00Z on January 7, and not once its hour has passed', async () => {
    const late = harness(rungs, users);
    await sendDueTreeFarmNotices(at(LAST_CALL_AT, 1), late.deps);
    expect(late.calls).toEqual([]);

    const { deps, calls } = harness(rungs, users);
    await sendDueTreeFarmNotices(at(LAST_CALL_AT, 0.1), deps);
    expect(calls.map((c) => [c.sendId, c.message])).toEqual([
      [
        'treefarm2026-last-call-one',
        'Last call: claiming your Tree Farm reward closes in 8 hours.',
      ],
      [
        'treefarm2026-last-call',
        'Last call: claiming your {count} Tree Farm rewards closes in 8 hours.',
      ],
    ]);
  });

  it('sends nothing while treeFarm2026 is not on for everyone: the claim page would not show', async () => {
    const { deps } = harness(rungs, users);
    deps.launched.mockResolvedValue(false);
    expect(await sendDueTreeFarmNotices(at(REMINDER_AT, 0.5), deps)).toEqual([]);
    expect(deps.sendSystemNotices).not.toHaveBeenCalled();
  });

  it('sends nothing before 16:00Z on January 1', async () => {
    const { deps } = harness(rungs, users);
    expect(await sendDueTreeFarmNotices(at(REMINDER_AT, -0.1), deps)).toEqual([]);
    expect(deps.getUnclaimed).not.toHaveBeenCalled();
  });
});
