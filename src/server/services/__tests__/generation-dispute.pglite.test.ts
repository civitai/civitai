import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { GENERATION_DISPUTE_NOTE_MAX } from '@civitai/shared/generation-dispute';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  blockedReviewDemand,
  fileGenerationDispute,
  getGenerationDisputeRevocation,
  getGenerationDisputeStates,
  rawBlockedReasonsOf,
  type RequestAsOwnerSees,
} from '~/server/services/generation-dispute.service';

/**
 * Filing a dispute of a blocked generation (docs/generation-review-plan.md, slice (b)) against the real
 * migration: what can be disputed, the one-per-request rule, revocation, and what its owner is told.
 * The orchestrator read is passed in (it crosses the process boundary); ids are invented.
 */

const MIGRATION = join(
  process.cwd(),
  'packages/civitai-db-schema/prisma/migrations/20280123120000_generation_dispute/migration.sql'
);
const USER = 990000611;
const WORKFLOW = `${USER}-20261215120000000-abcd`;

let pg: PGlite;
const db = pgliteKysely(() => pg);

beforeEach(async () => {
  pg = new PGlite();
  await pg.exec(`CREATE TABLE "User" (id int PRIMARY KEY, meta jsonb);
    INSERT INTO "User" (id, meta) VALUES (${USER}, '{}');`);
  await pg.exec(readFileSync(MIGRATION, 'utf8'));
});

const request = (
  outputs: RequestAsOwnerSees['outputs'],
  createdAt: string | null = new Date().toISOString(),
  rawBlockedReasons: (string | null)[] = outputs.map((o) => o.blockedReason)
): RequestAsOwnerSees => ({ id: WORKFLOW, createdAt, outputs, rawBlockedReasons });
const out = (id: string, blockedReason: string | null, nsfwLevel: string | null = 'x') => ({
  id,
  blockedReason,
  nsfwLevel,
});
const file = (req: RequestAsOwnerSees, over: { workflowId?: string; note?: string } = {}) =>
  fileGenerationDispute(
    { user: { id: USER }, workflowId: over.workflowId ?? WORKFLOW, note: over.note },
    { readRequest: async () => req, db }
  );
const rows = async () =>
  (
    await pg.query<{ workflowId: string; outputs: unknown; status: string }>(
      `SELECT "workflowId", outputs, status FROM "GenerationDispute"`
    )
  ).rows;

describe('filing a dispute', () => {
  it('records the disputable outputs only, as Pending', async () => {
    await file(request([out('a', 'siteRestricted'), out('b', 'tos'), out('c', null, 'pg')]));
    expect(await rows()).toEqual([
      {
        workflowId: WORKFLOW,
        outputs: [{ id: 'a', blockedReason: 'siteRestricted', nsfwLevel: 'x' }],
        status: 'Pending',
      },
    ]);
  });

  it('refuses a request with any child-safety block, even beside a disputable one', async () => {
    await expect(
      file(request([out('a', 'MatureContent'), out('b', 'Child Sexual - Realistic')]))
    ).rejects.toThrow(/cannot be disputed/);
    expect(await rows()).toEqual([]);
  });

  it("refuses a child-safety block the owner's view rewrote, by the orchestrator's own code", async () => {
    await expect(
      file(request([out('a', 'MatureContent')], undefined, ['ChildReference']))
    ).rejects.toThrow(/cannot be disputed/);
    expect(await rows()).toEqual([]);
  });

  it("records the orchestrator's id, not the caller's spelling of it", async () => {
    const spelled = WORKFLOW.toUpperCase();
    await fileGenerationDispute(
      { user: { id: USER }, workflowId: spelled },
      { readRequest: async () => request([out('a', 'MatureContent')]), db }
    );
    expect((await rows())[0].workflowId).toBe(WORKFLOW);
  });

  it('refuses a request with nothing disputable, and one outside the window', async () => {
    await expect(file(request([out('a', 'membershipRequired')]))).rejects.toThrow(
      /not about the rating/
    );
    await expect(file(request([out('a', 'nsfwCapped')], '2026-01-01T00:00:00Z'))).rejects.toThrow(
      /too old/
    );
    expect(await rows()).toEqual([]);
  });

  it('takes one dispute per request, ever', async () => {
    await file(request([out('a', 'MatureContent')]));
    await pg.query(`UPDATE "GenerationDispute" SET status = 'Upheld'`);
    await expect(file(request([out('a', 'MatureContent')]))).rejects.toThrow(
      /already been disputed/
    );
    expect(await rows()).toHaveLength(1);
  });

  it('keeps a note trimmed and cut to the column, and no note for whitespace', async () => {
    const note = async () =>
      (await pg.query<{ userNote: string | null }>(`SELECT "userNote" FROM "GenerationDispute"`))
        .rows[0].userNote;
    await file(request([out('a', 'MatureContent')]), {
      note: `  ${'a dig site, '.repeat(60)}  `,
    });
    expect(await note()).toBe('a dig site, '.repeat(60).slice(0, GENERATION_DISPUTE_NOTE_MAX));
    await pg.exec(`DELETE FROM "GenerationDispute"`);
    await file(request([out('a', 'MatureContent')]), { note: '   ' });
    expect(await note()).toBeNull();
  });

  it("refuses someone else's request without reading it", async () => {
    let read = false;
    await expect(
      fileGenerationDispute(
        { user: { id: USER }, workflowId: '990000999-20261215120000000-abcd' },
        { readRequest: async () => ((read = true), request([out('a', 'MatureContent')])), db }
      )
    ).rejects.toThrow(/No such request/);
    expect(read).toBe(false);
  });

  it('refuses a revoked user until the revocation lapses', async () => {
    const revoke = (until: string) =>
      pg.query(
        `UPDATE "User" SET meta = jsonb_build_object('generationDisputes', jsonb_build_object('revokedUntil', $1::text, 'revokedById', 1, 'revokedAt', now()::text)) WHERE id = $2`,
        [until, USER]
      );
    await revoke(new Date(Date.now() + 86_400_000).toISOString());
    await expect(file(request([out('a', 'MatureContent')]))).rejects.toThrow(/turned off/);
    expect(await getGenerationDisputeRevocation(USER, db)).not.toBeNull();
    await revoke(new Date(Date.now() - 1000).toISOString());
    await file(request([out('a', 'MatureContent')]));
    expect(await getGenerationDisputeRevocation(USER, db)).toBeNull();
  });
});

describe("what a dispute's owner is told", () => {
  it('shows a claimed overturn as pending, and a ruling with its reason and refund', async () => {
    await file(request([out('a', 'MatureContent')]));
    // A claimed overturn, and a released one: both carry a moderator's draft, which is never shown.
    for (const status of ['Resolving', 'Pending']) {
      await pg.query(
        `UPDATE "GenerationDispute" SET status = $1, "resolvedReason" = 'generation-misrated',
          "resolvedMessage" = 'draft to the user', refunded = '{"blue":300}', "refundNote" = 'draft'`,
        [status]
      );
      const [draft] = await getGenerationDisputeStates(
        { userId: USER, workflowIds: [WORKFLOW] },
        db
      );
      expect(draft).toMatchObject({
        status: 'Pending',
        reason: null,
        message: null,
        refunded: null,
        refundNote: null,
      });
    }
    await pg.query(`UPDATE "GenerationDispute" SET status = 'Overturned', refunded = '{"blue":300}',
      "resolvedMessage" = 'Rated PG-13 now.'`);
    const [state] = await getGenerationDisputeStates({ userId: USER, workflowIds: [WORKFLOW] }, db);
    expect(state).toMatchObject({
      status: 'Overturned',
      reason: 'Rated too high',
      message: 'Rated PG-13 now.',
      refunded: { blue: 300 },
      outputCount: 1,
    });
  });

  it("never reads another user's dispute, whatever ids are asked for", async () => {
    const other = '990000999-20261215120000000-abcd';
    await pg.query(
      `INSERT INTO "GenerationDispute" ("userId", "workflowId", outputs) VALUES (990000999, $1, '[]')`,
      [other]
    );
    expect(await getGenerationDisputeStates({ userId: USER, workflowIds: [other] }, db)).toEqual(
      []
    );
  });
});

describe("the orchestrator's own block codes", () => {
  it('are read from every kind of output a step holds, so none escapes the child-safety refusal', () => {
    expect(
      rawBlockedReasonsOf([
        { output: { images: [{ blockedReason: 'MatureContent' }, { blockedReason: null }] } },
        { output: { blobs: [{ blockedReason: 'canUpgrade' }] } },
        { output: { video: { blockedReason: 'Child Sexual - Realistic' } } },
        { output: { blob: { blockedReason: 'tos' }, seed: 7 } },
        { output: null },
        {},
      ])
    ).toEqual(['MatureContent', null, 'canUpgrade', 'Child Sexual - Realistic', 'tos']);
  });
});

describe('demand for the old review form', () => {
  const demand = (blockedReasons: string[], over: { userId?: number; createdAt?: string } = {}) =>
    blockedReviewDemand({
      userId: over.userId ?? USER,
      workflowId: WORKFLOW,
      createdAt: over.createdAt ?? new Date().toISOString(),
      blockedReasons,
    })?.outcome;

  it('says what a dispute of the request would have been, by the filing rules', () => {
    expect(demand(['siteRestricted', 'siteRestricted'])).toBe('disputable');
    expect(demand(['tos'])).toBe('nothingDisputable');
    expect(demand(['siteRestricted', 'Child Sexual - Realistic'])).toBe('childSafety');
    expect(demand(['siteRestricted'], { createdAt: '2020-01-01T00:00:00Z' })).toBe('windowClosed');
  });

  it("carries the fields the plan's Axiom query counts by", () => {
    expect(
      blockedReviewDemand({
        userId: USER,
        workflowId: WORKFLOW,
        createdAt: new Date(),
        blockedReasons: ['siteRestricted'],
      })
    ).toMatchObject({
      name: 'generation-dispute-demand',
      userId: USER,
      workflowId: WORKFLOW,
      outcome: 'disputable',
    });
  });

  it("logs nothing for someone else's request", () => {
    expect(demand(['siteRestricted'], { userId: USER + 1 })).toBeUndefined();
  });
});
