import { CompactSign, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import '~/__tests__/mocks/logging.mock';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { recordFpAuthorErasure, recordFpPush } from '@civitai/db-queries/feature-page-comments';
import type * as FliptClient from '~/server/flipt/client';
import {
  AUTHOR,
  OTHER,
  bootFpDatabase,
  mirrorRow,
  pg,
  q,
  resetFpState,
  seedFpComment,
} from '~/server/services/feature-pages/__tests__/fp-harness';

// The data platform's author erasure, from the signed request to the recorded fact, against real
// Postgres.
vi.setConfig({ hookTimeout: 120_000, testTimeout: 60_000 });

vi.mock('~/server/prom/http-errors', () => ({ instrumentApiResponse: vi.fn() }));
const holder = vi.hoisted(() => ({ kysely: null as unknown }));
vi.mock('~/server/db/kyselyDb', () => ({
  get kyselyRead() {
    return holder.kysely;
  },
  get kyselyWrite() {
    return holder.kysely;
  },
}));
const flags = vi.hoisted(() => ({ textScan: true, erase: true }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async (flag: string) =>
    flag === 'feature-pages-author-erase' ? flags.erase : flag === 'text-scan' && flags.textScan,
}));

const JWKS_URL = 'https://data.test/.well-known/erase-jwks.json';
const KID = 'pd-origin-1';

let handler: (req: never, res: never) => Promise<unknown>;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: unknown;
beforeAll(async () => {
  await bootFpDatabase(holder);
  handler = (await import('~/pages/api/webhooks/feature-pages-author-erase')).default as never;
  keys = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: KID, alg: 'EdDSA' }] };
});
afterAll(async () => {
  await pg.db.close();
});
beforeEach(async () => {
  await resetFpState();
  flags.textScan = true;
  flags.erase = true;
  await q(`DELETE FROM "FeaturePageAuthorErasure"`);
  await q(`UPDATE "User" SET "bannedAt" = NULL`);
});

const kysely = () => holder.kysely as Kysely<DB>;
const seed = (text: string, opts?: { userId?: number; scanned?: boolean }) =>
  seedFpComment(text, opts);
const erasure = async (userId: number) =>
  (
    await q<{ priorStates: Record<string, string | null>; kid: string }>(
      `SELECT "priorStates", kid FROM "FeaturePageAuthorErasure" WHERE "userId" = $1`,
      [userId]
    )
  )[0];
const record = (userId: number, hourlyCap = 20) =>
  recordFpAuthorErasure(kysely(), { userId, signedAt: new Date(), kid: KID, hourlyCap });

describe('recording an erasure', () => {
  it("records the author once, erases only that author's rows, and a repeat changes nothing", async () => {
    const a = (await seed('mine')).comment.sourceId;
    const b = (await seed('also mine')).comment.sourceId;
    const other = (await seed('theirs', { userId: OTHER })).comment.sourceId;
    await q(
      `UPDATE "FeaturePageCommentMirror" SET "pushedState" = 'hidden' WHERE "commentId" = $1`,
      [b]
    );
    const prior = { [a]: null, [b]: 'hidden' };

    expect(await record(AUTHOR)).toEqual({ recorded: 'new', marked: 2 });
    expect((await mirrorRow(a)).pushedState).toBe('erased');
    expect((await mirrorRow(b)).pushedState).toBe('erased');
    expect((await mirrorRow(other)).pushedState).toBeNull();
    expect((await erasure(AUTHOR)).priorStates).toEqual(prior);

    const erasedAt = (await mirrorRow(a)).updatedAt;
    expect(await record(AUTHOR)).toEqual({ recorded: 'existing', marked: 0 });
    expect((await mirrorRow(a)).updatedAt).toEqual(erasedAt);
    expect((await erasure(AUTHOR)).priorStates).toEqual(prior);
  });

  it('a repeat marks a row the first call left behind, keeping the earlier prior states', async () => {
    const a = (await seed('mine')).comment.sourceId;
    await record(AUTHOR);
    const late = (await seed('written after')).comment.sourceId;
    await q(
      `UPDATE "FeaturePageCommentMirror" SET "pushedState" = 'hidden' WHERE "commentId" = $1`,
      [late]
    );
    expect(await record(AUTHOR)).toEqual({ recorded: 'existing', marked: 1 });
    expect((await mirrorRow(late)).pushedState).toBe('erased');
    expect((await erasure(AUTHOR)).priorStates).toEqual({ [a]: null, [late]: 'hidden' });
  });

  it('a push in flight when the erasure lands records what it pushed but leaves the row erased', async () => {
    const a = (await seed('mine')).comment.sourceId;
    const readAt = (
      await q<{ at: string }>(
        `SELECT "updatedAt"::text AS at FROM "FeaturePageCommentMirror" WHERE "commentId" = $1`,
        [a]
      )
    )[0].at;
    await record(AUTHOR);
    await recordFpPush(kysely(), a, {
      pushedState: 'hidden',
      pushedDigest: 'late-push',
      nextPushAt: new Date(),
      readAt,
    });
    const row = await mirrorRow(a);
    expect(row.pushedState).toBe('erased');
    expect(row.pushedDigest).toBe('late-push');
    // Not scheduled again: the erasure was already pushed, and a due erased row would push it forever.
    expect(row.nextPushAt).toBeNull();
  });

  it('records an author with no comments, and refuses new authors past the hourly cap', async () => {
    expect(await record(4, 2)).toEqual({ recorded: 'new', marked: 0 });
    expect(await record(OTHER, 2)).toEqual({ recorded: 'new', marked: 0 });
    expect(await record(AUTHOR, 2)).toEqual({ capped: true });
    expect(await erasure(AUTHOR)).toBeUndefined();
    // A repeat is not a new erasure: answered past the cap.
    expect(await record(OTHER, 2)).toEqual({ recorded: 'existing', marked: 0 });
  });
});

describe('the endpoint', () => {
  const call = async (method: string, body?: unknown, via = handler) => {
    let status = 0;
    let payload: unknown;
    const res = {
      status(code: number) {
        status = code;
        return res;
      },
      json(data: unknown) {
        payload = data;
        return res;
      },
      end() {
        return res;
      },
      setHeader: vi.fn(),
    };
    await via({ method, body, headers: {} } as never, res as never);
    return { status, payload };
  };
  const sign = (over: Record<string, unknown> = {}, kid = KID) =>
    new CompactSign(
      new TextEncoder().encode(
        JSON.stringify({
          kind: 'fp-author-erase',
          userId: AUTHOR,
          at: new Date().toISOString(),
          ...over,
        })
      )
    )
      .setProtectedHeader({ alg: 'EdDSA', iss: 'data.civitai.com', kid } as never)
      .sign(keys.privateKey);

  beforeEach(() => {
    envMock.set({
      FEATURE_PAGES_ERASE_JWKS_URL: JWKS_URL,
      FEATURE_PAGES_ERASE_KIDS: [KID],
      FEATURE_PAGES_ERASE_HOURLY_CAP: 20,
    });
    redisMock.redis.del.mockClear();
    // The platform's key set, served at the configured URL only.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url !== JWKS_URL) throw new Error(`unexpected fetch ${url}`);
        return new Response(JSON.stringify(jwks), {
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );
  });

  it('records a signed erasure, answers a repeat the same, and refuses the rest by class', async () => {
    const c = (await seed('mine')).comment.sourceId;
    const jws = await sign();
    expect(await call('POST', { jws })).toEqual({
      status: 200,
      payload: { userId: AUTHOR, recorded: 'new' },
    });
    expect((await mirrorRow(c)).pushedState).toBe('erased');
    // The author's cached platform handle is forgotten with the erasure.
    expect(redisMock.redis.del).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`feature-pages-viewer-handle:${AUTHOR}$`))
    );
    expect(await call('POST', { jws })).toEqual({
      status: 200,
      payload: { userId: AUTHOR, recorded: 'existing' },
    });
    expect(await call('POST', { token: jws })).toEqual({
      status: 400,
      payload: { error: 'malformed' },
    });
    expect(await call('POST', { jws: await sign({}, 'other-kid') })).toEqual({
      status: 401,
      payload: { error: 'unknown_kid' },
    });
    expect(await call('POST', { jws: await sign({ userId: OTHER, kind: 'other' }) })).toEqual({
      status: 401,
      payload: { error: 'wrong_kind' },
    });
    expect(await erasure(OTHER)).toBeUndefined();
  });

  it('503 cache_unavailable when the handle cannot be forgotten, and the retry forgets it', async () => {
    const c = (await seed('mine')).comment.sourceId;
    const jws = await sign();
    redisMock.redis.del.mockRejectedValueOnce(new Error('redis down'));
    expect(await call('POST', { jws })).toEqual({
      status: 503,
      payload: { error: 'cache_unavailable' },
    });
    expect((await mirrorRow(c)).pushedState).toBe('erased');
    redisMock.redis.del.mockClear();
    expect(await call('POST', { jws })).toEqual({
      status: 200,
      payload: { userId: AUTHOR, recorded: 'existing' },
    });
    expect(redisMock.redis.del).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`feature-pages-viewer-handle:${AUTHOR}$`))
    );
  });

  it('405 for another method, 503 while braked or unconfigured', async () => {
    expect((await call('GET')).status).toBe(405);
    const jws = await sign();
    flags.erase = false;
    expect(await call('POST', { jws })).toEqual({ status: 503, payload: { error: 'disabled' } });
    flags.erase = true;
    envMock.set({ FEATURE_PAGES_ERASE_KIDS: [] });
    expect(await call('POST', { jws })).toEqual({
      status: 503,
      payload: { error: 'not_configured' },
    });
    expect(await erasure(AUTHOR)).toBeUndefined();
  });

  it('503 rate_capped past the hourly cap', async () => {
    envMock.set({ FEATURE_PAGES_ERASE_HOURLY_CAP: 1 });
    await record(OTHER);
    expect(await call('POST', { jws: await sign() })).toEqual({
      status: 503,
      payload: { error: 'rate_capped' },
    });
    expect(redisMock.redis.del).not.toHaveBeenCalled();
  });

  it('503 keys_unavailable when the key set is unreachable, so the platform retries', async () => {
    const jws = await sign();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      })
    );
    // A fresh module, so no key set is cached from an earlier test.
    vi.resetModules();
    const fresh = (await import('~/pages/api/webhooks/feature-pages-author-erase')).default;
    expect(await call('POST', { jws }, fresh as never)).toEqual({
      status: 503,
      payload: { error: 'keys_unavailable' },
    });
  });

  it('503 not_configured while the erasure table is not migrated', async () => {
    await q(`ALTER TABLE "FeaturePageAuthorErasure" RENAME TO "FeaturePageAuthorErasure_away"`);
    try {
      expect(await call('POST', { jws: await sign() })).toEqual({
        status: 503,
        payload: { error: 'not_configured' },
      });
    } finally {
      await q(`ALTER TABLE "FeaturePageAuthorErasure_away" RENAME TO "FeaturePageAuthorErasure"`);
    }
  });
});
