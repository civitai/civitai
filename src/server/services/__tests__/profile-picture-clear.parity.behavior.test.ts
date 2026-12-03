import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  blockMarkerText,
  NSFW_BROWSING_LEVELS_FLAG,
  PERMANENT_SCAN_FAILURE,
  servablePictureParameters,
  servablePictureText,
  servablePictureTextFor,
  type PictureViewer,
} from '@civitai/db-queries/profile-picture-clear';
import { hasBlockMarkerSql } from '~/server/common/image-visibility';
import { REDIS_KEYS } from '~/server/redis/client';
import { ImageScanFailureClass } from '~/server/services/image-scan-failure';
import {
  servableProfilePictureSql,
  servableProfilePictureSqlFor,
} from '~/server/services/profile-picture.sql';
import { nsfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

// The other apps run the shared text, so each viewer kind has to match the main app's predicates on
// every combination of the columns they read.
let pg: PGlite;

const ids = async (sql: Prisma.Sql) =>
  (await pg.query<{ id: number }>(sql.text, sql.values as unknown[])).rows.map((row) => row.id);
const idsText = async (where: string, parameters: unknown[]) =>
  (
    await pg.query<{ id: number }>(
      // $2 is read here too: the `other` form does not use it, and an unread parameter fails to bind.
      `SELECT i.id FROM "Image" i WHERE cardinality($1::int[]) >= 0 AND cardinality($2::text[]) >= 0
        AND ${where} ORDER BY i.id`,
      [[], ...parameters]
    )
  ).rows.map((row) => row.id);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id serial PRIMARY KEY, ingestion "ImageIngestionStatus" NOT NULL, "nsfwLevel" int NOT NULL,
      "needsReview" text, "nsfwLevelLocked" boolean NOT NULL, metadata jsonb, "scanJobs" jsonb,
      "modelRestricted" boolean NOT NULL, "blockedFor" text, "userId" int NOT NULL DEFAULT 1
    );
    INSERT INTO "Image" (ingestion, "nsfwLevel", "needsReview", "nsfwLevelLocked", metadata, "scanJobs", "modelRestricted", "blockedFor")
    SELECT ingestion, level, review, locked, metadata, scan, restricted, blocked
    FROM unnest(enum_range(NULL::"ImageIngestionStatus")) ingestion
    CROSS JOIN (VALUES (0), (1), (2), (4), (8), (16), (32)) levels(level)
    CROSS JOIN (VALUES (NULL), ('csam'), ('minor'), ('poi')) reviews(review)
    CROSS JOIN (VALUES (TRUE), (FALSE)) locks(locked)
    CROSS JOIN (VALUES (NULL::jsonb), ('{"nsfwLevelReason": "Knights Vote"}'::jsonb)) metas(metadata)
    CROSS JOIN (VALUES (NULL::jsonb), ('{"error": {"failureClass": "permanent"}}'::jsonb),
      ('{"lastFailure": {"failureClass": "permanent"}}'::jsonb), ('{"permanentFailure": true}'::jsonb),
      ('{"error": {"failureClass": "transient"}}'::jsonb)) scans(scan)
    CROSS JOIN (VALUES (TRUE), (FALSE)) restricts(restricted)
    CROSS JOIN (VALUES (NULL), ('tos')) blocks(blocked);
  `);
});
afterAll(() => pg.close());

describe('the shared profile-picture SQL text', () => {
  const mainIds = (viewer: PictureViewer) =>
    ids(
      Prisma.sql`SELECT i.id FROM "Image" i WHERE ${servableProfilePictureSqlFor(
        viewer
      )} AND NOT ${hasBlockMarkerSql('i')} ORDER BY i.id`
    );

  it.each(['owner', 'other'] as const)(
    'admits, for the %s, exactly the pictures the main rule admits with no block marker',
    async (viewer) => {
      const expected = await mainIds(viewer);
      expect(expected.length).toBeGreaterThan(0);
      expect(await idsText(servablePictureTextFor(viewer), servablePictureParameters)).toEqual(
        expected
      );
    }
  );

  it('🔴 shows anyone but the owner no held picture, and the owner only the owner-hidden holds withheld', async () => {
    const heldIds = async (where: string) =>
      (await pg.query<{ id: number }>(`SELECT id FROM "Image" WHERE ${where}`)).rows.map(
        (row) => row.id
      );
    const owner = new Set(await mainIds('owner'));
    const other = new Set(await mainIds('other'));
    expect((await heldIds(`"needsReview" IS NOT NULL`)).filter((id) => other.has(id))).toEqual([]);
    const poi = await heldIds(`"needsReview" = 'poi'`);
    expect(poi.filter((id) => owner.has(id)).length).toBeGreaterThan(0);
    expect(
      (await heldIds(`"needsReview" IN ('csam', 'minor')`)).filter((id) => owner.has(id))
    ).toEqual([]);
  });

  it('is the other form for a read with no viewer (servableProfilePictureSql)', async () => {
    const plain = await ids(
      Prisma.sql`SELECT i.id FROM "Image" i WHERE ${servableProfilePictureSql} ORDER BY i.id`
    );
    const other = await ids(
      Prisma.sql`SELECT i.id FROM "Image" i WHERE ${servableProfilePictureSqlFor(
        'other'
      )} ORDER BY i.id`
    );
    expect(plain).toEqual(other);
  });

  // Decision (Moderation Lead, 2026-12-03): the User.image key move keeps the owner form, so a
  // temporary hold does not cost the avatar its link. See held-avatar-clear.behavior.test.ts.
  it('keeps the owner form for the User.image key move', () => {
    expect(servablePictureText).toBe(servablePictureTextFor('owner'));
  });

  it('finds a block marker exactly where hasBlockMarkerSql does', async () => {
    const expected = await ids(
      Prisma.sql`SELECT i.id FROM "Image" i WHERE ${hasBlockMarkerSql('i')} ORDER BY i.id`
    );
    expect(expected.length).toBeGreaterThan(0);
    expect(await idsText(blockMarkerText('i'), [[]])).toEqual(expected);
  });

  it("uses the main app's constants", () => {
    expect(NSFW_BROWSING_LEVELS_FLAG).toBe(nsfwBrowsingLevelsFlag);
    expect(PERMANENT_SCAN_FAILURE).toBe(ImageScanFailureClass.Permanent);
  });
});

// Every caller of the shared rule outside this app, with the viewer kind it must pass: the Knights
// leaderboard shows other players' avatars; the auth session shows the signed-in user their own.
const CALLERS: { file: string; viewer: PictureViewer; calls: number }[] = [
  { file: 'apps/knights/src/lib/server/leaderboard.ts', viewer: 'other', calls: 1 },
  { file: 'apps/auth/src/lib/server/auth/session-producer.ts', viewer: 'owner', calls: 2 },
];

describe('the shared profile-picture rule callers', () => {
  it.each(CALLERS)('🔴 $file asks for the $viewer form', ({ file, viewer, calls }) => {
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    const kinds = [...source.matchAll(/servablePictureSql\(\s*'(\w+)'/g)].map((match) => match[1]);
    expect(kinds).toEqual(Array(calls).fill(viewer));
    // Every call names a kind: a call without one is not counted above and would slip through.
    expect(source.match(/servablePictureSql\(/g)).toHaveLength(calls);
  });

  // feed-go hand-copies servableProfilePictureSql for its cache-miss lookup, which serves every feed
  // viewer, so it must hide any hold like the other form here.
  it('🔴 feed-go avatar miss lookup hides any review hold', () => {
    const source = readFileSync(
      join(process.cwd(), 'apps/feed-go/internal/hydrate/users.go'),
      'utf8'
    );
    const query = source.match(/func \(s \*Sources\) profilePicturesFrom[\s\S]*?, miss\)/)?.[0];
    expect(query).toBeDefined();
    const review = query!.match(/i\."needsReview"[^\n]*/g);
    expect(review).toEqual(['i."needsReview" IS NULL']);
  });

  // Both apps read and fill one profile-pictures cache; a version bump on one side alone leaves the
  // other serving entries filled under the old rule.
  it('🔴 feed-go reads the same profile-pictures cache key as this app', () => {
    const source = readFileSync(
      join(process.cwd(), 'apps/feed-go/internal/hydrate/sources.go'),
      'utf8'
    );
    const goKey = source.match(/^\s*KeyProfilePictures\s*=\s*"([^"]+)"/m)?.[1];
    expect(goKey).toBe(REDIS_KEYS.CACHES.PROFILE_PICTURES);
  });
});
