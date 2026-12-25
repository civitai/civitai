import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The signed-in caller rate limit: which bucket a call lands in, what a call over a limit does in
 * each mode, and who is exempt.
 *
 * The store is an in-memory stand-in for the counter script (`redis.eval`): INCR each key, answer
 * the totals. The script itself runs against a real Redis in caller-rate-limit.real-redis.test.ts.
 *
 * `~/env/other` is mocked production-like: the limit exempts dev/test/preview, so without it the
 * body under test never runs.
 */

// The flag's site rules read the host's color, which server-domain.ts reads from these at import.
vi.hoisted(() => {
  process.env.SERVER_DOMAIN_GREEN = 'civitai.com';
  process.env.SERVER_DOMAIN_BLUE = 'civitai.blue';
  process.env.SERVER_DOMAIN_RED = 'civitai.red';
});

vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isDev: false,
  isProd: true,
  isTest: false,
  isPreview: false,
}));
vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: { TRPC_CALLER_RATE_LIMIT: 'trpc-caller-rate-limit' },
  getFliptVariantDetailSync: vi.fn(),
}));
vi.mock('~/server/prom/trpc-caller-limit.metrics', () => ({
  countTrpcCallerLimited: vi.fn(),
  countTrpcCallerLimitStoreFailure: vi.fn(),
}));

import { getFliptVariantDetailSync } from '~/server/flipt/client';
import {
  countTrpcCallerLimited,
  countTrpcCallerLimitStoreFailure,
} from '~/server/prom/trpc-caller-limit.metrics';
import {
  CALLER_LIMIT_SCRIPT,
  CALLER_RATE_LIMIT_MESSAGE,
  CALLER_RATE_LIMITS,
  IMAGE_DETAIL_PROCEDURES,
  callerRateLimitMode,
  runCallerRateLimit,
} from '~/server/trpc/caller-rate-limit';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';
import { envMock } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// Pairwise distinct, and distinct from every limit and window in the module.
const USER_ID = 41;
const API_KEY_ID = 977;
const OAUTH_CLIENT = 'client-x9';
// 1_800_000_037 s: 37 s into a 60 s window (ends in 23 s), 7 s into a 10 s window (ends in 3 s).
const NOW = new Date(1_800_000_037_000);

const user = { id: USER_ID } as never;
const keyCtx = { user, apiKeyId: API_KEY_ID, apiKeyType: 'User', cache: {} } as const;
const sessionCtx = { user, cache: {} } as const;
const oauthCtx = {
  user,
  apiKeyId: API_KEY_ID,
  apiKeyType: 'Access',
  subject: { type: 'oauth' as const, id: OAUTH_CLIENT },
  cache: {},
};

const store = new Map<string, number>();
const ttls = new Map<string, number>();
/** A key's count before its first call in a test: lets a test start a counter at its limit. */
let seed: (key: string) => number = () => 0;

const evalMock = redisMock.redis.eval;

function mode(variantKey: string | null, match = true, variantAttachment: string | null = null) {
  vi.mocked(getFliptVariantDetailSync).mockReturnValue(
    variantKey === null
      ? null
      : ({ match, variantKey, segmentKeys: [], variantAttachment } as never)
  );
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function call(ctx: object, path: string) {
  const next = vi.fn(async () => ({ ok: true as const, path }));
  const result = await runCallerRateLimit({ ctx: ctx as never, path, next });
  await flush();
  return { next, result };
}

/** The keys one counted call wrote, with the run-specific prefix and window index dropped. */
function keysOfCall(n = 0) {
  const keys = (evalMock.mock.calls[n]?.[1] as { keys: string[] }).keys;
  return keys.map((k) => k.slice(k.indexOf('{')).replace(/:\d+$/, ''));
}

const countOf = (fragment: string) =>
  [...store.entries()].filter(([k]) => k.includes(fragment)).reduce((sum, [, c]) => sum + c, 0);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  store.clear();
  ttls.clear();
  seed = () => 0;
  // CALLER_LIMIT_SCRIPT's contract, in JS: caller counters first, and the account counters are
  // left alone (answered 0) when a caller counter went over. The script itself runs on a real Redis in
  // caller-rate-limit.real-redis.test.ts.
  evalMock.mockImplementation((async (
    _script: string,
    { keys, arguments: args }: { keys: string[]; arguments: string[] }
  ) => {
    const out: number[] = [];
    const add = (i: number) => {
      const count = (store.get(keys[i]) ?? seed(keys[i])) + 1;
      store.set(keys[i], count);
      if (count === 1) ttls.set(keys[i], Number(args[3 * i]));
      return count;
    };
    let over = false;
    keys.forEach((_, i) => {
      if (args[3 * i + 2] !== 'c') return;
      out[i] = add(i);
      if (out[i] > Number(args[3 * i + 1])) over = true;
    });
    keys.forEach((_, i) => {
      if (args[3 * i + 2] !== 'a') return;
      out[i] = over ? 0 : add(i);
    });
    return out;
  }) as never);
  mode('log');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('which buckets a call is counted in', () => {
  it('an API key: its own bucket and its account, in the account hash slot', async () => {
    await call(keyCtx, 'model.getById');
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(evalMock.mock.calls[0][0]).toBe(CALLER_LIMIT_SCRIPT);
    expect(keysOfCall()).toEqual([
      '{u:41}:key:977:general:60',
      '{u:41}:key:977:general:10',
      '{u:41}:account:general:60',
    ]);
  });

  it('a session: the session bucket and the account', async () => {
    await call(sessionCtx, 'model.getById');
    expect(keysOfCall()).toEqual([
      '{u:41}:session:general:60',
      '{u:41}:session:general:10',
      '{u:41}:account:general:60',
    ]);
  });

  it('an OAuth token: its client for this user, not the rotating key id', async () => {
    await call(oauthCtx, 'model.getById');
    expect(keysOfCall()).toEqual([
      '{u:41}:oauth:client-x9:general:60',
      '{u:41}:oauth:client-x9:general:10',
      '{u:41}:account:general:60',
    ]);
  });

  it('an image detail read also counts in the image group', async () => {
    for (const path of ['image.get', 'image.getDetail', 'image.getGenerationData']) {
      evalMock.mockClear();
      await call(keyCtx, path);
      expect(keysOfCall()).toEqual([
        '{u:41}:key:977:general:60',
        '{u:41}:key:977:general:10',
        '{u:41}:account:general:60',
        '{u:41}:key:977:image_detail:60',
        '{u:41}:key:977:image_detail:10',
        '{u:41}:account:image_detail:60',
      ]);
    }
  });

  it('the image group is exactly these procedures', () => {
    // A ledger: adding or dropping a procedure from the image group must change this list.
    expect([...IMAGE_DETAIL_PROCEDURES].sort()).toEqual([
      'image.get',
      'image.getDetail',
      'image.getGenerationData',
      'image.getPublicProcessData',
      'image.getResources',
      'image.getStats',
    ]);
  });

  it("an image's resources read counts in the image group", async () => {
    await call(sessionCtx, 'image.getResources');
    expect(keysOfCall()).toEqual([
      '{u:41}:session:general:60',
      '{u:41}:session:general:10',
      '{u:41}:account:general:60',
      '{u:41}:session:image_detail:60',
      '{u:41}:session:image_detail:10',
      '{u:41}:account:image_detail:60',
    ]);
  });

  it("a window's counter expires a little after its window", async () => {
    await call(keyCtx, 'model.getById');
    const byWindow = [...ttls.entries()].map(([k, ttl]) => [k.split(':').at(-2), ttl]);
    expect(byWindow).toEqual([
      ['60', 70],
      ['10', 20],
      ['60', 70],
    ]);
  });

  it("a key's calls and the same account's session calls share the account counter", async () => {
    await call(keyCtx, 'model.getById');
    await call(keyCtx, 'image.get');
    await call(sessionCtx, 'model.getById');
    expect(countOf('key:977:general:60')).toBe(2);
    expect(countOf('session:general:60')).toBe(1);
    expect(countOf('account:general:60')).toBe(3);
    expect(countOf('account:image_detail:60')).toBe(1);
  });

  it('each call counts once, so two procedures of one batch count twice', async () => {
    await Promise.all([call(keyCtx, 'image.get'), call(keyCtx, 'image.getDetail')]);
    expect(evalMock).toHaveBeenCalledTimes(2);
    expect(countOf('key:977:image_detail:60')).toBe(2);
    expect(countOf('key:977:general:60')).toBe(2);
  });
});

describe('who is not counted', () => {
  it('a signed-out call', async () => {
    const { next } = await call({ cache: {} }, 'image.get');
    expect(next).toHaveBeenCalledTimes(1);
    expect(evalMock).not.toHaveBeenCalled();
  });

  it('a moderator', async () => {
    await call({ user: { id: USER_ID, isModerator: true }, cache: {} }, 'image.get');
    expect(evalMock).not.toHaveBeenCalled();
  });

  it('a server-side call with no user (a job)', async () => {
    await call({ cache: null }, 'image.get');
    expect(evalMock).not.toHaveBeenCalled();
  });

  it('but a server-side call for a signed-in viewer (cache: null) IS counted', async () => {
    // Page prefetches and /api/page-data build these for the viewer's own requests.
    await call({ user, cache: null }, 'image.get');
    expect(keysOfCall()[0]).toBe('{u:41}:session:general:60');
  });

  it('a banned account is still counted, as its session', async () => {
    await call({ bannedUser: user, cache: {} }, 'model.getById');
    expect(keysOfCall()[0]).toBe('{u:41}:session:general:60');
  });
});

describe('the mode', () => {
  it('reads off and enforce from a matched variant; anything else is log-only', () => {
    mode('off');
    expect(callerRateLimitMode()).toBe('off');
    mode('enforce');
    expect(callerRateLimitMode()).toBe('enforce');
    mode('log');
    expect(callerRateLimitMode()).toBe('log');
    mode('enforce', false);
    expect(callerRateLimitMode()).toBe('log');
    mode(null);
    expect(callerRateLimitMode()).toBe('log');
    vi.mocked(getFliptVariantDetailSync).mockImplementation(() => {
      throw new Error('flipt');
    });
    expect(callerRateLimitMode()).toBe('log');
  });

  it('off: nothing is counted', async () => {
    mode('off');
    const { next } = await call(keyCtx, 'image.get');
    expect(next).toHaveBeenCalledTimes(1);
    expect(evalMock).not.toHaveBeenCalled();
  });
});

describe('a call over a limit, log-only', () => {
  beforeEach(() => {
    // The key's image counter for this minute is at its limit: the next call is the first over.
    seed = (key) => (key.includes(':key:977:image_detail:60:') ? 600 : 0);
  });

  it('is answered, counted, and logged once with the user and key ids', async () => {
    const { next, result } = await call(keyCtx, 'image.get');
    expect(next).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, path: 'image.get' });
    expect(countTrpcCallerLimited).toHaveBeenCalledTimes(1);
    expect(countTrpcCallerLimited).toHaveBeenCalledWith(
      { group: 'image_detail', caller: 'api_key', scope: 'caller', mode: 'log' },
      true
    );
    expect(loggingMock.logToAxiom).toHaveBeenCalledTimes(1);
    expect(loggingMock.logToAxiom.mock.calls[0][0]).toEqual({
      name: 'trpc-caller-rate-limit',
      type: 'warning',
      message: 'api_key over the image_detail caller limit (log)',
      payload: {
        mode: 'log',
        group: 'image_detail',
        scope: 'caller',
        callerKind: 'api_key',
        limit: 600,
        windowSeconds: 60,
        path: 'image.get',
        userId: 41,
        apiKeyId: 977,
        apiKeyType: 'User',
        oauthClientId: null,
      },
    });

    // The next call over is counted, not logged again: one line per bucket per window.
    await call(keyCtx, 'image.getDetail');
    expect(countTrpcCallerLimited).toHaveBeenCalledTimes(2);
    expect(vi.mocked(countTrpcCallerLimited).mock.calls[1][1]).toBe(false);
    expect(loggingMock.logToAxiom).toHaveBeenCalledTimes(1);
  });

  it('never waits on the store', async () => {
    let release: (v: unknown) => void = () => undefined;
    evalMock.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const next = vi.fn(async () => 'answered');
    await expect(
      runCallerRateLimit({ ctx: keyCtx as never, path: 'image.get', next })
    ).resolves.toBe('answered');
    release([1, 1, 1, 1, 1, 1]);
  });
});

describe('a call over a limit, enforced', () => {
  beforeEach(() => mode('enforce'));

  async function refusal(ctx: object, path: string) {
    const next = vi.fn(async () => 'answered');
    const error = await runCallerRateLimit({ ctx: ctx as never, path, next }).catch((e) => e);
    return { next, error };
  }

  it('the image group: refused with the time left in its window', async () => {
    seed = (key) => (key.includes(':key:977:image_detail:60:') ? 600 : 0);
    const { next, error } = await refusal(keyCtx, 'image.getDetail');
    expect(next).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(TRPCError);
    expect(error.code).toBe('TOO_MANY_REQUESTS');
    expect(error.message).toBe(CALLER_RATE_LIMIT_MESSAGE);
    expect(rateLimitMetaOf(error)?.retryAfterSeconds).toBe(23);
    expect(countTrpcCallerLimited).toHaveBeenCalledWith(
      { group: 'image_detail', caller: 'api_key', scope: 'caller', mode: 'enforce' },
      true
    );
  });

  it('the 10-second burst window: refused until that window ends', async () => {
    seed = (key) => (key.includes(':session:image_detail:10:') ? 150 : 0);
    const { error } = await refusal(sessionCtx, 'image.getGenerationData');
    expect(rateLimitMetaOf(error)?.retryAfterSeconds).toBe(3);
  });

  it("a session over the image group's burst window is refused an image's resources", async () => {
    seed = (key) => (key.includes(':session:image_detail:10:') ? 150 : 0);
    const { next, error } = await refusal(sessionCtx, 'image.getResources');
    expect(next).not.toHaveBeenCalled();
    expect(error.code).toBe('TOO_MANY_REQUESTS');
    expect(rateLimitMetaOf(error)?.retryAfterSeconds).toBe(3);
    expect(countTrpcCallerLimited).toHaveBeenCalledWith(
      { group: 'image_detail', caller: 'session', scope: 'caller', mode: 'enforce' },
      true
    );
  });

  it('the general cap applies to any procedure', async () => {
    seed = (key) => (key.includes(':session:general:60:') ? 6000 : 0);
    const { next, error } = await refusal(sessionCtx, 'model.getById');
    expect(next).not.toHaveBeenCalled();
    expect(error.code).toBe('TOO_MANY_REQUESTS');
  });

  it('the account counter refuses a fresh key of an account already over', async () => {
    seed = (key) => (key.includes(':account:general:60:') ? 12000 : 0);
    const { next, error } = await refusal(keyCtx, 'model.getById');
    expect(next).not.toHaveBeenCalled();
    expect(error.code).toBe('TOO_MANY_REQUESTS');
    expect(countTrpcCallerLimited).toHaveBeenCalledWith(
      { group: 'general', caller: 'api_key', scope: 'account', mode: 'enforce' },
      true
    );
  });

  it('a call at the limit is answered', async () => {
    seed = (key) => (key.includes(':key:977:image_detail:60:') ? 599 : 0);
    const { next, error } = await refusal(keyCtx, 'image.get');
    expect(error).toBe('answered');
    expect(next).toHaveBeenCalledTimes(1);
    expect(countTrpcCallerLimited).not.toHaveBeenCalled();
  });

  /**
   * Calls against a store that never answers, and reports whether the call has been answered
   * 1 ms before `deadlineMs` and at it.
   */
  async function answeredAround(deadlineMs: number) {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    evalMock.mockImplementation(() => new Promise(() => undefined));
    const next = vi.fn(async () => 'answered');
    let settled = false;
    const result = runCallerRateLimit({ ctx: keyCtx as never, path: 'image.get', next }).finally(
      () => (settled = true)
    );
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    const before = settled;
    await vi.advanceTimersByTimeAsync(1);
    return { before, at: settled, next, result };
  }

  describe('a store that does not answer admits the call at the enforce deadline', () => {
    afterEach(() => envMock.reset());

    it('500 ms when TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS is unset', async () => {
      const { before, at, next, result } = await answeredAround(500);
      expect(before).toBe(false);
      expect(at).toBe(true);
      expect(await result).toBe('answered');
      expect(next).toHaveBeenCalledTimes(1);
      expect(countTrpcCallerLimitStoreFailure).toHaveBeenCalledWith('enforce', 'timeout');
    });

    it('the value of TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS when set', async () => {
      envMock.set({ TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS: 730 });
      const { before, at, next } = await answeredAround(730);
      expect(before).toBe(false);
      expect(at).toBe(true);
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  it('a store failure admits the call, and is counted', async () => {
    evalMock.mockRejectedValue(new Error('cluster down'));
    const { next, error } = await refusal(keyCtx, 'image.get');
    expect(error).toBe('answered');
    expect(next).toHaveBeenCalledTimes(1);
    expect(countTrpcCallerLimitStoreFailure).toHaveBeenCalledWith('enforce', 'error');
  });

  it("a key's refused calls do not use up its account: the account counter is not added to", async () => {
    seed = (key) => (key.includes(':key:977:image_detail:60:') ? 600 : 0);
    for (let i = 0; i < 5; i++) await refusal(keyCtx, 'image.get');
    expect(countOf('account:image_detail:60')).toBe(0);
    expect(countOf('account:general:60')).toBe(0);
    // The same account's session is still answered.
    const { next, error } = await refusal(sessionCtx, 'image.get');
    expect(error).toBe('answered');
    expect(next).toHaveBeenCalledTimes(1);
    expect(countOf('account:image_detail:60')).toBe(1);
  });
});

/** The script ARGV of call `n` as [ttl, max, scope] triples, with its keys' group:window. */
function limitsOfCall(n = 0) {
  const { keys, arguments: args } = evalMock.mock.calls[n]?.[1] as {
    keys: string[];
    arguments: string[];
  };
  return keys.map((k, i) => {
    const [group, window] = k.split(':').slice(-3, -1);
    return `${args[3 * i + 2]}:${group}:${window}:${args[3 * i + 1]}`;
  });
}

async function refused(ctx: object, path: string) {
  const next = vi.fn(async () => 'answered');
  const error = await runCallerRateLimit({ ctx: ctx as never, path, next }).catch((e) => e);
  return { next, error };
}

describe('the default limits (no attachment)', () => {
  // The numbers in effect before the limits moved into the flag, as literals.
  const DEFAULT_IMAGE_CALL = [
    'c:general:60:6000',
    'c:general:10:1500',
    'a:general:60:12000',
    'c:image_detail:60:600',
    'c:image_detail:10:150',
    'a:image_detail:60:1200',
  ];

  it("pins today's constants", () => {
    expect(CALLER_RATE_LIMITS).toEqual({
      general: {
        caller: [
          { max: 6000, windowSeconds: 60 },
          { max: 1500, windowSeconds: 10 },
        ],
        account: [{ max: 12000, windowSeconds: 60 }],
      },
      image_detail: {
        caller: [
          { max: 600, windowSeconds: 60 },
          { max: 150, windowSeconds: 10 },
        ],
        account: [{ max: 1200, windowSeconds: 60 }],
      },
    });
  });

  it.each([
    ['no attachment', null],
    ['an empty attachment', ''],
    ['an attachment naming no limits', '{}'],
    ['the text "null", which Flipt sends for a variant with no attachment', 'null'],
  ])("%s: an image call carries today's limits", async (_, attachment) => {
    mode('enforce', true, attachment);
    await call(keyCtx, 'image.get');
    expect(limitsOfCall()).toEqual(DEFAULT_IMAGE_CALL);
    // None of these is malformed, so none is logged. Asserted here and not in a test of its own:
    // the parsed-attachment cache is module state, so a later test would read this row's cached
    // answer and log nothing even with the 'null' check removed. This row is the first call that
    // sees its text, so it is the one that can go red.
    expect(
      loggingMock.logToAxiom.mock.calls.filter(
        ([e]) => (e as { payload?: { attachment?: string } }).payload?.attachment === attachment
      )
    ).toEqual([]);
  });

  it("no flag answer at all: today's limits, log-only", async () => {
    mode(null);
    await call(keyCtx, 'image.get');
    expect(limitsOfCall()).toEqual(DEFAULT_IMAGE_CALL);
  });
});

describe('limits from the variant attachment', () => {
  // Pairwise distinct, and distinct from every default limit and window. NOW is 37 s into a 45 s
  // window, so it ends in 8 s.
  const IMAGE_CALLER_ONLY = JSON.stringify({
    limits: { image_detail: { caller: [{ max: 7, windowSeconds: 45 }] } },
  });

  it('a named group and scope replaces that group and scope; the rest keep the defaults', async () => {
    mode('enforce', true, IMAGE_CALLER_ONLY);
    await call(keyCtx, 'image.get');
    expect(limitsOfCall()).toEqual([
      'c:general:60:6000',
      'c:general:10:1500',
      'a:general:60:12000',
      'c:image_detail:45:7',
      'a:image_detail:60:1200',
    ]);
  });

  it('enforced: the attachment limit refuses, with the time left in its own window', async () => {
    mode('enforce', true, IMAGE_CALLER_ONLY);
    seed = (key) => (key.includes(':key:977:image_detail:45:') ? 7 : 0);
    const { next, error } = await refused(keyCtx, 'image.getDetail');
    expect(next).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(TRPCError);
    expect(error.code).toBe('TOO_MANY_REQUESTS');
    expect(rateLimitMetaOf(error)?.retryAfterSeconds).toBe(8);
  });

  it('a call at the attachment limit is answered', async () => {
    mode('enforce', true, IMAGE_CALLER_ONLY);
    seed = (key) => (key.includes(':key:977:image_detail:45:') ? 6 : 0);
    const { next, error } = await refused(keyCtx, 'image.getDetail');
    expect(error).toBe('answered');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('can raise a limit: a default-limit count is answered under a higher one', async () => {
    mode(
      'enforce',
      true,
      JSON.stringify({
        limits: { general: { caller: [{ max: 9100, windowSeconds: 60 }], account: [] } },
      })
    );
    // `account: []` is malformed (it would lift the limit), so the whole attachment is ignored:
    // the 6000 default refuses.
    seed = (key) => (key.includes(':session:general:60:') ? 6000 : 0);
    expect((await refused(sessionCtx, 'model.getById')).error.code).toBe('TOO_MANY_REQUESTS');

    mode(
      'enforce',
      true,
      JSON.stringify({ limits: { general: { caller: [{ max: 9100, windowSeconds: 60 }] } } })
    );
    const { next, error } = await refused(sessionCtx, 'model.getById');
    expect(error).toBe('answered');
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('a malformed attachment leaves every limit at the default, and never throws', () => {
  const DEFAULT_GENERAL_CALL = ['c:general:60:6000', 'c:general:10:1500', 'a:general:60:12000'];
  const w = (max: unknown, windowSeconds: unknown) => ({ max, windowSeconds });
  const lim = (windows: unknown) => JSON.stringify({ limits: { general: { caller: windows } } });

  it.each([
    ['not JSON', '{limits'],
    ['JSON but not an object', '[1,2]'],
    ['a misspelt top-level key', JSON.stringify({ limit: { general: {} } })],
    ['an unknown group', JSON.stringify({ limits: { images: { caller: [w(5, 60)] } } })],
    ['an unknown scope', JSON.stringify({ limits: { general: { user: [w(5, 60)] } } })],
    ['an empty window list (would lift the limit)', lim([])],
    ['a window list that is not a list', lim(w(5, 60))],
    ['a zero max', lim([w(0, 60)])],
    ['a negative max', lim([w(-5, 60)])],
    ['a fractional max', lim([w(5.5, 60)])],
    ['a string max', lim([w('5', 60)])],
    ['a window over an hour', lim([w(5, 3601)])],
    ['a zero window', lim([w(5, 0)])],
    ['an extra key in a window', lim([{ max: 5, windowSeconds: 60, burst: 2 }])],
    ['two windows of one length', lim([w(5, 60), w(9, 60)])],
    ['five windows', lim([w(1, 1), w(2, 2), w(3, 3), w(4, 4), w(5, 5)])],
    // One good part does not rescue a bad one: the whole attachment is ignored.
    [
      'a good group beside a bad one',
      JSON.stringify({
        limits: {
          general: { caller: [w(5, 60)] },
          image_detail: { caller: [] },
        },
      }),
    ],
  ])('%s', async (_, attachment) => {
    mode('enforce', true, attachment);
    const { next } = await call(keyCtx, 'model.getById');
    expect(next).toHaveBeenCalledTimes(1);
    expect(limitsOfCall()).toEqual(DEFAULT_GENERAL_CALL);
    // Logged once per process for each malformed value, never per call.
    const logged = () =>
      loggingMock.logToAxiom.mock.calls.filter(
        ([e]) => (e as { payload?: { attachment?: string } }).payload?.attachment === attachment
      ).length;
    expect(logged()).toBe(1);
    await call(keyCtx, 'model.getById');
    expect(logged()).toBe(1);
  });

  it('the mode never depends on the attachment: a malformed one still enforces', async () => {
    mode('enforce', true, '{limits');
    seed = (key) => (key.includes(':session:general:60:') ? 6000 : 0);
    const { next, error } = await refused(sessionCtx, 'model.getById');
    expect(next).not.toHaveBeenCalled();
    expect(error.code).toBe('TOO_MANY_REQUESTS');
  });
});

describe('the mode, from the variant key', () => {
  it.each([
    ['off', 'off'],
    ['off-members', 'off'],
    ['enforce', 'enforce'],
    ['enforce-red-strict', 'enforce'],
    ['log', 'log'],
    ['log-red', 'log'],
    ['offline', 'log'],
    ['enforced', 'log'],
  ])('%s is %s', (variantKey, expected) => {
    mode(variantKey);
    expect(callerRateLimitMode()).toBe(expected);
  });
});

describe('per-site and per-group rules, through the flag evaluation', () => {
  // A stand-in for the Flipt engine with three rules, in order: members are off, the red site is
  // log-only with a lower image limit, everyone else is enforced at the defaults.
  const RED_LIMITS = JSON.stringify({
    limits: { image_detail: { caller: [{ max: 11, windowSeconds: 45 }] } },
  });
  beforeEach(() => {
    vi.mocked(getFliptVariantDetailSync).mockImplementation(((
      _flag: string,
      _entityId?: string,
      context?: Record<string, string>
    ) => {
      if (context?.isMember === 'true')
        return { match: true, variantKey: 'off-members', segmentKeys: ['members'] };
      if (context?.domain === 'red')
        return {
          match: true,
          variantKey: 'log-red',
          segmentKeys: ['domain-red'],
          variantAttachment: RED_LIMITS,
        };
      return { match: true, variantKey: 'enforce', segmentKeys: ['all-users'] };
    }) as never);
  });

  const at = (host: string, ctx: object = keyCtx) => ({ ...ctx, req: { headers: { host } } });

  it('evaluates with the user id as entity and the request context, domain included', async () => {
    await call(at('civitai.red'), 'image.get');
    const [flag, entityId, context] = vi.mocked(getFliptVariantDetailSync).mock.calls[0];
    expect(flag).toBe('trpc-caller-rate-limit');
    expect(entityId).toBe('41');
    expect(context).toMatchObject({ userId: '41', isLoggedIn: 'true', domain: 'red' });
  });

  it('the red site rule: log-only, so a call over its limit is answered', async () => {
    seed = (key) => (key.includes(':key:977:image_detail:45:') ? 11 : 0);
    const { next, error } = await refused(at('civitai.red'), 'image.get');
    expect(error).toBe('answered');
    expect(next).toHaveBeenCalledTimes(1);
    await flush();
    expect(countTrpcCallerLimited).toHaveBeenCalledWith(
      { group: 'image_detail', caller: 'api_key', scope: 'caller', mode: 'log' },
      true
    );
  });

  it('the red site rule carries its own limits', async () => {
    await call(at('civitai.red'), 'image.get');
    expect(limitsOfCall()).toContain('c:image_detail:45:11');
    expect(limitsOfCall()).not.toContain('c:image_detail:60:600');
  });

  it('another site falls through to the all-users rule: enforced at the defaults', async () => {
    seed = (key) => (key.includes(':key:977:image_detail:60:') ? 600 : 0);
    const { next, error } = await refused(at('civitai.com'), 'image.get');
    expect(next).not.toHaveBeenCalled();
    expect(error.code).toBe('TOO_MANY_REQUESTS');
    expect(limitsOfCall()).toContain('c:image_detail:60:600');
  });

  it('the members rule: a member is not counted on any site, a free user is', async () => {
    const member = { user: { id: USER_ID, tier: 'gold' }, cache: {} };
    await call(at('civitai.com', member), 'image.get');
    await call(at('civitai.red', member), 'image.get');
    expect(evalMock).not.toHaveBeenCalled();
    await call(at('civitai.com', sessionCtx), 'image.get');
    expect(evalMock).toHaveBeenCalledTimes(1);
  });
});
