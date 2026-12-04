import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { getEcosystemStats } from '~/server/services/ecosystem-seo-stats';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Model" (id int PRIMARY KEY, type text NOT NULL, status text NOT NULL, nsfw boolean NOT NULL);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, "baseModel" text NOT NULL);
    CREATE TABLE "ModelMetric" ("modelId" int PRIMARY KEY, "generationCount" int NOT NULL);
    CREATE TABLE "ModelVersionMetric" ("modelVersionId" int PRIMARY KEY, "generationCount" int NOT NULL);
    CREATE TABLE "ImageResourceNew" ("imageId" int NOT NULL, "modelVersionId" int NOT NULL);

    INSERT INTO "Model" VALUES
      (1, 'Checkpoint', 'Published', false), -- the ecosystem's official checkpoint
      (2, 'LORA', 'Published', false),       -- an old SDXL LoRA that later added one Krea 2 version
      (3, 'Checkpoint', 'Published', true),  -- an NSFW-flagged Krea 2 merge
      (4, 'Checkpoint', 'Draft', false),     -- unpublished
      (5, 'Checkpoint', 'Published', false); -- a hosted engine (no generation metric accrues)
    INSERT INTO "ModelVersion" VALUES
      (11, 1, 'Krea 2'),
      (21, 2, 'SDXL 1.0'),
      (22, 2, 'Krea 2'),
      (31, 3, 'Krea 2 Turbo'),
      (41, 4, 'Krea 2'),
      (51, 5, 'Kling');
    INSERT INTO "ModelMetric" VALUES (1, 1000), (2, 50300), (3, 200), (4, 999), (5, 0);
    -- Version 22's 300 generations all ran on a Krea 2 checkpoint, so they are inside 11's and 31's counts.
    INSERT INTO "ModelVersionMetric" VALUES (11, 1000), (21, 50000), (22, 300), (31, 200), (41, 999), (51, 0);
    -- Image 900 used the engine twice over (two resource links): one generation.
    INSERT INTO "ImageResourceNew" VALUES (900, 51), (900, 51), (901, 51), (902, 51);
  `);
});

afterAll(async () => {
  await h?.stop();
});

describe('getEcosystemStats', () => {
  it('counts each generation once, on the ecosystem checkpoint that ran it', async () => {
    const stats = await getEcosystemStats(h.prisma, ['Krea 2', 'Krea 2 Turbo']);
    // Whole-model metrics would pull in the LoRA's SDXL lifetime; summing every version would
    // count the LoRA's generations again on top of the checkpoint's.
    expect(stats.generationCount).toBe(1200);
  });

  it('keeps model and LoRA counts to published SFW models', async () => {
    const stats = await getEcosystemStats(h.prisma, ['Krea 2', 'Krea 2 Turbo']);
    expect(stats.modelCount).toBe(2);
    expect(stats.loraCount).toBe(1);
  });

  it('falls back to distinct media for an engine ecosystem with no generation metric', async () => {
    const stats = await getEcosystemStats(h.prisma, ['Kling']);
    expect(stats.generationCount).toBe(3);
  });
});
