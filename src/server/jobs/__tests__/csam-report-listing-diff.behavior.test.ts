import { PGlite } from '@electric-sql/pglite';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({
  db: null as unknown as PGlite,
  notifyModAlert: vi.fn<(title: string, description: string) => Promise<'delivered'>>(
    async () => 'delivered'
  ),
}));

dbMock.dbWrite.$queryRawUnsafe.mockImplementation(
  (async (sql: string) => (await holder.db.query(sql)).rows) as never
);

import { createJob } from '~/server/jobs/job';
import {
  checkCsamReportListingDiffHeartbeat,
  csamReportListingDiffJob,
  runCsamReportListingDiff,
} from '~/server/jobs/csam-report-listing-diff';
import { pendingDeletes } from '~/server/jobs/pending-deletes';
import {
  appealDecisionRecordsJob,
  appealTrainingCopyJob,
} from '~/server/jobs/appeal-decision-records';
import { buildPersonalDataExportsJob } from '~/server/jobs/build-personal-data-exports';
import { csamBlocklistSelfHeal } from '~/server/jobs/csam-blocklist-self-heal';
import { removeOldDrafts } from '~/server/jobs/remove-old-drafts';

/**
 * The CsamReport listing table's watchers on the main app: the 10-minute diff, its heartbeat, and the job runner's
 * refusal to run a job that reads listings while the table is out of step. Run against the real migration in PGlite;
 * "out of step" is made the way production would get there, a sync trigger disabled while a report is filed.
 */

const LISTED_IMAGE = '90417'; // must never appear in an alert or a refusal
// Report ids start here, so the out-of-step report is 990070002: in the server log, never in the moderator channel.
const FIRST_REPORT = 990070001;
const OUT_OF_STEP_REPORT = String(FIRST_REPORT + 1);

beforeAll(async () => {
  holder.db = await PGlite.create();
  await holder.db.exec(`
    CREATE TABLE "CsamReport" ("id" serial PRIMARY KEY, "images" jsonb NOT NULL DEFAULT '[]');
  `);
  await applyCsamReportListing((sql) => holder.db.exec(sql));
});
afterAll(() => holder.db.close());

beforeEach(async () => {
  holder.notifyModAlert.mockClear();
  await holder.db.exec(`
    ALTER TABLE "CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_sync_listed_images";
    TRUNCATE "CsamReport" CASCADE;
    ALTER SEQUENCE "CsamReport_id_seq" RESTART WITH ${FIRST_REPORT};
  `);
});

async function fileReport(...ids: string[]) {
  await holder.db.query(`INSERT INTO "CsamReport" ("images") VALUES ($1)`, [
    JSON.stringify(ids.map((id) => ({ id }))),
  ]);
}

/** Report 2 lists an image the table never received. */
async function outOfStep() {
  await fileReport('5');
  await holder.db.exec(`ALTER TABLE "CsamReport" DISABLE TRIGGER "CsamReport_sync_listed_images";`);
  await fileReport(LISTED_IMAGE);
}

describe('the listing diff', () => {
  it('records a heartbeat and alerts nobody while the table is in step', async () => {
    await fileReport('5', LISTED_IMAGE);
    expect(await runCsamReportListingDiff({ notify: holder.notifyModAlert })).toEqual({
      inStep: true,
    });
    expect(holder.notifyModAlert).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.keyValue.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: 'csam-report-listing-diff' } })
    );
  });

  it('alerts the moderator channel with counts only, and logs the report id, when a report was filed past a disabled trigger', async () => {
    await outOfStep();
    dbMock.dbWrite.keyValue.upsert.mockClear();
    loggingMock.logToAxiom.mockClear();
    const run = new Date('2026-12-06T01:20:00.000Z');
    expect(
      await runCsamReportListingDiff({ now: run, notify: holder.notifyModAlert })
    ).toMatchObject({ inStep: false });
    const [title, description] = holder.notifyModAlert.mock.calls[0];
    expect(title).toContain('out of step');
    expect(description).toContain(
      'triggers absent or not ENABLE ALWAYS: CsamReport_sync_listed_images'
    );
    expect(description).toContain('1 report(s) with listings missing');
    expect(description).toContain(`run ${run.toISOString()}`);
    // No report or image id: apart from the run's time, no number longer than a count.
    expect(`${title} ${description}`.replace(run.toISOString(), '')).not.toMatch(/\d{2,}/);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'csam-report-listing-diff',
        message: expect.stringContaining(`reports with listings missing: ${OUT_OF_STEP_REPORT}`),
      })
    );
    expect(JSON.stringify(loggingMock.logToAxiom.mock.calls)).not.toContain(LISTED_IMAGE);
    expect(dbMock.dbWrite.keyValue.upsert).not.toHaveBeenCalled();
  });

  it('alerts when the check itself cannot run', async () => {
    dbMock.dbWrite.$queryRawUnsafe.mockRejectedValueOnce(
      new Error('relation "CsamReportListedImage" does not exist')
    );
    expect(await runCsamReportListingDiff({ notify: holder.notifyModAlert })).toMatchObject({
      inStep: false,
    });
    expect(holder.notifyModAlert.mock.calls[0][1]).toContain('the CsamReport listing check failed');
  });
});

describe('the diff heartbeat', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const lastInStep = (minutesAgo: number) =>
    dbMock.dbWrite.keyValue.findUnique.mockResolvedValueOnce({
      value: now.getTime() - minutesAgo * 60_000,
    } as never);

  it('stays quiet while the diff finished in step within 30 minutes', async () => {
    lastInStep(25);
    expect(
      await checkCsamReportListingDiffHeartbeat({ now, notify: holder.notifyModAlert })
    ).toEqual({ fresh: true });
    expect(holder.notifyModAlert).not.toHaveBeenCalled();
  });

  it('alerts once the diff has not finished in step for over 30 minutes', async () => {
    lastInStep(35);
    expect(
      await checkCsamReportListingDiffHeartbeat({ now, notify: holder.notifyModAlert })
    ).toMatchObject({ fresh: false });
    expect(holder.notifyModAlert.mock.calls[0][0]).toContain('stalled');
  });
});

describe('the job runner', () => {
  const work = vi.fn(async () => ({ done: true }));
  beforeEach(() => work.mockClear());

  it('refuses a job that reads listings while the table is out of step, without running it', async () => {
    await outOfStep();
    const job = createJob('listing-reader', '0 * * * *', work, { readsCsamReportListings: true });
    const error = await job.run({}).result.then(
      () => null,
      (e: Error) => e
    );
    expect(error?.message).toMatch(/^listing-reader refused: CsamReportListedImage out of step/);
    expect(error?.message).not.toContain(LISTED_IMAGE);
    expect(work).not.toHaveBeenCalled();
  });

  it('runs a job that reads listings once the table is in step', async () => {
    await fileReport('5', LISTED_IMAGE);
    const job = createJob('listing-reader', '0 * * * *', work, { readsCsamReportListings: true });
    await expect(job.run({}).result).resolves.toEqual({ done: true });
  });

  it('runs the registered diff job to its report, not with the job context as its clock', async () => {
    await outOfStep();
    await expect(csamReportListingDiffJob.run({}).result).resolves.toMatchObject({
      inStep: false,
    });
  });

  it.each([
    pendingDeletes,
    removeOldDrafts,
    appealDecisionRecordsJob,
    appealTrainingCopyJob,
    csamBlocklistSelfHeal,
    buildPersonalDataExportsJob,
  ])('refuses $name while the table is out of step', async (job) => {
    await outOfStep();
    const error = await job.run({}).result.then(
      () => null,
      (e: Error) => e
    );
    expect(error?.message).toMatch(
      new RegExp(`^${job.name} refused: CsamReportListedImage out of step`)
    );
  });

  it('runs every other job whatever the table says', async () => {
    await outOfStep();
    const job = createJob('not-a-listing-reader', '0 * * * *', work);
    await expect(job.run({}).result).resolves.toEqual({ done: true });
  });
});
