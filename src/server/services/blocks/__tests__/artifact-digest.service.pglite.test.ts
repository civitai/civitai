import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  readAppArtifactDigests,
  readArtifactDigests,
  recordCurrentArtifactDigest,
  recordReviewedArtifactDigest,
  recordShippedArtifactDigest,
} from '~/server/services/blocks/artifact-digest.service';

/**
 * The artifact-digest storage over the REAL manual migration (columns, shape constraints and the
 * write-once trigger), plus the same calls against tables WITHOUT the migration: every function
 * must answer "nothing recorded" there and never throw. Ids, slugs and digests are invented.
 */
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const MIGRATION = join(
  process.cwd(),
  'packages/civitai-db-schema/prisma/migrations/20280120120000_app_block_artifact_digest/migration.sql'
);

// Pairwise-distinct values, none equal to a constant the code names.
const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const D3 = `sha256:${'3'.repeat(64)}`;
const REVIEW_SHA = 'c'.repeat(40);
const OTHER_REVIEW_SHA = 'd'.repeat(40);
const LIVE_SHA = 'e'.repeat(40);
const REQ = 'pubreq_digest_1';
const APB = 'apb_digest_1';
const SLUG = 'digest-app';

const BASE_TABLES = `
  DROP TABLE IF EXISTS app_block_publish_requests;
  DROP TABLE IF EXISTS app_blocks;
  DROP FUNCTION IF EXISTS abpr_approved_artifact_digest_write_once() CASCADE;
  CREATE TABLE app_blocks (id text PRIMARY KEY, current_version_sha text);
  CREATE TABLE app_block_publish_requests (
    id text PRIMARY KEY, slug text NOT NULL, status text NOT NULL,
    app_block_id text, forgejo_commit_sha text, reviewed_at timestamptz);
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma('SELECT 1;');
});
afterAll(async () => h?.stop());

async function seed(status = 'pending') {
  await h.pg.query(
    `INSERT INTO app_block_publish_requests (id, slug, status, app_block_id, forgejo_commit_sha, reviewed_at)
     VALUES ($1, $2, $3, $4, $5, now())`,
    [REQ, SLUG, status, APB, LIVE_SHA]
  );
  await h.pg.query(`INSERT INTO app_blocks (id, current_version_sha) VALUES ($1, $2)`, [
    APB,
    LIVE_SHA,
  ]);
}
const setStatus = (status: string) =>
  h.pg.query(`UPDATE app_block_publish_requests SET status = $1 WHERE id = $2`, [status, REQ]);
const row = async () =>
  (
    await h.pg.query<Record<string, string | null>>(
      `SELECT reviewed_artifact_digest, reviewed_artifact_source_sha, approved_artifact_digest,
              shipped_artifact_digest FROM app_block_publish_requests WHERE id = $1`,
      [REQ]
    )
  ).rows[0];

const recordReviewed = (digest: string, sha = REVIEW_SHA, slug = SLUG) =>
  recordReviewedArtifactDigest(h.prisma, { publishRequestId: REQ, slug, sha, digest });
const currentDigest = async () =>
  (
    await h.pg.query<{ current_artifact_digest: string | null }>(
      `SELECT current_artifact_digest FROM app_blocks WHERE id = $1`,
      [APB]
    )
  ).rows[0].current_artifact_digest;

describe('with the migration applied', () => {
  beforeEach(async () => {
    await h.pg.exec(BASE_TABLES);
    await h.pg.exec(readFileSync(MIGRATION, 'utf8'));
    await seed();
  });

  it('records a pending request’s reviewed digest and returns the pair stored before it', async () => {
    expect(await recordReviewed(D1)).toBeNull();
    expect(await row()).toMatchObject({
      reviewed_artifact_digest: D1,
      reviewed_artifact_source_sha: REVIEW_SHA,
    });
    expect(await recordReviewed(D2, OTHER_REVIEW_SHA)).toEqual({ sha: REVIEW_SHA, digest: D1 });
    expect((await row()).reviewed_artifact_digest).toBe(D2);
  });

  it('records nothing when the callback’s slug is not the request’s (bound to its own app)', async () => {
    expect(await recordReviewed(D1, REVIEW_SHA, 'another-app')).toBe('not-recorded');
    expect((await row()).reviewed_artifact_digest).toBeNull();
  });

  it('does not write a request that is no longer pending', async () => {
    await setStatus('rejected');
    expect(await recordReviewed(D1)).toBe('not-recorded');
    expect((await row()).reviewed_artifact_digest).toBeNull();
  });

  it('refuses a malformed digest before touching the database', async () => {
    expect(await recordReviewed('sha256:short')).toBe('not-recorded');
    expect((await row()).reviewed_artifact_digest).toBeNull();
  });

  it('after approve the reviewed digest is frozen: it is the approved-digest shadow', async () => {
    await recordReviewed(D1);
    await setStatus('approved');
    // A late callback of a rebuild cannot move it once the request is decided.
    expect(await recordReviewed(D2)).toBe('not-recorded');
    expect((await readArtifactDigests(h.prisma, [REQ])).get(REQ)?.approvedShadow).toBe(D1);
    expect((await row()).approved_artifact_digest).toBeNull();
  });

  it('the database refuses re-pointing an approved digest (write-once trigger)', async () => {
    await h.pg.query(
      `UPDATE app_block_publish_requests SET approved_artifact_digest = $1 WHERE id = $2`,
      [D1, REQ]
    );
    await expect(
      h.pg.query(
        `UPDATE app_block_publish_requests SET approved_artifact_digest = $1 WHERE id = $2`,
        [D2, REQ]
      )
    ).rejects.toThrow('approved_artifact_digest is write-once');
    await expect(
      h.pg.query(
        `UPDATE app_block_publish_requests SET approved_artifact_digest = NULL WHERE id = $1`,
        [REQ]
      )
    ).rejects.toThrow('approved_artifact_digest is write-once');
    expect((await row()).approved_artifact_digest).toBe(D1);
  });

  it('the shape constraints refuse a malformed digest or source sha', async () => {
    for (const [col, bad] of [
      ['reviewed_artifact_digest', `sha256:${'A'.repeat(64)}`],
      ['approved_artifact_digest', 'sha256:'],
      ['shipped_artifact_digest', `${'1'.repeat(64)}`],
      ['reviewed_artifact_source_sha', 'C'.repeat(40)],
    ]) {
      await expect(
        h.pg.query(`UPDATE app_block_publish_requests SET ${col} = $1 WHERE id = $2`, [bad, REQ])
      ).rejects.toThrow('abpr_artifact_digest_shape');
    }
    await expect(
      h.pg.query(`UPDATE app_blocks SET current_artifact_digest = 'x' WHERE id = $1`, [APB])
    ).rejects.toThrow('app_blocks_current_artifact_digest_shape');
  });

  it('the live build stores its digest and returns the approved-digest shadow; approved_artifact_digest stays NULL', async () => {
    await recordReviewed(D1);
    await setStatus('approved');
    expect(
      await recordShippedArtifactDigest(h.prisma, { slug: SLUG, sha: LIVE_SHA, digest: D3 })
    ).toEqual({ approvedShadow: D1 });
    expect(await row()).toMatchObject({
      shipped_artifact_digest: D3,
      approved_artifact_digest: null,
    });
  });

  it('the live build records nothing when no approved request matches its commit', async () => {
    await setStatus('approved');
    expect(
      await recordShippedArtifactDigest(h.prisma, { slug: SLUG, sha: OTHER_REVIEW_SHA, digest: D3 })
    ).toBe('not-recorded');
    expect((await row()).shipped_artifact_digest).toBeNull();
  });

  it('the current digest is set by a live deploy and CLEARED by one that reported none', async () => {
    expect(await recordCurrentArtifactDigest(h.prisma, APB, D2)).toBe(true);
    expect(await currentDigest()).toBe(D2);
    expect(await recordCurrentArtifactDigest(h.prisma, APB, null)).toBe(true);
    expect(await currentDigest()).toBeNull();
  });

  it('reads the stored digests per request and the approved shadow per serving app', async () => {
    await recordReviewed(D1);
    await setStatus('approved');
    await recordShippedArtifactDigest(h.prisma, { slug: SLUG, sha: LIVE_SHA, digest: D2 });

    expect((await readArtifactDigests(h.prisma, [REQ, 'pubreq_absent'])).get(REQ)).toEqual({
      reviewed: D1,
      reviewedSourceSha: REVIEW_SHA,
      approvedShadow: D1,
      shipped: D2,
    });
    expect((await readAppArtifactDigests(h.prisma, [APB])).get(APB)).toEqual({
      approvedShadow: D1,
    });
  });

  it('a pending request has a reviewed digest but no approved shadow', async () => {
    await recordReviewed(D1);
    expect((await readArtifactDigests(h.prisma, [REQ])).get(REQ)?.approvedShadow).toBeNull();
    expect((await readAppArtifactDigests(h.prisma, [APB])).size).toBe(0);
  });
});

describe('without the migration (columns absent): nothing is recorded, nothing throws', () => {
  beforeEach(async () => {
    await h.pg.exec(BASE_TABLES);
    await seed();
  });

  it('every write answers "not recorded"', async () => {
    expect(await recordReviewed(D1)).toBe('not-recorded');
    await setStatus('approved');
    expect(
      await recordShippedArtifactDigest(h.prisma, { slug: SLUG, sha: LIVE_SHA, digest: D1 })
    ).toBe('not-recorded');
    expect(await recordCurrentArtifactDigest(h.prisma, APB, D1)).toBe(false);
    expect(await recordCurrentArtifactDigest(h.prisma, APB, null)).toBe(false);
  });

  it('every read answers an empty map', async () => {
    expect((await readArtifactDigests(h.prisma, [REQ])).size).toBe(0);
    expect((await readAppArtifactDigests(h.prisma, [APB])).size).toBe(0);
  });
});
