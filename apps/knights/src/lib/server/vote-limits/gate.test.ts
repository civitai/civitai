import { keyHashSlots } from '@civitai/redis';
import { describe, expect, it, vi } from 'vitest';
import { VOTE_LIMITS, type VoteLimit } from '../queue/vote-rate';
import { fakeRedis } from './fake-redis';
import { createVoteGate, type GateClient } from './gate';

const MINUTE = 60_000;
const pauseAt = (minutes: number, windowSeconds: number | null) => ({
  until: new Date(minutes * MINUTE),
  windowSeconds,
});
const limitsOf = (perMinute: number, perHour = 600, perDay = 3000): VoteLimit[] => [
  { windowSeconds: 60, max: perMinute },
  { windowSeconds: 3600, max: perHour },
  { windowSeconds: 86400, max: perDay },
];

function setup(limits: VoteLimit[] = limitsOf(3)) {
  const redis = fakeRedis();
  const gate = createVoteGate({
    client: () => redis.client,
    limits: async () => limits,
    // Generous: starting the Lua engine under a loaded machine must not read as a Redis that is down.
    timeoutMs: 2000,
  });
  const at = () => new Date(redis.clock.now);
  return { ...redis, gate, at };
}

describe('vote gate in-flight cap', () => {
  it('refuses a request over the cap as limited, not as an error', async () => {
    const { gate, at } = setup(limitsOf(1000));
    const held = [await gate.enter(7, at()), await gate.enter(7, at()), await gate.enter(7, at())];
    expect(held.every((entry) => entry.status === 'open')).toBe(true);

    const over = await gate.enter(7, at());
    expect(over.status).toBe('limited');
  });

  it('frees a slot when a request finishes, and keeps players apart', async () => {
    const { gate, at } = setup(limitsOf(1000));
    const held = [await gate.enter(7, at()), await gate.enter(7, at()), await gate.enter(7, at())];
    expect((await gate.enter(8, at())).status).toBe('open');

    if (held[0].status === 'open') await held[0].release(true);
    expect((await gate.enter(7, at())).status).toBe('open');
  });

  it('releases the slot when the guarded work throws', async () => {
    const { gate, at } = setup(limitsOf(1000));
    for (let i = 0; i < 10; i++) {
      await expect(
        gate.guard(7, at(), async () => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');
    }
    expect(await gate.guard(7, at(), async () => 'done')).toBe('done');
  });

  it('lets a slot that was never released expire', async () => {
    const { gate, at, clock } = setup(limitsOf(1000));
    for (let i = 0; i < 3; i++) await gate.enter(7, at());
    expect((await gate.enter(7, at())).status).toBe('limited');
    clock.now += 60_000;
    expect((await gate.enter(7, at())).status).toBe('open');
  });
});

// Invariant guard, not a regression test: the keys were already tagged before the gate moved to
// the cache cluster. It pins that both scripts stay in one slot there.
describe('vote gate on the cache cluster', () => {
  it("runs each script over one player's keys, all in one hash slot", async () => {
    const { client, at } = setup();
    const calls: string[][] = [];
    const evalScript = client.eval.bind(client);
    const spy: GateClient = {
      ...client,
      eval: (script, options) => {
        calls.push(options.keys);
        return evalScript(script, options);
      },
    };
    const spied = createVoteGate({
      client: () => spy,
      limits: async () => limitsOf(3),
      timeoutMs: 2000,
    });
    const entry = await spied.enter(7, at());
    if (entry.status === 'open') await entry.release(true);
    expect(calls).toHaveLength(2);
    for (const keys of calls) expect(keyHashSlots(keys), keys.join(' ')).toHaveLength(1);
  });
});

describe('vote gate windows', () => {
  it('trips the minute window into a fixed ten-minute cooldown', async () => {
    const { gate, at, clock } = setup(limitsOf(3));
    for (let i = 0; i < 3; i++) {
      expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
    }

    const tripped = await gate.guard(7, at(), async () => 'ok');
    expect(tripped).toEqual({
      status: 'limited',
      until: new Date(10 * MINUTE),
      tripped: true,
      windowSeconds: 60,
    });

    // Well after the minute window has rolled over, the cooldown still holds.
    clock.now += 5 * MINUTE;
    expect(await gate.guard(7, at(), async () => 'ok')).toEqual({
      status: 'limited',
      until: new Date(10 * MINUTE),
      windowSeconds: 60,
    });
    expect((await gate.cooldown(7, at()))?.until ?? null).toEqual(new Date(10 * MINUTE));

    clock.now += 5 * MINUTE;
    expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
    expect((await gate.cooldown(7, at()))?.until ?? null).toBeNull();
  });

  it('does not run the guarded work while a cooldown holds', async () => {
    const { gate, at } = setup(limitsOf(1));
    await gate.guard(7, at(), async () => 'ok');
    const work = vi.fn(async () => 'ok');
    await gate.guard(7, at(), work);
    await gate.guard(7, at(), work);
    expect(work).not.toHaveBeenCalled();
  });

  it('cools down for an hour when the hour window trips and a day when the day window does', async () => {
    const hour = setup(limitsOf(1000, 2, 3000));
    for (let i = 0; i < 3; i++) await hour.gate.guard(7, hour.at(), async () => 'ok');
    expect((await hour.gate.cooldown(7, hour.at()))?.until ?? null).toEqual(new Date(60 * MINUTE));

    const day = setup(limitsOf(1000, 600, 2));
    for (let i = 0; i < 3; i++) await day.gate.guard(7, day.at(), async () => 'ok');
    expect((await day.gate.cooldown(7, day.at()))?.until ?? null).toEqual(
      new Date(24 * 60 * MINUTE)
    );
  });

  it('remembers which window set the cooldown, for every refusal while it runs', async () => {
    const hour = setup(limitsOf(1000, 2, 3000));
    for (let i = 0; i < 2; i++) await hour.gate.guard(7, hour.at(), async () => 'ok');
    expect(await hour.gate.guard(7, hour.at(), async () => 'ok')).toMatchObject({
      tripped: true,
      windowSeconds: 3600,
    });
    hour.clock.now += 30 * MINUTE;
    expect(await hour.gate.guard(7, hour.at(), async () => 'ok')).toMatchObject({
      status: 'limited',
      windowSeconds: 3600,
    });
    expect(await hour.gate.cooldown(7, hour.at())).toEqual({
      until: new Date(60 * MINUTE),
      windowSeconds: 3600,
    });

    const day = setup(limitsOf(1000, 600, 2));
    for (let i = 0; i < 3; i++) await day.gate.guard(7, day.at(), async () => 'ok');
    expect(await day.gate.cooldown(7, day.at())).toEqual({
      until: new Date(24 * 60 * MINUTE),
      windowSeconds: 86400,
    });
  });

  it('reads a cooldown set before windows were recorded as unlabelled', async () => {
    const { gate, at, seed } = setup();
    seed('knights:vote-limit:{7}:cooldown', '1', 10 * MINUTE);
    expect(await gate.cooldown(7, at())).toEqual({
      until: new Date(10 * MINUTE),
      windowSeconds: null,
    });
  });

  it('keeps one player cooling down without touching another', async () => {
    const { gate, at } = setup(limitsOf(1));
    await gate.guard(7, at(), async () => 'ok');
    await gate.guard(7, at(), async () => 'ok');
    expect(await gate.guard(8, at(), async () => 'ok')).toBe('ok');
  });
});

describe('vote gate counts recorded votes only', () => {
  it('does not count a vote the guarded work did not record', async () => {
    const { gate, at } = setup(limitsOf(3));
    for (let i = 0; i < 10; i++) {
      expect(await gate.guard(7, at(), async () => 'refused', { recorded: () => false })).toBe(
        'refused'
      );
    }
    for (let i = 0; i < 3; i++) expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
    expect(await gate.guard(7, at(), async () => 'ok')).toMatchObject({ tripped: true });
  });

  it('leaves a window counter that expired before an unrecorded vote released alone', async () => {
    const { gate, at, clock, get } = setup(limitsOf(3));
    const entry = await gate.enter(7, at());
    clock.now += 61_000;
    if (entry.status === 'open') await entry.release(false);
    expect(get('knights:vote-limit:{7}:w60')).toBeUndefined();
    for (let i = 0; i < 3; i++) expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
  });

  it('does not count a vote whose work threw', async () => {
    const { gate, at } = setup(limitsOf(3));
    for (let i = 0; i < 5; i++) {
      await expect(
        gate.guard(7, at(), async () => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');
    }
    for (let i = 0; i < 3; i++) expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
  });

  it('does not count the refused vote that trips a cooldown toward the longer windows', async () => {
    const { gate, at, clock } = setup(limitsOf(3, 4));
    for (let i = 0; i < 3; i++) await gate.guard(7, at(), async () => 'ok');
    expect(await gate.guard(7, at(), async () => 'ok')).toMatchObject({ windowSeconds: 60 });

    clock.now += 10 * MINUTE;
    expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
    expect(await gate.guard(7, at(), async () => 'ok')).toMatchObject({ windowSeconds: 3600 });
  });
});

describe('vote gate day window follows the UTC day', () => {
  const HOUR = 60 * MINUTE;
  const nextMidnight = new Date(24 * HOUR);

  it('ends a day-limit cooldown at the next UTC midnight, not 24 hours after the trip', async () => {
    const { gate, at, clock } = setup(limitsOf(1000, 600, 2));
    clock.now = 4 * HOUR;
    for (let i = 0; i < 2; i++) expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');

    expect(await gate.guard(7, at(), async () => 'ok')).toEqual({
      status: 'limited',
      until: nextMidnight,
      tripped: true,
      windowSeconds: 86400,
    });
    clock.now = 24 * HOUR - 1;
    expect(await gate.guard(7, at(), async () => 'ok')).toMatchObject({ status: 'limited' });
    clock.now = 24 * HOUR;
    expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
  });

  it("starts each UTC day's count from zero", async () => {
    const { gate, at, clock } = setup(limitsOf(1000, 600, 2));
    clock.now = 23 * HOUR + 30 * MINUTE;
    for (let i = 0; i < 2; i++) expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');

    clock.now = 24 * HOUR + 30_000;
    for (let i = 0; i < 2; i++) expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
    expect(await gate.guard(7, at(), async () => 'ok')).toMatchObject({ tripped: true });
  });

  it("does not refuse a vote at 00:00:30 on yesterday's trip or a day counter left from before", async () => {
    const { gate, at, clock, seed } = setup(limitsOf(1000, 600, 2));
    // A trip late in the day, and an undated day counter at its max, as an earlier release kept it.
    clock.now = 23 * HOUR + 59 * MINUTE;
    for (let i = 0; i < 3; i++) await gate.guard(7, at(), async () => 'ok');
    seed('knights:vote-limit:{7}:w86400', '2', 24 * HOUR);

    clock.now = 24 * HOUR + 30_000;
    expect(await gate.cooldown(7, at())).toBeNull();
    expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
  });

  it('CONTROL: an hour-limit cooldown that runs past midnight keeps its full hour', async () => {
    const { gate, at, clock } = setup(limitsOf(1000, 2, 3000));
    clock.now = 23 * HOUR + 30 * MINUTE;
    for (let i = 0; i < 3; i++) await gate.guard(7, at(), async () => 'ok');
    expect((await gate.cooldown(7, at()))?.until ?? null).toEqual(
      new Date(24 * HOUR + 30 * MINUTE)
    );
  });
});

describe('vote gate freeze', () => {
  it('extends a running cooldown but never shortens it', async () => {
    const { gate, at, seed, pttl } = setup();
    seed(COOLDOWN, '1', 60 * MINUTE);

    expect(await gate.freeze(7, at(), pauseAt(22, 3600))).toEqual(pauseAt(60, null));
    expect(pttl(COOLDOWN)).toBe(60 * MINUTE);
    expect(await gate.freeze(7, at(), pauseAt(90, 86400))).toEqual(pauseAt(90, 86400));
    expect(pttl(COOLDOWN)).toBe(90 * MINUTE);
    expect(await gate.cooldown(7, at())).toEqual(pauseAt(90, 86400));
    expect((await gate.cooldown(7, at()))?.until ?? null).toEqual(new Date(90 * MINUTE));
  });

  it('starts a cooldown that ends at the frozen time', async () => {
    const { gate, at, clock } = setup(limitsOf(1000));
    expect(await gate.freeze(7, at(), pauseAt(22, 86400))).toEqual(pauseAt(22, 86400));
    expect(await gate.guard(7, at(), async () => 'ok')).toEqual({
      status: 'limited',
      until: new Date(22 * MINUTE),
      windowSeconds: 86400,
    });
    clock.now = 22 * MINUTE;
    expect(await gate.guard(7, at(), async () => 'ok')).toBe('ok');
  });

  it('answers the end it was given when Redis is down', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const down: GateClient = new Proxy({} as GateClient, {
      get: () => async () => Promise.reject(new Error('down')),
    });
    const gate = createVoteGate({
      client: () => down,
      limits: async () => VOTE_LIMITS,
      timeoutMs: 50,
    });
    expect(await gate.freeze(7, new Date(0), pauseAt(22, 3600))).toEqual(pauseAt(22, 3600));
  });
});

describe('vote gate limits', () => {
  it('uses the limits it is given, so a changed config changes where it trips', async () => {
    let limits = limitsOf(2);
    const redis = fakeRedis();
    const gate = createVoteGate({
      client: () => redis.client,
      limits: async () => limits,
      timeoutMs: 2000,
    });
    const at = () => new Date(redis.clock.now);
    await gate.guard(7, at(), async () => 'ok');
    limits = limitsOf(1);
    expect(await gate.guard(7, at(), async () => 'ok')).toMatchObject({ status: 'limited' });
  });
});

describe('vote gate when Redis is unavailable', () => {
  it('lets the vote through to the ledger check instead of failing it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const down: GateClient = new Proxy({} as GateClient, {
      get: () => async () => {
        throw new Error('down');
      },
    });
    const gate = createVoteGate({
      client: () => down,
      limits: async () => VOTE_LIMITS,
      timeoutMs: 50,
    });
    const work = vi.fn(async () => 'ok');

    expect(await gate.guard(7, new Date(0), work)).toBe('ok');
    expect(work).toHaveBeenCalledOnce();
    expect((await gate.cooldown(7, new Date(0)))?.until ?? null).toBeNull();
    expect(log).toHaveBeenCalled();
  });

  it('does not wait on a Redis that never answers, once it is known to be down', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const silent: GateClient = new Proxy({} as GateClient, {
      get: () => () => new Promise(() => undefined),
    });
    const gate = createVoteGate({
      client: () => silent,
      limits: async () => VOTE_LIMITS,
      timeoutMs: 20,
    });

    expect(await gate.guard(7, new Date(0), async () => 'ok')).toBe('ok');
    const started = Date.now();
    expect(await gate.guard(7, new Date(1), async () => 'ok')).toBe('ok');
    expect(Date.now() - started).toBeLessThan(15);
  });
});

describe('vote gate moderators', () => {
  it('is skipped by the caller, so a moderator never reaches Redis', async () => {
    const { gate, at, values } = setup(limitsOf(1));
    for (let i = 0; i < 5; i++) {
      expect(await gate.guard(7, at(), async () => 'ok', { moderator: true })).toBe('ok');
    }
    expect(values.size).toBe(0);
  });
});

const SLOT = 'knights:vote-limit:{7}:inflight';
const MINUTE_WINDOW = 'knights:vote-limit:{7}:w60';
const COOLDOWN = 'knights:vote-limit:{7}:cooldown';

describe('vote gate failure handling', () => {
  it('frees the slot of a check that finished after the vote went ahead without it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const redis = fakeRedis();
    const slow: GateClient = {
      pTTL: redis.client.pTTL,
      eval: (script, options) =>
        new Promise((done) => setTimeout(done, 120)).then(() => redis.client.eval(script, options)),
    };
    const gate = createVoteGate({
      client: () => slow,
      limits: async () => limitsOf(1000),
      timeoutMs: 10,
    });

    expect(await gate.guard(7, new Date(0), async () => 'ok')).toBe('ok');
    await vi.waitFor(() => expect(redis.get(SLOT)).toBe('1'));
    await vi.waitFor(() => expect(redis.get(SLOT)).toBe('0'));
  });

  it('never takes a slot count below zero when it is released twice', async () => {
    const { gate, at, get } = setup(limitsOf(1000));
    const entry = await gate.enter(7, at());
    if (entry.status !== 'open') throw new Error('expected an open gate');
    await entry.release(true);
    await entry.release(true);
    expect(get(SLOT)).toBe('0');
  });

  it('lets a leaked slot expire on schedule however often the player keeps trying', async () => {
    const { gate, at, clock, pttl } = setup(limitsOf(1000));
    for (let i = 0; i < 3; i++) await gate.enter(7, at());
    const ttl = pttl(SLOT);

    clock.now += 20_000;
    expect((await gate.enter(7, at())).status).toBe('limited');
    expect(pttl(SLOT)).toBe(ttl - 20_000);

    clock.now += 11_000;
    expect((await gate.enter(7, at())).status).toBe('open');
  });

  it('puts an expiry back on a window counter that has none', async () => {
    const { gate, at, seed, pttl } = setup(limitsOf(1000));
    seed(MINUTE_WINDOW, '5');
    expect(pttl(MINUTE_WINDOW)).toBe(-1);

    await gate.enter(7, at());
    expect(pttl(MINUTE_WINDOW)).toBe(MINUTE);
  });

  it('keeps a longer running cooldown when a shorter window trips afterwards', async () => {
    const { gate, at, seed, pttl, clock } = setup(limitsOf(1));
    seed(COOLDOWN, '1', 60 * MINUTE);
    expect(await gate.guard(7, at(), async () => 'ok')).toEqual({
      status: 'limited',
      until: new Date(60 * MINUTE),
    });
    expect(pttl(COOLDOWN)).toBe(60 * MINUTE);

    // Once it has run its course, a minute trip sets only the ten minutes.
    clock.now += 60 * MINUTE;
    await gate.guard(7, at(), async () => 'ok');
    await gate.guard(7, at(), async () => 'ok');
    expect(pttl(COOLDOWN)).toBe(10 * MINUTE);
  });
});
