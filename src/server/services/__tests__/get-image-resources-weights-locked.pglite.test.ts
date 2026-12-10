import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// Runs the real get_image_resources() from programmability/, not a stand-in.
const programmability = join(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/programmability'
);
const LOCKED = ModelVersionFlag.WeightsLocked;

let db: PGlite;

beforeAll(async () => {
  db = new PGlite({ extensions: { citext } });
  await db.exec(`
    CREATE EXTENSION citext;
    CREATE TABLE "Model"(id int PRIMARY KEY, name text, status text, "isOfficial" bool);
    CREATE TABLE "ModelVersion"(
      id int PRIMARY KEY, "modelId" int, name text, status text, flags int NOT NULL DEFAULT 0,
      meta jsonb, "publishedAt" timestamp, "createdAt" timestamp DEFAULT now()
    );
    CREATE TABLE "ModelFile"(id int PRIMARY KEY, "modelVersionId" int, type text);
    CREATE TABLE "ModelFileHash"("fileId" int, type text, hash citext);
    CREATE TABLE "Post"(id int PRIMARY KEY, "modelVersionId" int);
    CREATE TABLE "Image"(id int PRIMARY KEY, "postId" int, meta jsonb);

    INSERT INTO "Model" VALUES (1, 'Locked', 'Published', true), (2, 'Reupload', 'Published', false),
      (3, 'Plain', 'Published', false), (4, 'Posted to', 'Published', false);
    -- The locked version is official and the oldest, so it would win every tie-break.
    INSERT INTO "ModelVersion"(id, "modelId", name, status, flags, "publishedAt") VALUES
      (10, 1, 'v1', 'Published', ${LOCKED}, '2026-01-01'),
      (20, 2, 'v1', 'Published', 0, '2026-02-01'),
      (30, 3, 'v1', 'Published', 0, '2026-01-01'),
      (40, 4, 'v1', 'Published', ${LOCKED}, '2026-01-01');
    INSERT INTO "ModelFile" VALUES (100, 10, 'Model'), (101, 10, 'Model'), (200, 20, 'Model'),
      (300, 30, 'Model'), (400, 40, 'Model');
    INSERT INTO "ModelFileHash" VALUES (101, 'AutoV2', 'AAAAAAAAAA'), (100, 'AutoV2', 'BBBBBBBBBB'),
      (200, 'AutoV2', 'BBBBBBBBBB'), (300, 'AutoV2', 'CCCCCCCCCC'), (400, 'AutoV2', 'DDDDDDDDDD');
    INSERT INTO "Post" VALUES (1, 40), (2, 30);
    INSERT INTO "Image" VALUES
      (1, null, '{"resources":[{"type":"lora","name":"only locked","hash":"aaaaaaaaaa"}]}'),
      (2, null, '{"resources":[{"type":"lora","name":"locked and re-upload","hash":"bbbbbbbbbb"}]}'),
      (3, null, '{"resources":[{"type":"lora","name":"plain","hash":"cccccccccc"}]}'),
      (4, 1, '{"resources":[{"type":"lora","name":"own hash","hash":"dddddddddd"}]}'),
      (5, null, '{"civitaiResources":[{"modelVersionId":40,"type":"lora"}],"hashes":{"lora:own hash":"dddddddddd"}}'),
      (6, 2, '{"resources":[{"type":"lora","name":"only locked","hash":"aaaaaaaaaa"}]}');
  `);
  await db.exec(readFileSync(join(programmability, 'IIF.sql'), 'utf-8'));
  await db.exec(readFileSync(join(programmability, 'get_image_resources.sql'), 'utf-8'));
});

afterAll(() => db.close());

const resources = async (imageId: number) =>
  (
    await db.query<{ modelversionid: number | null; name: string; hash: string }>(
      'SELECT modelversionid, name, hash FROM get_image_resources($1)',
      [imageId]
    )
  ).rows;

describe("get_image_resources: a weights-locked version's hash", () => {
  it('leaves the resource unmatched, under its own name, when only a locked version has it', async () => {
    expect(await resources(1)).toEqual([
      { modelversionid: null, name: 'only locked', hash: 'aaaaaaaaaa' },
    ]);
  });

  it('credits an unlocked file with the same bytes instead', async () => {
    expect(await resources(2)).toEqual([
      { modelversionid: 20, name: 'locked and re-upload', hash: 'bbbbbbbbbb' },
    ]);
  });

  it('still credits an unlocked version', async () => {
    expect(await resources(3)).toEqual([{ modelversionid: 30, name: 'plain', hash: 'cccccccccc' }]);
  });

  it('keeps crediting a locked version the image is posted to, once, when its meta carries that hash', async () => {
    expect(await resources(4)).toEqual([
      { modelversionid: 40, name: 'own hash', hash: 'dddddddddd' },
    ]);
  });

  it('collapses a civitaiResources id and the same version hash into one credit', async () => {
    expect(await resources(5)).toEqual([{ modelversionid: 40, name: 'lora', hash: null }]);
  });

  it('does not open a locked hash because the image is posted to some other version', async () => {
    expect(await resources(6)).toEqual(
      expect.arrayContaining([{ modelversionid: null, name: 'only locked', hash: 'aaaaaaaaaa' }])
    );
    expect((await resources(6)).map((r) => r.modelversionid)).not.toContain(10);
  });
});
