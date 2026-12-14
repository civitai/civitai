import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelVersionFlag } from '@civitai/shared';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

/**
 * The training-data audit page sends a version's training results to the browser. A weights-locked
 * version's epoch urls reach no one, moderators included.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
// Imports SvelteKit's server runtime, which a unit test has none of.
vi.mock('../user-actions.service', () => ({ callModEndpoint: vi.fn() }));

const { getTrainingVersionDetail } = await import('../training-moderation.service');

const EPOCH_URL = 'https://orchestration.example.invalid/blobs/epoch-3.safetensors';
const LEGACY_EPOCH_URL = 'https://orchestration.example.invalid/blobs/epoch-4.safetensors';
let db: PGlite;

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "username" TEXT);
    CREATE TABLE "Model" ("id" INTEGER PRIMARY KEY, "name" TEXT, "userId" INTEGER, "meta" JSONB);
    CREATE TABLE "ModelVersion" (
      "id" INTEGER PRIMARY KEY, "modelId" INTEGER, "name" TEXT, "flags" INTEGER NOT NULL DEFAULT 0,
      "meta" JSONB
    );
    CREATE TABLE "ModelFile" (
      "id" INTEGER PRIMARY KEY, "modelVersionId" INTEGER, "type" TEXT, "metadata" JSONB,
      "deletedAt" TIMESTAMP
    );
    INSERT INTO "User" VALUES (1, 'u');
    INSERT INTO "Model" VALUES (1, 'm', 1, NULL);
    INSERT INTO "ModelVersion" VALUES (10, 1, 'v', 0, NULL);
    INSERT INTO "ModelFile" VALUES (100, 10, 'Training Data', '${JSON.stringify({
      trainingResults: {
        workflowId: 'wf-1',
        // A v1 run's epochs carry `model_url`.
        epochs: [
          { epochNumber: 3, modelUrl: EPOCH_URL },
          { epochNumber: 4, model_url: LEGACY_EPOCH_URL },
        ],
      },
    })}');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterEach(async () => {
  await db.close();
  dbHandle.current = null;
});

describe('the training-data audit detail on a weights-locked version', () => {
  it('withholds the epoch urls and keeps the rest of the run', async () => {
    const unlocked = JSON.stringify(await getTrainingVersionDetail(10));
    expect(unlocked).toContain(EPOCH_URL);
    expect(unlocked).toContain(LEGACY_EPOCH_URL);

    await db.exec(
      `UPDATE "ModelVersion" SET flags = ${ModelVersionFlag.WeightsLocked} WHERE id = 10`
    );
    const detail = await getTrainingVersionDetail(10);

    expect(JSON.stringify(detail)).not.toContain(EPOCH_URL);
    expect(JSON.stringify(detail)).not.toContain(LEGACY_EPOCH_URL);
    expect(detail?.workflowId).toBe('wf-1');
    expect(detail?.trainingResults.epochs).toEqual([{ epochNumber: 3 }, { epochNumber: 4 }]);
  });
});
