import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * An image in a model's description is tied to that model for rating and review, as a showcase
 * image is. Ids are invented.
 */

const { getAssociatedEntities } = await import('~/server/services/image-scan-pipeline');
const { getNsfwLevelRelatedEntities } = await import('~/server/services/nsfwLevels.service');

const IMAGE_ID = 40;
const MODEL_ID = 7;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(readFileSync('packages/civitai-db-schema/prisma/programmability/IIF.sql', 'utf8'));
  await db.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, poi boolean, minor boolean);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int);
    CREATE TABLE "ImageResourceNew" ("imageId" int, "modelVersionId" int);
    CREATE TABLE "Image" (id int PRIMARY KEY);
    CREATE TABLE "ImageConnection" ("imageId" int, "entityType" text, "entityId" int);
    CREATE TABLE "Bounty" (id int PRIMARY KEY, poi boolean);
    CREATE TABLE "BountyEntry" (id int PRIMARY KEY, "bountyId" int);
  `);
  // Called as a tagged template here.
  dbMock.dbWrite.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const sql = Prisma.sql(strings, ...values);
    return (await db.query(sql.text, sql.values)).rows;
  }) as never);
});
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`
    DELETE FROM "Model"; DELETE FROM "Image"; DELETE FROM "ImageConnection";
    INSERT INTO "Image" VALUES (${IMAGE_ID});
  `);
});

async function associatedFor(model: { poi: boolean; minor: boolean }, entityType: string) {
  await db.query(`INSERT INTO "Model" VALUES ($1, $2, $3)`, [MODEL_ID, model.poi, model.minor]);
  await db.query(`INSERT INTO "ImageConnection" VALUES ($1, $2, $3)`, [
    IMAGE_ID,
    entityType,
    MODEL_ID,
  ]);
  return getAssociatedEntities(IMAGE_ID);
}

describe('scan review for an image in a model description', () => {
  it.each(['Model', 'ModelSfw'])('takes poi from the model (%s)', async (entityType) => {
    const result = await associatedFor({ poi: true, minor: false }, entityType);
    expect(result.poi).toBe(true);
    expect(result.minor).toBe(false);
  });

  it.each(['Model', 'ModelSfw'])('takes minor from the model (%s)', async (entityType) => {
    const result = await associatedFor({ poi: false, minor: true }, entityType);
    expect(result.minor).toBe(true);
  });

  it('ignores a flagged model connected some other way', async () => {
    const result = await associatedFor({ poi: true, minor: true }, 'Article');
    expect(result.poi).toBeFalsy();
    expect(result.minor).toBeFalsy();
  });
});

describe('level propagation from a description image', () => {
  it.each(['Model', 'ModelSfw'])('reaches the model of a %s connection', async (entityType) => {
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue([
      { entityType, entityId: MODEL_ID },
    ] as never);
    const related = await getNsfwLevelRelatedEntities({ imageIds: [IMAGE_ID] });
    expect(related.modelIds).toEqual([MODEL_ID]);
  });
});
