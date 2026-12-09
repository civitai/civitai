import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { getCustomModelVersion } from '~/server/services/orchestrator/training/training.orch';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Model" (id int PRIMARY KEY, type text NOT NULL);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, "modelVersionId" int NOT NULL, type text NOT NULL, metadata jsonb
    );
    INSERT INTO "Model" VALUES (1, 'Checkpoint'), (2, 'LORA');
    INSERT INTO "ModelVersion" VALUES (10, 1), (20, 2);
    INSERT INTO "ModelFile" VALUES
      (100, 10, 'Model', '{"format":"SafeTensor"}'),
      (200, 20, 'Model', '{"format":"SafeTensor"}');
  `);
});
afterAll(() => h?.stop());

// The custom-base gate (PR #11873) refuses by the model the version belongs to and its type.
describe('getCustomModelVersion reads the columns the custom-base gate decides on', () => {
  it.each([
    { versionId: 10, expected: { fmt: 'SafeTensor', modelId: 1, modelType: 'Checkpoint' } },
    { versionId: 20, expected: { fmt: 'SafeTensor', modelId: 2, modelType: 'LORA' } },
  ])('version $versionId', async ({ versionId, expected }) => {
    expect(await getCustomModelVersion(versionId, h.prisma)).toEqual(expected);
  });

  it('answers nothing for a version that does not exist', async () => {
    expect(await getCustomModelVersion(999, h.prisma)).toBeUndefined();
  });
});
