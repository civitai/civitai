import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/redis.mock';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { prefixCacheKey } from '~/server/redis/client';
import {
  CALLER_LIMIT_SCRIPT,
  CALLER_RATE_LIMIT_MESSAGE,
  CALLER_RATE_LIMITS,
  IMAGE_DETAIL_PROCEDURES,
  callerLimitCounters,
  callerLimitScriptArgs,
  callerLimitSubject,
  callerRateLimitModeOfVariant,
  callerRateLimitsFromAttachment,
  type CallerLimitCounter,
  type CallerSubject,
} from '~/server/trpc/caller-rate-limit';

/**
 * The Go feed service counts the tRPC calls it answers against this app's signed-in caller rate
 * limit (apps/feed-go/internal/callerlimit): both services add to the same counters on the cache
 * cluster with the same script, so one caller's calls answered by either side fill one budget. They
 * must build byte-identical keys, windows, TTLs and limits, read the flag's variants alike, and run
 * the same script.
 *
 * apps/feed-go/testdata/trpc-caller-limit/cases.json holds hand-written literal expectations (never
 * generated from either side). This test holds the REAL callerLimitSubject / callerLimitCounters /
 * callerLimitScriptArgs / callerRateLimitModeOfVariant / callerRateLimitsFromAttachment and the
 * constants to them; callerlimit_test.go holds the Go side to the same file. A change on either side
 * that moves a key fails on that side. Keys are compared under the store's key prefix, which both
 * sides add the same way (prefixCacheKey; the Go side's CACHE_KEY_NAMESPACE prefix).
 */

type Window = { max: number; windowSeconds: number };
type Limits = Record<'general' | 'image_detail', Record<'caller' | 'account', Window[]>>;
type FixtureCounter = {
  key: string;
  group: string;
  scope: string;
  max: number;
  windowSeconds: number;
  windowEndsAt: number;
  args: string[];
};
type Fixture = {
  flag: string;
  message: string;
  keyPrefix: string;
  imageDetailProcedures: string[];
  defaultLimits: Limits;
  script: string;
  modes: { variant: string; mode: string }[];
  subjects: {
    name: string;
    ctx: { userId: number; apiKeyId?: number; oauthClientId?: string };
    subject: {
      kind: string;
      userId: number;
      bucket: string;
      apiKeyId?: number;
      oauthClientId?: string;
    };
  }[];
  counters: {
    name: string;
    subject: string;
    path: string;
    nowMs: number;
    attachment?: string;
    counters: FixtureCounter[];
  }[];
  attachments: { raw: string; limits: Limits | null }[];
};

const fixture: Fixture = JSON.parse(
  readFileSync(join(process.cwd(), 'apps/feed-go/testdata/trpc-caller-limit/cases.json'), 'utf8')
);

function ctxOf(c: Fixture['subjects'][number]['ctx']) {
  const user = { id: c.userId } as never;
  if (c.oauthClientId)
    return { user, apiKeyId: c.apiKeyId, subject: { type: 'oauth' as const, id: c.oauthClientId } };
  if (c.apiKeyId != null) return { user, apiKeyId: c.apiKeyId };
  return { user };
}

describe('tRPC caller rate limit: this app and feed-go count into the same keys', () => {
  it('reads a fixture with every kind of case', () => {
    // A fixture that read as nothing would pass every loop below.
    expect(fixture.modes.length).toBe(9);
    expect(fixture.subjects.length).toBe(3);
    expect(fixture.counters.length).toBe(5);
    expect(fixture.attachments.filter((a) => a.limits === null).length).toBe(20);
    expect(fixture.attachments.filter((a) => a.limits !== null).length).toBe(5);
  });

  it('uses the flag, message, limits, image detail procedures and script the fixture pins', () => {
    expect(FLIPT_FEATURE_FLAGS.TRPC_CALLER_RATE_LIMIT).toBe(fixture.flag);
    expect(CALLER_RATE_LIMIT_MESSAGE).toBe(fixture.message);
    expect(CALLER_RATE_LIMITS).toEqual(fixture.defaultLimits);
    expect([...IMAGE_DETAIL_PROCEDURES].sort()).toEqual([...fixture.imageDetailProcedures].sort());
    expect(CALLER_LIMIT_SCRIPT).toBe(fixture.script);
  });

  for (const c of fixture.modes) {
    it(`variant ${JSON.stringify(c.variant)} is ${c.mode}`, () => {
      expect(callerRateLimitModeOfVariant(c.variant)).toBe(c.mode);
    });
  }

  for (const c of fixture.subjects) {
    it(`subject: ${c.name}`, () => {
      const s = callerLimitSubject(ctxOf(c.ctx));
      expect(s).not.toBeNull();
      expect(s?.kind).toBe(c.subject.kind);
      expect(s?.userId).toBe(c.subject.userId);
      expect(s?.bucket).toBe(c.subject.bucket);
      expect(s?.apiKeyId).toBe(c.subject.apiKeyId);
      expect(s?.oauthClientId).toBe(c.subject.oauthClientId);
    });
  }

  /** The real counters of one fixture case. */
  function countersOf(c: Fixture['counters'][number]): CallerLimitCounter[] {
    const s = fixture.subjects.find((x) => x.name === c.subject);
    const subject: CallerSubject | null = callerLimitSubject(ctxOf(s!.ctx));
    const limits = callerRateLimitsFromAttachment(c.attachment ?? null);
    return callerLimitCounters(subject!, c.path, c.nowMs, limits);
  }

  for (const c of fixture.counters) {
    it(`counters: ${c.name}`, () => {
      const counters = countersOf(c);
      expect(
        counters.map((x: CallerLimitCounter) => ({
          key: x.key,
          group: x.group,
          scope: x.scope,
          max: x.max,
          windowSeconds: x.windowSeconds,
          windowEndsAt: x.windowEndsAt,
        }))
      ).toEqual(
        c.counters.map((x: FixtureCounter) => ({
          key: prefixCacheKey(x.key),
          group: x.group,
          scope: x.scope,
          max: x.max,
          windowSeconds: x.windowSeconds,
          windowEndsAt: x.windowEndsAt,
        }))
      );
      expect(callerLimitScriptArgs(counters)).toEqual(
        c.counters.flatMap((x: FixtureCounter) => x.args)
      );
    });
  }

  for (const c of fixture.attachments) {
    it(`attachment ${JSON.stringify(c.raw)}`, () => {
      expect(callerRateLimitsFromAttachment(c.raw)).toEqual(c.limits ?? CALLER_RATE_LIMITS);
    });
  }

  it("keys every real counter under the store's prefix and the fixture's key prefix", () => {
    const prefix = prefixCacheKey(`${fixture.keyPrefix}:{u:`);
    for (const c of fixture.counters)
      for (const x of countersOf(c)) expect(x.key.startsWith(prefix)).toBe(true);
  });
});
