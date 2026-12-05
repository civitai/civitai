import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { studioWithheldWorkflowIds } from '~/server/services/orchestrator/training/studio-withheld';
import { bustWeightsLockedStorageKeys } from '~/server/services/weights-lock.service';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

/**
 * docs/features/weights-lock.md: a locked version's epochs reach no one. The lock is found by the
 * run, whoever owns its model now, so a transferred model's run stays withheld from a moderator and
 * from the user who trained it. The real queries run on PGlite.
 */

const TRAINER = 1;
const NEW_OWNER = 2;
const MOD = 99;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "userId" int NOT NULL, status text NOT NULL DEFAULT 'Published', mode text,
      "deletedBy" int, meta jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int NOT NULL, meta jsonb NOT NULL DEFAULT '{}',
      flags int NOT NULL DEFAULT 0
    );
    CREATE TABLE "ModelFile" (
      id serial PRIMARY KEY, "modelVersionId" int NOT NULL, type text NOT NULL, metadata jsonb
    );
  `);
});
afterAll(() => db.close());

const run = async (sql: { text: string; values: unknown[] }) =>
  (await db.query(sql.text, sql.values)).rows;

beforeEach(async () => {
  await db.exec(`TRUNCATE "Model", "ModelVersion", "ModelFile"`);
  installFakeCacheRedis();
  dbMock.dbRead.$queryRaw.mockImplementation(run as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(run as never);
  // wf-1 trained version 10, whose model has since moved to another user.
  await db.query(`INSERT INTO "Model" (id, "userId") VALUES (1, $1)`, [NEW_OWNER]);
  await db.query(
    `INSERT INTO "ModelVersion" (id, "modelId", meta) VALUES (10, 1, '{"trainingWorkflowId":"wf-1"}')`
  );
});

const lockVersion = () =>
  db.query(`UPDATE "ModelVersion" SET flags = flags | $1 WHERE id = 10`, [
    ModelVersionFlag.WeightsLocked,
  ]);

describe('studioWithheldWorkflowIds — a transferred model', () => {
  it('withholds the locked run from a moderator', async () => {
    await lockVersion();
    expect(await studioWithheldWorkflowIds(MOD, ['wf-1'], { lockedOnly: true })).toEqual(['wf-1']);
  });

  it('withholds the locked run from the user who trained it', async () => {
    await lockVersion();
    expect(await studioWithheldWorkflowIds(TRAINER, ['wf-1'])).toEqual(['wf-1']);
  });

  it("answers only the lock for a moderator: a taken-down model's run reaches them", async () => {
    await db.query(`UPDATE "Model" SET mode = 'TakenDown' WHERE id = 1`);
    expect(await studioWithheldWorkflowIds(MOD, ['wf-1'], { lockedOnly: true })).toEqual([]);
    expect(await studioWithheldWorkflowIds(NEW_OWNER, ['wf-1'])).toEqual(['wf-1']);
  });

  it('control: withholds nothing while the version is unlocked', async () => {
    expect(await studioWithheldWorkflowIds(MOD, ['wf-1'], { lockedOnly: true })).toEqual([]);
    expect(await studioWithheldWorkflowIds(TRAINER, ['wf-1'])).toEqual([]);
  });

  it("withholds every run asked about when the locked set can't be read", async () => {
    dbMock.dbRead.$queryRaw.mockRejectedValue(new Error('db down'));
    expect(await studioWithheldWorkflowIds(MOD, ['wf-1', 'wf-2'], { lockedOnly: true })).toEqual([
      'wf-1',
      'wf-2',
    ]);
  });

  it('sees a new lock on the next read after the bust, not after the cache window', async () => {
    expect(await studioWithheldWorkflowIds(MOD, ['wf-1'], { lockedOnly: true })).toEqual([]);
    await lockVersion();
    // Control: the set is cached, so without the bust the lock is not seen yet.
    expect(await studioWithheldWorkflowIds(MOD, ['wf-1'], { lockedOnly: true })).toEqual([]);
    await bustWeightsLockedStorageKeys();
    expect(await studioWithheldWorkflowIds(MOD, ['wf-1'], { lockedOnly: true })).toEqual(['wf-1']);
  });
});
