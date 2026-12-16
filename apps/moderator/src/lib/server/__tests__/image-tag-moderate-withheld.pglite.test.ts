import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * The tag review's `moderate` and `bulkModerate` refuse an image withheld from the moderator, then
 * write its tags in another statement. Here the image is clean at that check and withheld just
 * before the tag write runs, so only the write's own re-check can leave the tag as it was.
 * civitai/civitai#11326.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle, race } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  race: { armed: false },
}));

vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
// Process boundaries: Redis (tag rules cache), Meilisearch, the CDN and the reindex queue.
vi.mock('../redis', () => ({ getRedis: () => ({ get: async () => '[]' }) }));
vi.mock('../search-index', () => ({ syncSearchIndexBulk: vi.fn() }));
vi.mock('../cache', () => ({ bustImageTagCaches: vi.fn(async () => undefined) }));
vi.mock('../thumbnail-cache', () => ({ invalidateThumbnails: vi.fn(async () => undefined) }));
vi.mock('../profile-picture-cache', () => ({ bustProfilePictures: vi.fn(async () => undefined) }));
vi.mock('../image-models-reindex', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
}));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: vi.fn() }));

const page = await import('../../../routes/images/tags/+page.server');
const { moderateImageTags } = await import('../image-tags.service');

const migration = (name: string) =>
  readFileSync(
    fileURLToPath(
      new URL(
        `../../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`,
        import.meta.url
      )
    ),
    'utf8'
  );

const IMAGE = 100;
const TAG = 10;
const WITHOUT_GRANT = { id: 2, roles: [] };
const WITH_GRANT = { id: 3, roles: ['moderator:admin'] };

let pg: PGlite;

beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(CSAM_LINK_TABLES_SQL);
  await pg.exec(WITHHELD_TABLES_SQL.replace(/CREATE TABLE "TagsOnImageDetails"[^;]*;/, ''));
  await pg.exec(`
    CREATE TYPE "TagSource" AS ENUM ('User', 'Rekognition', 'WD14', 'Computed', 'ImageHash', 'MinorDetection');
    ALTER TABLE "User" ADD "deletedAt" TIMESTAMP, ADD "bannedAt" TIMESTAMP;
    CREATE TABLE "Image" (
      id INTEGER PRIMARY KEY, url TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'image',
      "nsfwLevel" INTEGER NOT NULL DEFAULT 16, "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false,
      ingestion TEXT NOT NULL DEFAULT 'Scanned', "blockedFor" TEXT, "needsReview" TEXT,
      "userId" INTEGER NOT NULL DEFAULT 5, "postId" INTEGER, "pHash" BIGINT, minor BOOLEAN NOT NULL DEFAULT false,
      metadata JSONB NOT NULL DEFAULT '{}', "acceptableMinor" BOOLEAN NOT NULL DEFAULT false, poi BOOLEAN NOT NULL DEFAULT false,
      "scanJobs" JSONB, "tosViolation" BOOLEAN NOT NULL DEFAULT false
    );
    CREATE TABLE "Tag" (id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'Moderation', "nsfwLevel" INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE "ImageTagForReview" ("imageId" INTEGER NOT NULL, "tagId" INTEGER NOT NULL, PRIMARY KEY ("imageId", "tagId"));
    CREATE TABLE "ModActivity" (
      id SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER, activity TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
    );
  `);
  await pg.exec(migration('20250303170613_tags_on_image_new'));
  await pg.exec(migration('20270105120000_update_nsfw_levels_new_judge_rating_floor'));
  // Withholds the image (a CSAM block on its url) just before the tag write runs, once.
  const racing = new Proxy(pg, {
    get(target, key, receiver) {
      if (key !== 'query') return Reflect.get(target, key, receiver);
      return async (text: string, params?: unknown[]) => {
        if (race.armed && /upsert_tag_on_image/.test(text)) {
          race.armed = false;
          await target.exec(
            `INSERT INTO "Image" (id, url, ingestion, "blockedFor", "nsfwLevel") VALUES (999, 'key-100', 'Blocked', 'CSAM', 32)`
          );
        }
        return target.query(text, params);
      };
    },
  });
  dbHandle.current = new Kysely<DB>({ dialect: pgliteDialect(racing) });
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  race.armed = false;
  await pg.exec(`
    TRUNCATE "TagsOnImageNew", "Image", "Tag", "ModActivity", "ImageTagForReview";
    INSERT INTO "Tag" VALUES (${TAG}, 'flagged', 'Moderation', 16);
    INSERT INTO "Image" (id, url) VALUES (${IMAGE}, 'key-100');
    SELECT upsert_tag_on_image(${IMAGE}, ${TAG}, NULL, NULL, NULL, NULL, true);
  `);
});

const tagRow = async () =>
  (
    await pg.query<{ disabled: boolean; needsReview: boolean }>(
      `SELECT disabled, "needsReview" FROM "TagsOnImageDetails" WHERE "imageId" = ${IMAGE} AND "tagId" = ${TAG}`
    )
  ).rows[0];

const act = (action: 'moderate' | 'bulkModerate', user: typeof WITH_GRANT) => {
  const form = new FormData();
  form.set('disable', 'true');
  if (action === 'moderate') form.set('imageId', String(IMAGE));
  else form.set('imageIds', String(IMAGE));
  return page.actions[action]({
    request: new Request('https://mod.example/images/tags', { method: 'POST', body: form }),
    locals: { user, grants: { 'image.moderate': true } },
  } as never);
};

describe.each(['moderate', 'bulkModerate'] as const)('images/tags %s', (action) => {
  it('leaves the tag flagged when the image is withheld before the tag write', async () => {
    race.armed = true;
    await act(action, WITHOUT_GRANT);
    expect(race.armed).toBe(false);
    expect(await tagRow()).toEqual({ disabled: false, needsReview: true });
  });

  it('disables it for a moderator with the grant, under the same race', async () => {
    race.armed = true;
    await act(action, WITH_GRANT);
    expect(race.armed).toBe(false);
    expect(await tagRow()).toEqual({ disabled: true, needsReview: false });
  });

  it('disables it on an image that stays clean', async () => {
    await act(action, WITHOUT_GRANT);
    expect(await tagRow()).toEqual({ disabled: true, needsReview: false });
  });
});

it('refuses withheldFor on a guarded write, which does not take it', async () => {
  await expect(
    moderateImageTags({
      imageId: IMAGE,
      tagIds: [TAG],
      disable: true,
      userId: WITHOUT_GRANT.id,
      onlyIfFlagged: true,
      withheldFor: { csamReview: false },
    })
  ).rejects.toThrow('does not take withheldFor');
  expect(await tagRow()).toEqual({ disabled: false, needsReview: true });
});
