import { REDIS_TIMEOUT_MS, within } from '../redis-timeout';
import { pauseMsOf, windowSpan, type VoteLimit } from '../queue/vote-rate';

/** The Redis commands the gate uses; the shared cache client and the test double both fit. */
export type GateClient = {
  eval: (script: string, options: { keys: string[]; arguments: string[] }) => Promise<unknown>;
  pTTL: (key: string) => Promise<number>;
};

/**
 * `busy` marks a refusal for too many votes at once, as opposed to a limit being reached: the vote can simply be sent again.
 * `tripped` marks the refusal that started a cooldown, as opposed to one refused while a cooldown runs.
 */
export type Limited = {
  status: 'limited';
  until: Date;
  busy?: true;
  tripped?: true;
  /** The window that set the running cooldown, when known. */
  windowSeconds?: number;
};

/** A running pause and the window that set it (null when the cooldown predates the label, or the ledger cannot tell). */
export type Pause = { until: Date; windowSeconds: number | null };

const windowOf = (ms: unknown) => {
  const seconds = Math.round(Number(ms) / 1000);
  return seconds > 0 ? seconds : null;
};

/** `release` frees the slot; a vote it says was not recorded is taken back out of the window counts. */
export type GateEntry = { status: 'open'; release: (recorded: boolean) => Promise<void> } | Limited;

/** A burst from one player is answered, not queued: this many votes at once, the rest are refused. */
export const IN_FLIGHT_CAP = 3;
/** A slot nobody released (a crashed or abandoned request) frees itself this long after it was taken. */
const IN_FLIGHT_TTL_MS = 30_000;
/** The answer to a request over the cap: try again in a moment. */
const BUSY_RETRY_MS = 1_000;
/** After Redis fails to answer, votes skip it for this long instead of each waiting on it. */
const DOWN_FOR_MS = 5_000;

const MINUTE_MS = 60_000;

/**
 * A window's counter key part, how long the counter lives and the cooldown a trip sets (ms). The day window counts one UTC
 * day under that day's key, and a trip of it lasts until the next UTC midnight, when the gold cap resets.
 */
function windowArgs(windowSeconds: number, now: Date) {
  const { day, endOf } = windowSpan(windowSeconds, now);
  if (day) {
    const left = endOf(now).getTime() - now.getTime();
    return { part: `w${windowSeconds}:${day}`, lengthMs: left + MINUTE_MS, cooldownMs: left };
  }
  return {
    part: `w${windowSeconds}`,
    lengthMs: windowSeconds * 1000,
    cooldownMs: pauseMsOf(windowSeconds),
  };
}

// `{id}` is a hash tag: one player's keys share a slot, so the script also runs on a cluster.
const keyOf = (userId: number, part: string) => `knights:vote-limit:{${userId}}:${part}`;

/**
 * The whole check in one atomic step, so no interleaving of requests (or a command that fails halfway) can leave a counter
 * without its expiry or shorten a cooldown. KEYS: cooldown, in-flight slot, then one counter per window. ARGV: slot cap,
 * slot ttl, then four values per window, in this order (times in ms): how long its counter lives, its max, the cooldown a trip
 * sets, and the window's own length, which a trip records as its label. Returns {0, 0} entered, {1, ms} limited for `ms` by
 * a running cooldown, {3, ms} limited for `ms` by a window this vote tripped, {2, 0} too many in flight. A refused vote is
 * taken back out of the window counts, so it never brings a longer window closer to tripping.
 * A limited answer's third value is the cooldown key's value: the length (ms) of the window that set it, or 0 when unknown.
 * Keep both scripts Lua 5.1-compatible: Redis runs 5.1 but the wasmoon test engine is 5.4, so tests cannot catch a 5.4-only construct.
 */
export const ENTER_SCRIPT = `
local cooldown = redis.call('PTTL', KEYS[1])
if cooldown > 0 then return {1, cooldown, tonumber(redis.call('GET', KEYS[1])) or 0} end
local held = redis.call('INCR', KEYS[2])
if held == 1 or redis.call('PTTL', KEYS[2]) < 0 then redis.call('PEXPIRE', KEYS[2], ARGV[2]) end
if held > tonumber(ARGV[1]) then
  redis.call('DECR', KEYS[2])
  return {2, 0}
end
local wanted = 0
local window = 0
for i = 1, math.floor((#ARGV - 2) / 4) do
  local base = 3 + (i - 1) * 4
  local count = redis.call('INCR', KEYS[2 + i])
  if count == 1 or redis.call('PTTL', KEYS[2 + i]) < 0 then
    redis.call('PEXPIRE', KEYS[2 + i], ARGV[base])
  end
  if wanted == 0 and count > tonumber(ARGV[base + 1]) then
    wanted = tonumber(ARGV[base + 2])
    window = tonumber(ARGV[base + 3])
  end
end
if wanted == 0 then return {0, 0} end
local running = redis.call('PTTL', KEYS[1])
if running < wanted then
  redis.call('SET', KEYS[1], tostring(window), 'PX', tostring(wanted))
  running = wanted
else
  window = tonumber(redis.call('GET', KEYS[1])) or 0
end
for i = 3, #KEYS do redis.call('DECR', KEYS[i]) end
redis.call('DECR', KEYS[2])
return {3, running, window}`;

/**
 * Makes the cooldown (KEYS[1]) run at least ARGV[1] ms, never shortening it, labelled with the window (ms, ARGV[2]) that set
 * the end. Returns {ms it runs, window label in force}.
 */
export const FREEZE_SCRIPT = `
local running = redis.call('PTTL', KEYS[1])
local wanted = tonumber(ARGV[1])
if running < wanted then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[1])
  return {wanted, tonumber(ARGV[2]) or 0}
end
return {running, tonumber(redis.call('GET', KEYS[1])) or 0}`;

/**
 * Shortens the cooldown (KEYS[1]) to ARGV[1] ms, labelled ARGV[2], when it runs longer; never extends or starts one. Returns
 * {ms it runs, window label in force}.
 */
export const TRIM_SCRIPT = `
local running = redis.call('PTTL', KEYS[1])
local wanted = tonumber(ARGV[1])
if running > wanted then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[1])
  return {wanted, tonumber(ARGV[2]) or 0}
end
return {running, tonumber(redis.call('GET', KEYS[1])) or 0}`;

/** The cooldown's ms left (PTTL) and its window label, or 0 when unlabelled. Read in Lua so the raw value is never unpacked. */
export const COOLDOWN_SCRIPT = `
return {redis.call('PTTL', KEYS[1]), tonumber(redis.call('GET', KEYS[1])) or 0}`;

/**
 * Gives a slot back (KEYS[1]), never going below zero. With ARGV[1] = '1' the vote was not recorded, so it is also taken
 * back out of each window counter (KEYS[2..]) that still holds it; a counter that expired meanwhile is left alone.
 */
export const RELEASE_SCRIPT = `
if ARGV[1] == '1' then
  for i = 2, #KEYS do
    if (tonumber(redis.call('GET', KEYS[i]) or '0')) > 0 then redis.call('DECR', KEYS[i]) end
  end
end
local held = tonumber(redis.call('GET', KEYS[1]) or '0')
if held > 0 then return redis.call('DECR', KEYS[1]) end
return 0`;

export type VoteGateOptions = {
  client: () => GateClient;
  /** The limits in force right now (live config, else the built-in ones). */
  limits: () => Promise<readonly VoteLimit[]>;
  timeoutMs?: number;
};

/**
 * Checks a player's vote limits in Redis before any database work: a cap on votes in flight, a counter per window and,
 * when a window trips, a fixed cooldown that refuses every vote until it ends. Redis being down or silent skips the gate
 * rather than failing votes: the ledger check inside the vote transaction stays the authoritative limit.
 */
export function createVoteGate({ client, limits, timeoutMs = REDIS_TIMEOUT_MS }: VoteGateOptions) {
  let downUntil = 0;

  async function enterOnce(userId: number, now: Date): Promise<GateEntry> {
    const redis = client();
    const slotKey = keyOf(userId, 'inflight');
    const found = (await limits()).map((limit) => ({
      ...limit,
      ...windowArgs(limit.windowSeconds, now),
    }));
    const windowKeys = found.map(({ part }) => keyOf(userId, part));
    const [code, ms, window] = (await redis.eval(ENTER_SCRIPT, {
      keys: [keyOf(userId, 'cooldown'), slotKey, ...windowKeys],
      arguments: [
        String(IN_FLIGHT_CAP),
        String(IN_FLIGHT_TTL_MS),
        ...found.flatMap(({ windowSeconds, max, lengthMs, cooldownMs }) => [
          String(lengthMs),
          String(max),
          String(cooldownMs),
          String(windowSeconds * 1000),
        ]),
      ],
    })) as [number, number, number?];
    const labelled = (window: number | undefined) => {
      const seconds = windowOf(window);
      return seconds ? { windowSeconds: seconds } : {};
    };
    if (code === 1) {
      return {
        status: 'limited',
        until: new Date(now.getTime() + Number(ms)),
        ...labelled(window),
      };
    }
    if (code === 3) {
      return {
        status: 'limited',
        until: new Date(now.getTime() + Number(ms)),
        tripped: true,
        ...labelled(window),
      };
    }
    if (code === 2) {
      return { status: 'limited', until: new Date(now.getTime() + BUSY_RETRY_MS), busy: true };
    }
    const release = async (recorded: boolean) => {
      try {
        await within(
          redis.eval(RELEASE_SCRIPT, {
            keys: [slotKey, ...windowKeys],
            arguments: [recorded ? '0' : '1'],
          }),
          timeoutMs
        );
      } catch (error) {
        console.error('knights: could not release a vote slot', { userId, error });
      }
    };
    return { status: 'open', release };
  }

  async function enter(userId: number, now: Date): Promise<GateEntry> {
    const open: GateEntry = { status: 'open', release: async () => undefined };
    if (now.getTime() < downUntil) return open;
    const attempt = enterOnce(userId, now);
    try {
      return await within(attempt, timeoutMs * 4);
    } catch (error) {
      downUntil = now.getTime() + DOWN_FOR_MS;
      console.error('knights: vote limits were not checked in Redis', { userId, error });
      // The abandoned check may still land and take a slot nobody will use.
      attempt.then(
        (late) => (late.status === 'open' ? late.release(true) : undefined),
        () => undefined
      );
      return open;
    }
  }

  /** The running cooldown and the window that set it, or null. */
  async function cooldown(userId: number, now: Date): Promise<Pause | null> {
    if (now.getTime() < downUntil) return null;
    try {
      const [left, window] = (await within(
        client().eval(COOLDOWN_SCRIPT, { keys: [keyOf(userId, 'cooldown')], arguments: [] }),
        timeoutMs
      )) as [number, number];
      return left > 0
        ? { until: new Date(now.getTime() + left), windowSeconds: windowOf(window) }
        : null;
    } catch (error) {
      downUntil = now.getTime() + DOWN_FOR_MS;
      console.error('knights: could not read the vote cooldown', { userId, error });
      return null;
    }
  }

  return {
    enter,

    /**
     * Runs `work` once the gate lets the player through, and frees their slot however it ends. A vote that wrote no ledger
     * row (`recorded` false, or `work` threw) is taken back out of the windows; without `recorded` every vote counts.
     * Moderators are never paced.
     */
    async guard<T>(
      userId: number,
      now: Date,
      work: () => Promise<T>,
      options: { moderator?: boolean; recorded?: (result: T) => boolean } = {}
    ): Promise<T | Limited> {
      if (options.moderator) return work();
      const entry = await enter(userId, now);
      if (entry.status === 'limited') return entry;
      let recorded = false;
      try {
        const result = await work();
        recorded = options.recorded?.(result) ?? true;
        return result;
      } finally {
        await entry.release(recorded);
      }
    },

    /**
     * Freezes a pause the player is about to be shown: the cooldown runs until at least `until`, so every later answer
     * reads that end, and votes refused meanwhile stop at the cooldown instead of counting toward a window (and tripping a
     * longer one). Returns the end in force; `until` itself when Redis is down.
     */
    async freeze(userId: number, now: Date, pause: Pause): Promise<Pause> {
      const ms = pause.until.getTime() - now.getTime();
      if (ms <= 0 || now.getTime() < downUntil) return pause;
      try {
        const [left, window] = (await within(
          client().eval(FREEZE_SCRIPT, {
            keys: [keyOf(userId, 'cooldown')],
            arguments: [String(ms), String((pause.windowSeconds ?? 0) * 1000)],
          }),
          timeoutMs
        )) as [number, number];
        return { until: new Date(now.getTime() + Number(left)), windowSeconds: windowOf(window) };
      } catch (error) {
        downUntil = now.getTime() + DOWN_FOR_MS;
        console.error('knights: could not freeze the vote pause', { userId, error });
        return pause;
      }
    },

    /**
     * Brings a cooldown a trip just set in to `pause`, when that ends sooner: the gate dates a trip from the refused vote, the
     * ledger from the vote that filled the window. Returns the end in force; `pause` itself when Redis is down.
     */
    async trim(userId: number, now: Date, pause: Pause): Promise<Pause> {
      const ms = pause.until.getTime() - now.getTime();
      if (ms <= 0 || now.getTime() < downUntil) return pause;
      try {
        const [left, window] = (await within(
          client().eval(TRIM_SCRIPT, {
            keys: [keyOf(userId, 'cooldown')],
            arguments: [String(ms), String((pause.windowSeconds ?? 0) * 1000)],
          }),
          timeoutMs
        )) as [number, number];
        return { until: new Date(now.getTime() + Number(left)), windowSeconds: windowOf(window) };
      } catch (error) {
        downUntil = now.getTime() + DOWN_FOR_MS;
        console.error('knights: could not trim the vote pause', { userId, error });
        return pause;
      }
    },

    cooldown,
  };
}

export type VoteGate = ReturnType<typeof createVoteGate>;
