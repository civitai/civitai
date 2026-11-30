import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setLinkedComponents } from '~/server/services/model-version.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const MINE = 10;
const THEIRS = 20;
const MY_ROW = 1;
const THEIR_ROW = 2;

const settings = (fileName: string) => ({
  isLinkedComponent: true as const,
  componentType: 'VAE' as const,
  fileId: 1,
  modelId: 1,
  modelName: 'model',
  versionName: 'version',
  fileName,
});

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "RecommendedResource" (
      id serial PRIMARY KEY, "resourceId" int NOT NULL, "sourceId" int, settings jsonb
    );
  `);
  // The service writes through dbWrite; here those calls run on PGlite.
  const rr = dbMock.dbWrite.recommendedResource;
  rr.findMany.mockImplementation(((args: never) =>
    h.prisma.recommendedResource.findMany(args)) as never);
  rr.deleteMany.mockImplementation(((args: never) =>
    h.prisma.recommendedResource.deleteMany(args)) as never);
  rr.upsert.mockImplementation(((args: never) =>
    h.prisma.recommendedResource.upsert(args)) as never);
  dbMock.dbWrite.$transaction.mockImplementation(((ops: never) =>
    h.prisma.$transaction(ops)) as never);
});

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.prisma.$executeRawUnsafe(`TRUNCATE "RecommendedResource"`);
  await h.prisma.$executeRawUnsafe(`ALTER SEQUENCE "RecommendedResource_id_seq" RESTART WITH 100`);
  await h.prisma.recommendedResource.createMany({
    data: [
      { id: MY_ROW, resourceId: 5, sourceId: MINE, settings: settings('mine.safetensors') },
      { id: THEIR_ROW, resourceId: 6, sourceId: THEIRS, settings: settings('theirs.safetensors') },
    ],
  });
});

const rowsOf = (sourceId: number) =>
  h.prisma.recommendedResource.findMany({ where: { sourceId }, orderBy: { id: 'asc' } });

describe("saving a version's linked components", () => {
  it("leaves another version's linked component as it was when its id is sent", async () => {
    await setLinkedComponents({
      id: MINE,
      components: [
        { id: MY_ROW, resourceId: 5, settings: settings('mine.safetensors') },
        { id: THEIR_ROW, resourceId: 6, settings: settings('changed.safetensors') },
      ],
    });

    expect(await rowsOf(THEIRS)).toEqual([
      expect.objectContaining({ id: THEIR_ROW, settings: settings('theirs.safetensors') }),
    ]);
  });

  it('does not link a version it has not linked before', async () => {
    await setLinkedComponents({
      id: MINE,
      components: [
        { id: MY_ROW, resourceId: 5, settings: settings('mine.safetensors') },
        { resourceId: 7, settings: settings('new.safetensors') },
        { id: THEIR_ROW, resourceId: 8, settings: settings('also-new.safetensors') },
      ],
    });

    expect((await rowsOf(MINE)).map((r) => r.resourceId)).toEqual([5]);
  });

  it("still updates the version's own linked component in place", async () => {
    await setLinkedComponents({
      id: MINE,
      components: [{ id: MY_ROW, resourceId: 5, settings: settings('renamed.safetensors') }],
    });

    expect(await rowsOf(MINE)).toEqual([
      expect.objectContaining({ id: MY_ROW, settings: settings('renamed.safetensors') }),
    ]);
  });

  it('keeps a link it already has when it is sent without its id, and drops an omitted one', async () => {
    await setLinkedComponents({
      id: MINE,
      components: [{ resourceId: 5, settings: settings('resent.safetensors') }],
    });

    expect(await rowsOf(MINE)).toEqual([
      expect.objectContaining({ resourceId: 5, settings: settings('resent.safetensors') }),
    ]);

    await setLinkedComponents({ id: MINE, components: [] });
    expect(await rowsOf(MINE)).toEqual([]);
  });
});
