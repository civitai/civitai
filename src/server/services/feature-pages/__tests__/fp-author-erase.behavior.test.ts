import { CompactSign, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import '~/__tests__/mocks/logging.mock';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  clearFpScans,
  readFpMirrorVersion,
  readFpTextScan,
  recordFpAuthorErasure,
  recordFpPush,
  unclearFpScan,
} from '@civitai/db-queries/feature-page-comments';
import type * as FliptClient from '~/server/flipt/client';
import type * as MirrorService from '~/server/services/feature-pages/mirror.service';
import {
  AUTHOR,
  OTHER,
  bootFpDatabase,
  mirrorRow,
  pg,
  q,
  resetFpState,
  runMirror,
  seedFpComment,
} from '~/server/services/feature-pages/__tests__/fp-harness';

// The data platform's author erasure, from the signed request to the recorded fact, and the scan
// clear the platform's reads key on, against real Postgres.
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
const flags = vi.hoisted(() => ({ mirror: true, textScan: true, erase: true }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async (flag: string) =>
    flag === 'feature-pages-mirror'
      ? flags.mirror
      : flag === 'feature-pages-author-erase'
      ? flags.erase
      : flag === 'text-scan' && flags.textScan,
}));

const JWKS_URL = 'https://data.test/.well-known/erase-jwks.json';
const KID = 'pd-origin-1';

let mirror: typeof MirrorService;
let handler: (req: never, res: never) => Promise<unknown>;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: unknown;
beforeAll(async () => {
  await bootFpDatabase(holder);
  mirror = await import('~/server/services/feature-pages/mirror.service');
  handler = (await import('~/pages/api/webhooks/feature-pages-author-erase')).default as never;
  keys = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: KID, alg: 'EdDSA' }] };
});
afterAll(async () => {
  await pg.db.close();
});
beforeEach(async () => {
  await resetFpState(flags);
  flags.textScan = true;
  flags.erase = true;
  await q(`DELETE FROM "FeaturePageAuthorErasure"`);
  await q(`UPDATE "User" SET "bannedAt" = NULL`);
});

const kysely = () => holder.kysely as Kysely<DB>;
const seed = (text: string, opts?: { userId?: number; scanned?: boolean }) =>
  seedFpComment(mirror, text, opts);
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
    const prior = { [a]: 'visible', [b]: 'hidden' };

    expect(await record(AUTHOR)).toEqual({ recorded: 'new', marked: 2 });
    expect((await mirrorRow(a)).pushedState).toBe('erased');
    expect((await mirrorRow(b)).pushedState).toBe('erased');
    expect((await mirrorRow(other)).pushedState).toBe('visible');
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
    expect((await erasure(AUTHOR)).priorStates).toEqual({ [a]: 'visible', [late]: 'hidden' });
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

describe('the scan clear', () => {
  const cleared = async (id: number) => {
    const row = await mirrorRow(id);
    return row.scanClearVersion === row.version;
  };
  const outcome = (scam: boolean, labels = scam ? ['scam'] : []) => ({
    scam: { detected: scam, reason: 'r' },
    csam: { detected: false, reason: 'r' },
    triggeredLabels: labels,
    nsfwLevel: null,
  });
  /** A verdict's apply through the CommentV3 adapter, after its verdict row is written. */
  const apply = async (
    entityId: number,
    {
      scam = false,
      noSubject = false,
      labels,
    }: { scam?: boolean; noSubject?: boolean; labels?: string[] } = {}
  ) => {
    const { scamModerationAdapters } = await import('~/server/services/text-scan/scam.adapter');
    const { getTextScanProfile } = await import('~/server/services/text-scan/profiles');
    const subject = (await getTextScanProfile('CommentV3')!.load([entityId])).get(entityId);
    return scamModerationAdapters.CommentV3.applyTextScan!({
      entityId,
      workflowId: `wf-${entityId}`,
      outcome: outcome(scam, labels),
      subject: noSubject ? undefined : subject,
      textHash: 'h',
    } as never);
  };
  const verdict = async (id: number, labels: string[] = []) => {
    const { currentScanContentHashes } = await import('~/server/services/text-scan/submit');
    const hash = (await currentScanContentHashes('CommentV3', [id])).get(id)!;
    await q(
      `INSERT INTO "EntityModeration"("entityType", "entityId", status, "contentHash", "triggeredLabels")
       VALUES ('CommentV3', $1, 'Succeeded', $2, $3)
       ON CONFLICT ("entityType", "entityId") DO UPDATE SET status = 'Succeeded',
         "contentHash" = EXCLUDED."contentHash", "triggeredLabels" = EXCLUDED."triggeredLabels"`,
      [id, hash, labels]
    );
    return hash;
  };

  it("a clean verdict's apply clears the text version; a flagged one does not", async () => {
    const clean = (await seed('fine', { scanned: false })).comment.sourceId;
    const flagged = (await seed('a scam link', { scanned: false })).comment.sourceId;
    await verdict(clean);
    await verdict(flagged, ['scam']);
    dbMock.dbWrite.textScanHold.create.mockResolvedValue({ id: 1 } as never);
    await apply(clean);
    await apply(flagged, { scam: true });
    expect(await cleared(clean)).toBe(true);
    expect(await cleared(flagged)).toBe(false);
  });

  it('a later verdict that is not clean on the cleared version withdraws the clear', async () => {
    const raised = (await seed('fine at first')).comment.sourceId;
    const failed = (await seed('fine as well')).comment.sourceId;
    const untouched = (await seed('still fine')).comment.sourceId;
    expect(await cleared(raised)).toBe(true);
    // The same text, raised to scam by a later callback.
    await verdict(raised, ['scam']);
    dbMock.dbWrite.textScanHold.create.mockResolvedValue({ id: 1 } as never);
    await apply(raised, { scam: true });
    expect(await cleared(raised)).toBe(false);
    // A later scan of the same text that failed.
    const hash = await verdict(failed);
    await q(`UPDATE "EntityModeration" SET status = 'Failed' WHERE "entityId" = $1`, [failed]);
    const { scamModerationAdapters } = await import('~/server/services/text-scan/scam.adapter');
    await scamModerationAdapters.CommentV3.applyFailure!({
      entityId: failed,
      workflowId: 'wf',
      status: 'failed',
    });
    expect(await cleared(failed)).toBe(false);
    expect(await readFpTextScan(kysely(), failed, hash)).toBe('not clean');
    expect(await cleared(untouched)).toBe(true);
  });

  it('a not-clean verdict on older text or another hash leaves the current clear alone', async () => {
    const id = (await seed('fine')).comment.sourceId;
    const hash = await verdict(id, ['scam']);
    const { version } = await mirrorRow(id);
    await q(
      `UPDATE "FeaturePageCommentMirror" SET version = version + 1, "scanClearVersion" = version + 1
       WHERE "commentId" = $1`,
      [id]
    );
    expect(await unclearFpScan(kysely(), { commentId: id, version, hash })).toBe(false);
    expect(
      await unclearFpScan(kysely(), { commentId: id, version: version + 1, hash: 'other' })
    ).toBe(false);
    expect(await cleared(id)).toBe(true);
    expect(await unclearFpScan(kysely(), { commentId: id, version: version + 1, hash })).toBe(true);
    expect(await cleared(id)).toBe(false);
  });

  it('the push records the clear of an edit that left the scanned text unchanged', async () => {
    const id = (await seed('fine')).comment.sourceId;
    // An edit the scan sees as the same text: the version moves, and no new verdict comes.
    await q(
      `UPDATE "FeaturePageCommentMirror" SET version = version + 1, "contentAt" = now()
       WHERE "commentId" = $1`,
      [id]
    );
    expect(await cleared(id)).toBe(false);
    await runMirror(mirror);
    expect(await cleared(id)).toBe(true);
  });

  it('the text scan reads pending until the clean verdict is recorded as cleared', async () => {
    const id = (await seed('fine', { scanned: false })).comment.sourceId;
    const hash = await verdict(id);
    expect(await readFpTextScan(kysely(), id, hash)).toBe('pending');
    await mirror.clearFpScanAfterVerdict(id);
    expect(await readFpTextScan(kysely(), id, hash)).toBe('clean');
    // An author out of standing is never recorded as cleared; the standing gate holds the row.
    await q(
      `UPDATE "FeaturePageCommentMirror" SET "scanClearVersion" = NULL WHERE "commentId" = $1`,
      [id]
    );
    await q(`UPDATE "User" SET "bannedAt" = now() WHERE id = $1`, [AUTHOR]);
    expect(await readFpTextScan(kysely(), id, hash)).toBe('clean');
  });

  it('no clear when an apply step fails', async () => {
    const id = (await seed('fine', { scanned: false })).comment.sourceId;
    // The stored verdict reads clean, so only the failed step can hold the clear back.
    await verdict(id);
    // With no subject the scam action throws: the apply fails, to be retried. No triggered label,
    // so nothing but the failure holds the clear back.
    await expect(apply(id, { scam: true, noSubject: true, labels: [] })).rejects.toThrow();
    expect(await cleared(id)).toBe(false);
  });

  it('no clear with no current hash (scanning not active), even over a clean verdict row', async () => {
    const id = (await seed('fine', { scanned: false })).comment.sourceId;
    await verdict(id);
    flags.textScan = false;
    await mirror.clearFpScanAfterVerdict(id);
    expect(await cleared(id)).toBe(false);
  });

  it('no clear for an author out of standing', async () => {
    const id = (await seed('fine', { scanned: false })).comment.sourceId;
    await verdict(id);
    await q(`UPDATE "User" SET "bannedAt" = now() WHERE id = $1`, [AUTHOR]);
    await mirror.clearFpScanAfterVerdict(id);
    expect(await cleared(id)).toBe(false);
  });

  it('an edit between the version read and the write leaves it uncleared', async () => {
    const id = (await seed('fine', { scanned: false })).comment.sourceId;
    const hash = await verdict(id);
    const version = (await readFpMirrorVersion(kysely(), id))!;
    await q(`UPDATE "FeaturePageCommentMirror" SET version = version + 1 WHERE "commentId" = $1`, [
      id,
    ]);
    expect(await clearFpScans(kysely(), [{ commentId: id, version, hash }])).toEqual([]);
    expect((await mirrorRow(id)).scanClearVersion).toBeNull();
  });

  it('the sweep clears one the verdict path missed, and counts it late past 30 minutes', async () => {
    const id = (await seed('fine', { scanned: false })).comment.sourceId;
    await verdict(id);
    await q(`UPDATE "CommentV3" SET "updatedAt" = now() - interval '31 minutes' WHERE id = $1`, [
      id,
    ]);
    await q(
      `UPDATE "FeaturePageCommentMirror" SET "contentAt" = now() - interval '31 minutes' WHERE "commentId" = $1`,
      [id]
    );
    expect(await mirror.runFpSweep()).toMatchObject({ cleared: 1, clearedLate: 1 });
    expect(await cleared(id)).toBe(true);
    expect(await mirror.runFpSweep()).toMatchObject({ cleared: 0, clearedLate: 0 });
  });

  it('the sweep does not count a clear inside the 30 minutes as late', async () => {
    const id = (await seed('fine', { scanned: false })).comment.sourceId;
    await verdict(id);
    // Past the sweep's grace for the scan, but the text is ten minutes old.
    await q(`UPDATE "CommentV3" SET "updatedAt" = now() - interval '10 minutes' WHERE id = $1`, [
      id,
    ]);
    await q(
      `UPDATE "FeaturePageCommentMirror" SET "contentAt" = now() - interval '10 minutes' WHERE "commentId" = $1`,
      [id]
    );
    expect(await mirror.runFpSweep()).toMatchObject({ cleared: 1, clearedLate: 0 });
  });

  it('the backfill walks every row in pages and counts each by why it was or was not cleared', async () => {
    const done = (await seed('cleared already')).comment.sourceId;
    const clean = (await seed('clean', { scanned: false })).comment.sourceId;
    const unscanned = (await seed('no verdict yet', { scanned: false })).comment.sourceId;
    const flagged = (await seed('a scam link', { scanned: false })).comment.sourceId;
    const banned = (await seed('theirs', { userId: OTHER, scanned: false })).comment.sourceId;
    await verdict(clean);
    await verdict(flagged, ['scam']);
    await verdict(banned);
    await q(`UPDATE "User" SET "bannedAt" = now() WHERE id = $1`, [OTHER]);

    // Pages of two, so the cursor crosses pages; nothing here is old enough for the sweep.
    expect(await mirror.backfillFpScanClears({ batch: 2 })).toEqual({
      cleared: 1,
      alreadyCleared: 1,
      unsettled: 1,
      notClean: 1,
      notCleared: 1,
    });
    expect(await cleared(done)).toBe(true);
    expect(await cleared(clean)).toBe(true);
    expect(await cleared(unscanned)).toBe(false);
    expect(await cleared(flagged)).toBe(false);
    expect(await cleared(banned)).toBe(false);
  });

  it('a failed backstop clear does not fail the sweep', async () => {
    const id = (await seed('fine', { scanned: false })).comment.sourceId;
    await verdict(id);
    await q(`UPDATE "CommentV3" SET "updatedAt" = now() - interval '31 minutes' WHERE id = $1`, [
      id,
    ]);
    await q(`CREATE FUNCTION fp_refuse_clear() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'lock timeout'; END $$`);
    await q(`CREATE TRIGGER fp_refuse_clear BEFORE UPDATE OF "scanClearVersion"
      ON "FeaturePageCommentMirror" FOR EACH ROW EXECUTE FUNCTION fp_refuse_clear()`);
    try {
      expect(await mirror.runFpSweep()).toMatchObject({ cleared: 0, clearedLate: 0 });
    } finally {
      await q(`DROP TRIGGER fp_refuse_clear ON "FeaturePageCommentMirror"`);
      await q(`DROP FUNCTION fp_refuse_clear()`);
    }
    expect(await cleared(id)).toBe(false);
  });
});
