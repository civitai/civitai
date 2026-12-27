import { readFileSync } from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  checkHoldsBeforeApprove,
  claimApprove,
  clearHold,
  getOpenHoldCountsBySlug,
  hadLateHold,
  lockAppAndReadApproveRunning,
  markReplacedBy,
  placeHold,
  PublishRequestHeldError,
  releaseApproveClaim,
  replaceOwnPendingRequest,
  resolveHoldsAtApprove,
} from '~/server/services/blocks/publish-request-holds.service';
import {
  NO_LONGER_PENDING_REFUSAL,
  ReplaceDuringApproveError,
  replacedByOf,
} from '~/shared/utils/publish-request-replaced';
import { MAX_OPEN_HOLDS_PER_APP } from '~/shared/constants/publish-request-holds.constants';
import { SHARED_HTML_SINK_HOLD_LABEL } from '~/server/services/blocks/shared-html-sink-check';
import {
  assertSharedHtmlSinksHeldAtApprove,
  SHARED_HTML_SINK_CHECK_FAILED_REFUSAL,
  syncSharedHtmlSinkHold,
  type SinkCheckDb,
} from '~/server/services/blocks/shared-html-sink-check.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const MIGRATION = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations/20270114120000_app_publish_request_holds/migration.sql'
);

type Raw = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;

const AGENT = 900;
const HUMAN = 901;
const REASON = 'security check still running';
const OVERRIDE = 'checked by hand, the finding is a false alarm';

let db: PGlite;
let raw: Raw;

function asRaw(c: { query: PGlite['query'] }): Raw {
  return {
    $queryRaw: pgliteRaw(c as PGlite).queryRaw,
    $executeRaw: pgliteRaw(c as PGlite).executeRaw,
  } as unknown as Raw;
}

async function tx<T>(f: (t: Raw) => Promise<T>): Promise<T> {
  return db.transaction((t) => f(asRaw(t as unknown as PGlite)));
}

async function addRequest(id: string, slug: string, status = 'pending', kind = 'onsite') {
  const table = kind === 'onsite' ? 'app_block_publish_requests' : 'app_listing_publish_requests';
  await db.query(`INSERT INTO ${table} (id, slug, status) VALUES ($1, $2, $3)`, [id, slug, status]);
}

const place = (publishRequestId: string, kind: 'onsite' | 'listing' = 'onsite') =>
  tx((t) =>
    placeHold(t, {
      publishRequestId,
      kind,
      actorUserId: AGENT,
      reason: REASON,
      label: 'code-check',
    })
  );

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    SET TIME ZONE 'UTC';
    CREATE TABLE "User" (id INT PRIMARY KEY, username TEXT);
    INSERT INTO "User" VALUES (900, 'mod-agent'), (901, 'mod-human');
    CREATE TABLE app_block_publish_requests (
      id TEXT PRIMARY KEY, slug TEXT, status TEXT, submitted_by_user_id INT,
      file_summary JSONB NOT NULL DEFAULT '{}', updated_at TIMESTAMPTZ,
      agent_review_override_reason TEXT
    );
    CREATE TABLE app_listing_publish_requests (id TEXT PRIMARY KEY, slug TEXT, status TEXT);
    CREATE TABLE app_review_agent_reports (
      id TEXT PRIMARY KEY, publish_request_id TEXT NOT NULL, status TEXT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL, completed_at TIMESTAMPTZ,
      code_review JSONB, security_audit JSONB, scope_verdicts JSONB
    );
    CREATE TABLE "ModActivity" (
      id SERIAL PRIMARY KEY, "userId" INT, activity TEXT, "entityType" TEXT, "entityId" INT,
      "createdAt" TIMESTAMPTZ DEFAULT now()
    );
  `);
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  raw = asRaw(db);
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(`
    TRUNCATE app_publish_request_holds, app_publish_request_approve_claims, app_block_publish_requests,
      app_listing_publish_requests, app_review_agent_reports, "ModActivity" RESTART IDENTITY;
  `);
});

describe('placing and clearing', () => {
  it('records who placed it, the label, the reason and when', async () => {
    await addRequest('pubreq_a', 'app-a');
    const hold = await place('pubreq_a');
    expect(hold).toMatchObject({
      slug: 'app-a',
      placedByUserId: AGENT,
      placedByUsername: 'mod-agent',
      placedByLabel: 'code-check',
      reason: REASON,
      clearedAt: null,
    });
    expect(hold.createdAt).toBeInstanceOf(Date);
  });

  it('refuses a hold on an approved request', async () => {
    await addRequest('pubreq_a', 'app-a', 'approved');
    await expect(place('pubreq_a')).rejects.toThrow(/already approved/);
  });

  it(`caps open holds at ${MAX_OPEN_HOLDS_PER_APP} per app`, async () => {
    await addRequest('pubreq_a', 'app-a');
    for (let i = 0; i < MAX_OPEN_HOLDS_PER_APP; i++) await place('pubreq_a');
    await expect(place('pubreq_a')).rejects.toThrow(/open holds/);
  });

  it('every clear needs a reason, the placer included', async () => {
    await addRequest('pubreq_a', 'app-a');
    const hold = await place('pubreq_a');
    await expect(
      clearHold(raw, { holdId: hold.id, actorUserId: AGENT, reason: '' })
    ).rejects.toThrow(/reason/);
    await clearHold(raw, { holdId: hold.id, actorUserId: HUMAN, reason: 'check finished, clean' });
    expect((await getOpenHoldCountsBySlug(raw, ['app-a']))?.get('app-a')).toBeUndefined();
    await expect(
      clearHold(raw, { holdId: hold.id, actorUserId: HUMAN, reason: 'check finished, clean' })
    ).rejects.toThrow(/already cleared/);
  });
});

describe('approve', () => {
  it('is refused while a hold is open, naming the hold', async () => {
    await addRequest('pubreq_a', 'app-a');
    await place('pubreq_a');
    const err = await checkHoldsBeforeApprove(raw, { slug: 'app-a' }).catch((e) => e);
    expect(err).toBeInstanceOf(PublishRequestHeldError);
    expect(err.message).toContain('code-check (mod-agent): ' + REASON);
  });

  it('passes with no holds and writes nothing', async () => {
    await addRequest('pubreq_a', 'app-a');
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).resolves.toBeUndefined();
    expect(
      await tx((t) => resolveHoldsAtApprove(t, { slug: 'app-a', actorUserId: HUMAN }))
    ).toEqual({ overridden: [], late: [] });
    expect((await db.query('SELECT 1 FROM "ModActivity"')).rows).toHaveLength(0);
  });

  it('a hold on a withdrawn request still blocks the resubmitted one', async () => {
    await addRequest('pubreq_a', 'app-a');
    await place('pubreq_a');
    await db.query(
      `UPDATE app_block_publish_requests SET status = 'withdrawn' WHERE id = 'pubreq_a'`
    );
    await addRequest('pubreq_b', 'app-a');
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).rejects.toThrow(
      PublishRequestHeldError
    );
  });

  it('an override marks the holds overridden and records a ModActivity row for each', async () => {
    await addRequest('pubreq_a', 'app-a');
    const h1 = await place('pubreq_a');
    const h2 = await place('pubreq_a');
    const decision = { slug: 'app-a', overrideReason: OVERRIDE, shownHoldIds: [h1.id, h2.id] };
    await checkHoldsBeforeApprove(raw, decision);
    await tx((t) => resolveHoldsAtApprove(t, { ...decision, actorUserId: HUMAN }));
    const { rows: holds } = await db.query<{
      cleared_kind: string;
      cleared_reason: string;
      cleared_by_user_id: number;
    }>(
      'SELECT cleared_kind, cleared_reason, cleared_by_user_id FROM app_publish_request_holds ORDER BY id'
    );
    expect(holds).toEqual([
      { cleared_kind: 'overridden', cleared_reason: OVERRIDE, cleared_by_user_id: HUMAN },
      { cleared_kind: 'overridden', cleared_reason: OVERRIDE, cleared_by_user_id: HUMAN },
    ]);
    // The audit trail end to end: from each ModActivity row to its hold's reason and request.
    const { rows: trail } = await db.query(
      `SELECT h.cleared_kind, h.cleared_reason, h.publish_request_id, h.slug
       FROM "ModActivity" m JOIN app_publish_request_holds h ON h.id = m."entityId"
       WHERE m."entityType" = 'publishRequestHold' AND m.activity = 'publishRequestHoldOverride'
       ORDER BY h.id`
    );
    expect(trail).toEqual([
      {
        cleared_kind: 'overridden',
        cleared_reason: OVERRIDE,
        publish_request_id: 'pubreq_a',
        slug: 'app-a',
      },
      {
        cleared_kind: 'overridden',
        cleared_reason: OVERRIDE,
        publish_request_id: 'pubreq_a',
        slug: 'app-a',
      },
    ]);
    const { rows: acts } = await db.query(
      'SELECT "userId", activity, "entityType", "entityId" FROM "ModActivity" ORDER BY "entityId"'
    );
    expect(acts).toEqual([
      {
        userId: HUMAN,
        activity: 'publishRequestHoldOverride',
        entityType: 'publishRequestHold',
        entityId: h1.id,
      },
      {
        userId: HUMAN,
        activity: 'publishRequestHoldOverride',
        entityType: 'publishRequestHold',
        entityId: h2.id,
      },
    ]);
  });

  it('🔴 an override passes only the holds the moderator was shown; one placed after refuses', async () => {
    await addRequest('pubreq_a', 'app-a');
    const shown = await place('pubreq_a');
    await place('pubreq_a');
    const decision = { slug: 'app-a', overrideReason: OVERRIDE, shownHoldIds: [shown.id] };
    await expect(checkHoldsBeforeApprove(raw, decision)).rejects.toThrow(
      /placed after this review was loaded/
    );
    await expect(
      tx((t) => resolveHoldsAtApprove(t, { ...decision, actorUserId: HUMAN }))
    ).rejects.toThrow(/placed after this review was loaded/);
    expect((await getOpenHoldCountsBySlug(raw, ['app-a']))?.get('app-a')).toBe(2);
    expect((await db.query('SELECT 1 FROM "ModActivity"')).rows).toHaveLength(0);
  });

  it('refuses a short override reason', async () => {
    await addRequest('pubreq_a', 'app-a');
    const h = await place('pubreq_a');
    await expect(
      checkHoldsBeforeApprove(raw, { slug: 'app-a', overrideReason: 'ok.', shownHoldIds: [h.id] })
    ).rejects.toThrow(/override reason/);
  });

  it('🔴 a hold on one app never blocks another, and an override leaves the other app’s hold open', async () => {
    await addRequest('pubreq_a', 'app-a');
    await addRequest('pubreq_b', 'app-b');
    await place('pubreq_a');
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-b' })).resolves.toBeUndefined();
    const hb = await place('pubreq_b');
    await tx((t) =>
      resolveHoldsAtApprove(t, {
        slug: 'app-b',
        actorUserId: HUMAN,
        overrideReason: OVERRIDE,
        shownHoldIds: [hb.id],
      })
    );
    expect((await getOpenHoldCountsBySlug(raw, ['app-a', 'app-b']))?.get('app-a')).toBe(1);
  });

  it('🔴 a cleared or overridden hold stops blocking', async () => {
    await addRequest('pubreq_a', 'app-a');
    const h1 = await place('pubreq_a');
    await clearHold(raw, { holdId: h1.id, actorUserId: HUMAN, reason: 'check finished, clean' });
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).resolves.toBeUndefined();
    const h2 = await place('pubreq_a');
    await tx((t) =>
      resolveHoldsAtApprove(t, {
        slug: 'app-a',
        actorUserId: HUMAN,
        overrideReason: OVERRIDE,
        shownHoldIds: [h2.id],
      })
    );
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).resolves.toBeUndefined();
  });

  it('holds on a listing request block by the same app slug', async () => {
    await addRequest('alpr_a', 'app-a', 'pending', 'listing');
    await place('alpr_a', 'listing');
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).rejects.toThrow(
      PublishRequestHeldError
    );
  });
});

describe('with the table absent', () => {
  it('approve fails closed and the queue count reads as unknown', async () => {
    const bare = new PGlite();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const r = asRaw(bare);
      await expect(checkHoldsBeforeApprove(r, { slug: 'app-a' })).rejects.toThrow(
        /approve is refused/
      );
      expect(await getOpenHoldCountsBySlug(r, ['app-a'])).toBeNull();
    } finally {
      quiet.mockRestore();
      await bare.close();
    }
  });
});

describe('approve claim (on-site approves past their hold check)', () => {
  const claim = (overrides: Record<string, unknown> = {}) =>
    tx((t) =>
      claimApprove(t, {
        slug: 'app-a',
        publishRequestId: 'pubreq_a',
        actorUserId: HUMAN,
        ...overrides,
      })
    );

  it('🔴 refuses a new hold while an approve holds the claim, and allows it once released', async () => {
    await addRequest('pubreq_a', 'app-a');
    const taken = await claim();
    await expect(place('pubreq_a')).rejects.toThrow(/approving this app right now/);
    await releaseApproveClaim(raw, taken);
    await expect(place('pubreq_a')).resolves.toMatchObject({ slug: 'app-a' });
  });

  it('🔴 a second approve of the app is refused while the first holds the claim, and cannot release it', async () => {
    await addRequest('pubreq_a', 'app-a');
    const first = await claim();
    await expect(claim()).rejects.toThrow(/Another approve of this app is already running/);
    await releaseApproveClaim(raw, { slug: 'app-a', token: 'not-the-first-token' });
    await expect(place('pubreq_a')).rejects.toThrow(/approving this app right now/);
    await releaseApproveClaim(raw, first);
    await expect(claim()).resolves.toMatchObject({ slug: 'app-a' });
  });

  it('an expired claim is replaced by the next approve', async () => {
    await addRequest('pubreq_a', 'app-a');
    await claim();
    await db.query(
      `UPDATE app_publish_request_approve_claims SET claimed_at = now() - interval '1 hour'`
    );
    await expect(claim()).resolves.toMatchObject({ slug: 'app-a' });
  });

  it('a claim left by a crashed approve stops blocking after it expires', async () => {
    await addRequest('pubreq_a', 'app-a');
    await claim();
    await db.query(
      `UPDATE app_publish_request_approve_claims SET claimed_at = now() - interval '1 hour'`
    );
    await expect(place('pubreq_a')).resolves.toMatchObject({ slug: 'app-a' });
  });

  it('is refused, and takes no claim, when an open hold was not shown', async () => {
    await addRequest('pubreq_a', 'app-a');
    await place('pubreq_a');
    await expect(claim({ overrideReason: OVERRIDE, shownHoldIds: [] })).rejects.toThrow(
      PublishRequestHeldError
    );
    expect((await db.query('SELECT 1 FROM app_publish_request_approve_claims')).rows).toHaveLength(
      0
    );
  });

  // A start reads the claim under the same app lock, so the run this refuses on is one that began
  // before the claim; the gate's full SQL is in approve-agent-gate.pglite.test.ts.
  it('🔴 with the agent-review lane on, refuses while the newest run is running and takes no claim', async () => {
    await addRequest('pubreq_a', 'app-a');
    await db.query(
      `INSERT INTO app_review_agent_reports (id, publish_request_id, status, started_at)
       VALUES ('arar_1', 'pubreq_a', 'running', now())`
    );
    await expect(claim({ agentReview: { overrideReason: null } })).rejects.toThrow(
      PublishRequestHeldError
    );
    expect((await db.query('SELECT 1 FROM app_publish_request_approve_claims')).rows).toHaveLength(
      0
    );
    await expect(claim()).resolves.toMatchObject({ slug: 'app-a' });
  });

  it('with the agent-review lane on, claims once the newest run completed clean', async () => {
    await addRequest('pubreq_a', 'app-a');
    await db.query(
      `INSERT INTO app_review_agent_reports
         (id, publish_request_id, status, started_at, completed_at, code_review, security_audit, scope_verdicts)
       VALUES ('arar_1', 'pubreq_a', 'complete', now(), now(), '{}', $1, '{}')`,
      [
        JSON.stringify({
          impersonationCheck: {
            status: 'complete',
            ranAt: new Date(Date.now() + 1000).toISOString(),
          },
        }),
      ]
    );
    await expect(
      claim({ agentReview: { overrideReason: 'Reviewed the code by hand instead' } })
    ).resolves.toMatchObject({ slug: 'app-a', agentReviewOverrideReason: null });
  });

  // The approve records this reason, so a run that failed after the approve's precheck still gets
  // its override stored and audited.
  it('🔴 with the agent-review lane on, returns the override reason when the newest run failed', async () => {
    await addRequest('pubreq_a', 'app-a');
    await db.query(
      `INSERT INTO app_review_agent_reports (id, publish_request_id, status, started_at)
       VALUES ('arar_1', 'pubreq_a', 'failed', now())`
    );
    await expect(
      claim({ agentReview: { overrideReason: '  Reviewed the code by hand instead ' } })
    ).resolves.toMatchObject({ agentReviewOverrideReason: 'Reviewed the code by hand instead' });
  });

  // What an agent-review start reads before inserting its running row.
  it('🔴 lockAppAndReadApproveRunning sees a live claim on the same app only, until released', async () => {
    await addRequest('pubreq_a', 'app-a');
    await expect(tx((t) => lockAppAndReadApproveRunning(t, 'app-a'))).resolves.toBe(false);
    const taken = await claim();
    await expect(tx((t) => lockAppAndReadApproveRunning(t, 'app-a'))).resolves.toBe(true);
    await expect(tx((t) => lockAppAndReadApproveRunning(t, 'app-b'))).resolves.toBe(false);
    await releaseApproveClaim(raw, taken);
    await expect(tx((t) => lockAppAndReadApproveRunning(t, 'app-a'))).resolves.toBe(false);
  });
});

describe('the per-app lock', () => {
  // pglite is one connection, so no test can race two transactions; instead each entry point is
  // checked to hold the app's advisory lock before its transaction ends.
  async function holdsAppLock(t: Raw, slug: string) {
    const rows = await t.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
        AND classid = ${0x41525648}::bigint::oid AND objsubid = 2
        AND objid = (hashtext(${slug})::bigint & 4294967295)::oid`;
    return rows[0].n > 0;
  }

  it('🔴 placeHold takes it', async () => {
    await addRequest('pubreq_a', 'app-a');
    const locked = await tx(async (t) => {
      await placeHold(t, {
        publishRequestId: 'pubreq_a',
        kind: 'onsite',
        actorUserId: AGENT,
        reason: REASON,
        label: 'code-check',
      });
      return holdsAppLock(t, 'app-a');
    });
    expect(locked).toBe(true);
  });

  it('🔴 claimApprove takes it', async () => {
    await addRequest('pubreq_a', 'app-a');
    const locked = await tx(async (t) => {
      await claimApprove(t, { slug: 'app-a', publishRequestId: 'pubreq_a', actorUserId: HUMAN });
      return holdsAppLock(t, 'app-a');
    });
    expect(locked).toBe(true);
  });

  it('🔴 replaceOwnPendingRequest takes it', async () => {
    await addRequest('pubreq_a', 'app-a');
    await db.query(`UPDATE app_block_publish_requests SET submitted_by_user_id = 42`);
    const locked = await tx(async (t) => {
      await replaceOwnPendingRequest(t, {
        slug: 'app-a',
        publishRequestId: 'pubreq_a',
        submittedByUserId: 42,
      });
      return holdsAppLock(t, 'app-a');
    });
    expect(locked).toBe(true);
  });

  it('🔴 resolveHoldsAtApprove takes it', async () => {
    await addRequest('pubreq_a', 'app-a');
    const locked = await tx(async (t) => {
      await resolveHoldsAtApprove(t, { slug: 'app-a', actorUserId: HUMAN });
      return holdsAppLock(t, 'app-a');
    });
    expect(locked).toBe(true);
  });

  it('is the lock of that app only, and is released when the transaction ends', async () => {
    await addRequest('pubreq_a', 'app-a');
    const other = await tx(async (t) => {
      await resolveHoldsAtApprove(t, { slug: 'app-a', actorUserId: HUMAN });
      return holdsAppLock(t, 'app-b');
    });
    expect(other).toBe(false);
    expect(await holdsAppLock(raw, 'app-a')).toBe(false);
  });
});

describe('the final check after an on-site approve has committed', () => {
  async function lateHold() {
    await addRequest('pubreq_a', 'app-a');
    await tx((t) =>
      claimApprove(t, { slug: 'app-a', publishRequestId: 'pubreq_a', actorUserId: HUMAN })
    );
    await db.query(
      `UPDATE app_publish_request_approve_claims SET claimed_at = now() - interval '1 hour'`
    );
    return place('pubreq_a');
  }

  it('🔴 does not refuse over a hold placed after the claim expired: returns it as late, leaves it open, and records it', async () => {
    const hold = await lateHold();
    await expect(
      tx((t) =>
        resolveHoldsAtApprove(t, {
          slug: 'app-a',
          actorUserId: HUMAN,
          shownHoldIds: [],
          afterSideEffects: true,
        })
      )
    ).resolves.toEqual({ overridden: [], late: [hold.id] });
    const [row] = (
      await db.query<{ cleared_at: Date | null }>(
        'SELECT cleared_at FROM app_publish_request_holds WHERE id = $1',
        [hold.id]
      )
    ).rows;
    expect(row.cleared_at).toBeNull();
    expect(
      (await db.query('SELECT "userId", activity, "entityType", "entityId" FROM "ModActivity"'))
        .rows
    ).toEqual([
      {
        userId: HUMAN,
        activity: 'publishRequestHoldLateResuspend',
        entityType: 'publishRequestHold',
        entityId: hold.id,
      },
    ]);
  });

  it('🔴 hadLateHold finds the late re-suspend on that app only, and stays true once the hold is cleared', async () => {
    const hold = await lateHold();
    expect(await hadLateHold(raw, 'app-a')).toBe(false);
    await tx((t) =>
      resolveHoldsAtApprove(t, {
        slug: 'app-a',
        actorUserId: HUMAN,
        shownHoldIds: [],
        afterSideEffects: true,
      })
    );
    expect(await hadLateHold(raw, 'app-a')).toBe(true);
    expect(await hadLateHold(raw, 'app-b')).toBe(false);
    await clearHold(raw, { holdId: hold.id, actorUserId: HUMAN, reason: 'check finished, clean' });
    expect(await hadLateHold(raw, 'app-a')).toBe(true);
  });

  it('a shown hold is still overridden alongside a late one', async () => {
    const shown = await lateHold();
    const late = await place('pubreq_a');
    await expect(
      tx((t) =>
        resolveHoldsAtApprove(t, {
          slug: 'app-a',
          actorUserId: HUMAN,
          shownHoldIds: [shown.id],
          overrideReason: OVERRIDE,
          afterSideEffects: true,
        })
      )
    ).resolves.toEqual({ overridden: [shown.id], late: [late.id] });
  });

  it('still refuses that hold before any side effect', async () => {
    await lateHold();
    await expect(
      tx((t) => resolveHoldsAtApprove(t, { slug: 'app-a', actorUserId: HUMAN, shownHoldIds: [] }))
    ).rejects.toThrow(PublishRequestHeldError);
  });

  it('🔴 the late hold it leaves open blocks the store-card approve that would un-suspend the app, until overridden', async () => {
    const hold = await lateHold();
    await tx((t) =>
      resolveHoldsAtApprove(t, {
        slug: 'app-a',
        actorUserId: HUMAN,
        shownHoldIds: [],
        afterSideEffects: true,
      })
    );
    await addRequest('alpr_a', 'app-a', 'pending', 'listing');
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).rejects.toThrow(
      PublishRequestHeldError
    );
    await expect(
      tx((t) => resolveHoldsAtApprove(t, { slug: 'app-a', actorUserId: HUMAN, shownHoldIds: [] }))
    ).rejects.toThrow(PublishRequestHeldError);
    await expect(
      tx((t) =>
        resolveHoldsAtApprove(t, {
          slug: 'app-a',
          actorUserId: HUMAN,
          shownHoldIds: [hold.id],
          overrideReason: OVERRIDE,
        })
      )
    ).resolves.toEqual({ overridden: [hold.id], late: [] });
  });

  it('🔴 the lock wait timeout does not cover the writes after the lock', async () => {
    await addRequest('pubreq_a', 'app-a');
    const timeout = await tx(async (t) => {
      await resolveHoldsAtApprove(t, { slug: 'app-a', actorUserId: HUMAN, afterSideEffects: true });
      return (await t.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`)[0].lock_timeout;
    });
    expect(timeout).toBe('0');
  });
});

// The shared-content HTML sink check's hold (`shared-html-sink-check.service.ts`), on the real
// holds tables: the hold it places is the ordinary review hold the approve path refuses on.
describe('shared-content HTML sink check hold', () => {
  const sinkDb: SinkCheckDb = { $transaction: (f) => tx(f) };
  const SHARED = { storage: { collections: { posts: { visibility: 'shared', write: 'own' } } } };
  const PRIVATE = { storage: { collections: { notes: { visibility: 'private' } } } };
  const SINK = [{ path: 'src/Feed.tsx', content: Buffer.from('\nel.innerHTML = post.body;\n') }];
  const CLEAN = [{ path: 'src/Feed.tsx', content: Buffer.from('el.textContent = post.body;\n') }];
  const files = (f: typeof SINK) => async () => ({ built: true, files: f });

  async function holdRows() {
    return (
      await db.query<{
        publish_request_id: string;
        placed_by_label: string;
        placed_by_user_id: number;
        reason: string;
        cleared_kind: string | null;
      }>(
        `SELECT publish_request_id, placed_by_label, placed_by_user_id, reason, cleared_kind
         FROM app_publish_request_holds ORDER BY id`
      )
    ).rows;
  }

  it('🔴 a finding places a system hold naming it, and approve is refused until it is overridden', async () => {
    await addRequest('pubreq_a', 'app-a');
    expect(
      await syncSharedHtmlSinkHold(sinkDb, {
        publishRequestId: 'pubreq_a',
        manifest: SHARED,
        readSourceFiles: files(SINK),
      })
    ).toBe('placed');
    const rows = await holdRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      publish_request_id: 'pubreq_a',
      placed_by_label: SHARED_HTML_SINK_HOLD_LABEL,
      placed_by_user_id: -1,
      cleared_kind: null,
    });
    expect(rows[0].reason).toContain('innerHTML at src/Feed.tsx:2');
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).rejects.toThrow(
      PublishRequestHeldError
    );
    const [hold] = await getOpenHoldsBySlugIds('app-a');
    await expect(
      checkHoldsBeforeApprove(raw, {
        slug: 'app-a',
        overrideReason: OVERRIDE,
        shownHoldIds: [hold],
      })
    ).resolves.toBeUndefined();
  });

  it('a clean version places nothing and clears the open sink-check hold of an earlier request only', async () => {
    await addRequest('pubreq_a', 'app-a');
    await syncSharedHtmlSinkHold(sinkDb, {
      publishRequestId: 'pubreq_a',
      manifest: SHARED,
      readSourceFiles: files(SINK),
    });
    await place('pubreq_a'); // a moderator's hold: never cleared by the check
    await setStatus('pubreq_a', 'withdrawn');
    await addRequest('pubreq_b', 'app-a');
    expect(
      await syncSharedHtmlSinkHold(sinkDb, {
        publishRequestId: 'pubreq_b',
        manifest: SHARED,
        readSourceFiles: files(CLEAN),
      })
    ).toBe('cleared');
    expect((await holdRows()).map((r) => [r.placed_by_label, r.cleared_kind])).toEqual([
      [SHARED_HTML_SINK_HOLD_LABEL, 'cleared'],
      ['code-check', null],
    ]);
  });

  it('a later version with a finding replaces the earlier request hold with its own', async () => {
    await addRequest('pubreq_a', 'app-a');
    await syncSharedHtmlSinkHold(sinkDb, {
      publishRequestId: 'pubreq_a',
      manifest: SHARED,
      readSourceFiles: files(SINK),
    });
    await setStatus('pubreq_a', 'rejected');
    await addRequest('pubreq_b', 'app-a');
    await syncSharedHtmlSinkHold(sinkDb, {
      publishRequestId: 'pubreq_b',
      manifest: SHARED,
      readSourceFiles: files(SINK),
    });
    expect((await holdRows()).map((r) => [r.publish_request_id, r.cleared_kind])).toEqual([
      ['pubreq_a', 'cleared'],
      ['pubreq_b', null],
    ]);
  });

  it('🔴 a superseded request whose check finishes LAST neither clears the newer hold nor places its own', async () => {
    // Clean A, then dirty B; B's check lands first, A's (now withdrawn) lands after it.
    await addRequest('pubreq_a', 'app-a');
    await setStatus('pubreq_a', 'withdrawn');
    await addRequest('pubreq_b', 'app-a');
    await syncSharedHtmlSinkHold(sinkDb, {
      publishRequestId: 'pubreq_b',
      manifest: SHARED,
      readSourceFiles: files(SINK),
    });
    expect(
      await syncSharedHtmlSinkHold(sinkDb, {
        publishRequestId: 'pubreq_a',
        manifest: SHARED,
        readSourceFiles: files(CLEAN),
      })
    ).toBe('stale');
    // Dirty A late: still nothing placed on A.
    expect(
      await syncSharedHtmlSinkHold(sinkDb, {
        publishRequestId: 'pubreq_a',
        manifest: SHARED,
        readSourceFiles: files(SINK),
      })
    ).toBe('stale');
    expect((await holdRows()).map((r) => [r.publish_request_id, r.cleared_kind])).toEqual([
      ['pubreq_b', null],
    ]);
  });

  it('🔴 at approve, a hold the SYSTEM cleared on this request is placed again', async () => {
    await addRequest('pubreq_b', 'app-a');
    await syncSharedHtmlSinkHold(sinkDb, {
      publishRequestId: 'pubreq_b',
      manifest: SHARED,
      readSourceFiles: files(SINK),
    });
    // Another request's check cleared it (the shape an out-of-order check used to produce).
    await db.query(
      `UPDATE app_publish_request_holds SET cleared_at = now(), cleared_by_user_id = -1,
         cleared_kind = 'cleared', cleared_reason = 'system clear' WHERE publish_request_id = 'pubreq_b'`
    );
    expect(
      (
        await assertSharedHtmlSinksHeldAtApprove(sinkDb, {
          publishRequestId: 'pubreq_b',
          manifest: SHARED,
          readSourceFiles: files(SINK),
        })
      ).hold
    ).toBe('placed');
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).rejects.toThrow(
      PublishRequestHeldError
    );
  });

  it('an app with no shared storage reads no file and writes nothing', async () => {
    await addRequest('pubreq_a', 'app-a');
    let reads = 0;
    expect(
      await syncSharedHtmlSinkHold(sinkDb, {
        publishRequestId: 'pubreq_a',
        manifest: PRIVATE,
        readSourceFiles: async () => {
          reads++;
          return { built: true, files: SINK };
        },
      })
    ).toBe('none');
    expect(reads).toBe(0);
    expect(await holdRows()).toEqual([]);
  });

  it('never throws at submit: an unreadable bundle answers failed', async () => {
    await addRequest('pubreq_a', 'app-a');
    expect(
      await syncSharedHtmlSinkHold(sinkDb, {
        publishRequestId: 'pubreq_a',
        manifest: SHARED,
        readSourceFiles: async () => {
          throw new Error('bundle gone');
        },
      })
    ).toBe('failed');
  });

  it('🔴 at approve, a finding the submit never held is held now, and the hold check refuses it as unseen', async () => {
    await addRequest('pubreq_a', 'app-a');
    const out = await assertSharedHtmlSinksHeldAtApprove(sinkDb, {
      publishRequestId: 'pubreq_a',
      manifest: SHARED,
      readSourceFiles: files(SINK),
    });
    expect(out).toEqual({
      findings: [{ path: 'src/Feed.tsx', line: 2, sink: 'innerHTML' }],
      hold: 'placed',
    });
    await expect(
      checkHoldsBeforeApprove(raw, { slug: 'app-a', overrideReason: OVERRIDE, shownHoldIds: [] })
    ).rejects.toThrow(/placed after this review was loaded/);
  });

  it('🔴 the bundle kind reaches the skip list: build output is read when shipped as is, skipped when built', async () => {
    const DIST = [
      {
        path: 'dist/feed.js',
        content: Buffer.from('a();\nb();\nlist.insertAdjacentHTML("beforeend", row.html);\n'),
      },
    ];
    await addRequest('pubreq_a', 'app-a');
    expect(
      await syncSharedHtmlSinkHold(sinkDb, {
        publishRequestId: 'pubreq_a',
        manifest: SHARED,
        readSourceFiles: async () => ({ built: true, files: DIST }),
      })
    ).toBe('none');
    expect(await holdRows()).toEqual([]);
    const out = await assertSharedHtmlSinksHeldAtApprove(sinkDb, {
      publishRequestId: 'pubreq_a',
      manifest: SHARED,
      readSourceFiles: async () => ({ built: false, files: DIST }),
    });
    expect(out).toEqual({
      findings: [{ path: 'dist/feed.js', line: 3, sink: 'insertAdjacentHTML' }],
      hold: 'placed',
    });
    expect((await holdRows())[0].reason).toContain('insertAdjacentHTML at dist/feed.js:3');
  });

  it('at approve, a hold a moderator cleared on this request is not placed again', async () => {
    await addRequest('pubreq_a', 'app-a');
    await syncSharedHtmlSinkHold(sinkDb, {
      publishRequestId: 'pubreq_a',
      manifest: SHARED,
      readSourceFiles: files(SINK),
    });
    const [id] = await getOpenHoldsBySlugIds('app-a');
    await clearHold(raw, { holdId: id, actorUserId: HUMAN, reason: 'read the code: sanitised' });
    expect(
      (
        await assertSharedHtmlSinksHeldAtApprove(sinkDb, {
          publishRequestId: 'pubreq_a',
          manifest: SHARED,
          readSourceFiles: files(SINK),
        })
      ).hold
    ).toBe('exists');
    await expect(checkHoldsBeforeApprove(raw, { slug: 'app-a' })).resolves.toBeUndefined();
  });

  it('🔴 at approve, a check that cannot run refuses (fails closed)', async () => {
    await addRequest('pubreq_a', 'app-a');
    const err = await assertSharedHtmlSinksHeldAtApprove(sinkDb, {
      publishRequestId: 'pubreq_a',
      manifest: SHARED,
      readSourceFiles: async () => {
        throw new Error('bundle gone');
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(PublishRequestHeldError);
    expect(err.message).toBe(SHARED_HTML_SINK_CHECK_FAILED_REFUSAL);
  });

  it('at approve, a clean version places nothing', async () => {
    await addRequest('pubreq_a', 'app-a');
    expect(
      await assertSharedHtmlSinksHeldAtApprove(sinkDb, {
        publishRequestId: 'pubreq_a',
        manifest: SHARED,
        readSourceFiles: files(CLEAN),
      })
    ).toEqual({ findings: [], hold: null });
    expect(await holdRows()).toEqual([]);
  });

  async function setStatus(id: string, status: string) {
    await db.query(`UPDATE app_block_publish_requests SET status = $2 WHERE id = $1`, [id, status]);
  }

  async function getOpenHoldsBySlugIds(slug: string): Promise<number[]> {
    return (
      await db.query<{ id: number }>(
        `SELECT id FROM app_publish_request_holds WHERE slug = $1 AND cleared_at IS NULL ORDER BY id`,
        [slug]
      )
    ).rows.map((r) => r.id);
  }
});

// RESUBMIT REPLACES: an author's new submit replaces their own version waiting for review. These
// pin the compare-and-set and its ordering against a moderator's approve (the app lock + claim).
describe("a resubmit replacing the author's own pending version", () => {
  const AUTHOR = 42;
  const OTHER = 43;
  async function addOwn(id: string, status = 'pending', submittedBy = AUTHOR) {
    await addRequest(id, 'app-a', status);
    await db.query(
      `UPDATE app_block_publish_requests SET submitted_by_user_id = $1 WHERE id = $2`,
      [submittedBy, id]
    );
  }
  const replace = (submittedByUserId = AUTHOR) =>
    tx((t) =>
      replaceOwnPendingRequest(t, {
        slug: 'app-a',
        publishRequestId: 'pubreq_old',
        submittedByUserId,
      })
    );
  const statusOf = async (id: string) =>
    (
      await db.query<{ status: string }>(
        'SELECT status FROM app_block_publish_requests WHERE id = $1',
        [id]
      )
    ).rows[0]?.status;

  it('🔴 retires the author’s own pending version', async () => {
    await addOwn('pubreq_old');
    await expect(replace()).resolves.toBe(true);
    expect(await statusOf('pubreq_old')).toBe('withdrawn');
  });

  it('🔴 never another user’s pending version: refuses, and it stays pending', async () => {
    await addOwn('pubreq_old', 'pending', OTHER);
    await expect(replace()).rejects.toThrow(/pending submission from another user/);
    expect(await statusOf('pubreq_old')).toBe('pending');
  });

  it('🔴 a version approved or rejected a moment earlier is not replaced: the submit goes in beside it', async () => {
    for (const decided of ['approved', 'rejected']) {
      await db.exec('TRUNCATE app_block_publish_requests');
      await addOwn('pubreq_old', decided);
      await expect(replace()).resolves.toBe(false);
      expect(await statusOf('pubreq_old')).toBe(decided);
    }
  });

  it('🔴 refuses while a moderator’s approve of it holds the claim, and replaces once it is released', async () => {
    await addOwn('pubreq_old');
    const claimed = await tx((t) =>
      claimApprove(t, { slug: 'app-a', publishRequestId: 'pubreq_old', actorUserId: HUMAN })
    );
    await expect(replace()).rejects.toBeInstanceOf(ReplaceDuringApproveError);
    expect(await statusOf('pubreq_old')).toBe('pending');
    await releaseApproveClaim(raw, claimed);
    await expect(replace()).resolves.toBe(true);
  });

  it('🔴 an approve arriving after the replace is refused, and takes no claim', async () => {
    await addOwn('pubreq_old');
    await replace();
    const err = await tx((t) =>
      claimApprove(t, { slug: 'app-a', publishRequestId: 'pubreq_old', actorUserId: HUMAN })
    ).catch((e) => e);
    expect(err).toBeInstanceOf(PublishRequestHeldError);
    expect(err.message).toBe(NO_LONGER_PENDING_REFUSAL);
    expect((await db.query('SELECT 1 FROM app_publish_request_approve_claims')).rows).toHaveLength(
      0
    );
  });

  it('names the replacing submission on the replaced row only, keeping its file summary', async () => {
    await addOwn('pubreq_old');
    await db.query(
      `UPDATE app_block_publish_requests SET file_summary = '{"added":["a.ts"]}' WHERE id = 'pubreq_old'`
    );
    await addOwn('pubreq_pending_elsewhere');
    await db.query(
      `UPDATE app_block_publish_requests SET slug = 'app-b' WHERE id = 'pubreq_pending_elsewhere'`
    );
    await replace();
    const replacedBy = { publishRequestId: 'pubreq_new', version: '0.1.1' };
    await expect(markReplacedBy(raw, { publishRequestId: 'pubreq_old', replacedBy })).resolves.toBe(
      true
    );
    // A pending row is never marked.
    await expect(
      markReplacedBy(raw, { publishRequestId: 'pubreq_pending_elsewhere', replacedBy })
    ).resolves.toBe(false);
    const rows = await db.query<{ id: string; file_summary: unknown }>(
      'SELECT id, file_summary FROM app_block_publish_requests ORDER BY id'
    );
    const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r.file_summary]));
    expect(replacedByOf(byId.pubreq_old)).toEqual(replacedBy);
    expect(byId.pubreq_old).toMatchObject({ added: ['a.ts'] });
    expect(replacedByOf(byId.pubreq_pending_elsewhere)).toBeNull();
  });
});
