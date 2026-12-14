import { globSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { stripCodeComments } from '~/test-utils/strip-code-comments';

/**
 * 🔴 With USER_CONTENT_COUNT_CACHE_NEGATIVE on, a user with no bounty, bounty entry, 3D model or
 * comic, or no review received, is cached as "none" for USER_CONTENT_COUNT_NOT_FOUND_TTL (an hour;
 * ~/server/redis/caches). Before, that zero was re-read on every profile view, so a writer that
 * did not refresh these counters was invisible for a user's FIRST item. Now a write that can move
 * one of them off 0 and does not refresh it hides the user's first item for up to that hour.
 *
 * So this file is a LEDGER of every write to the tables those counters read (Bounty, BountyEntry,
 * Model3D, ComicProject, ComicChapter, ResourceReview) — Prisma, Kysely and raw SQL — with how each
 * is handled, and how many refresh calls the file makes. It fails when the set of writes GROWS (a
 * writer nobody has classified), when it SHRINKS (a listed writer moved, so its reason describes
 * nothing), and when a file's refresh calls change. A count cannot see wrong ids or a refresh
 * moved ahead of its write, so the refresh helpers are pinned behaviourally in
 * user-content-count-negative.test.ts. Nested writes through a parent's create are not matched
 * (comicProject.create's first chapter is a Draft, which counts for nothing).
 */

const ROOT = path.resolve(__dirname, '../../../..');
const TABLES = '(Bounty|BountyEntry|Model3D|ComicProject|ComicChapter|ResourceReview)';
const WRITE_PATTERNS = [
  /\.(bounty|bountyEntry|model3D|comicProject|comicChapter|resourceReview)\s*\.\s*(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\s*\(/g,
  new RegExp(
    `\\.(insertInto|updateTable|deleteFrom|mergeInto)\\(\\s*['"]${TABLES}(\\s+as\\s+\\w+)?['"]`,
    'g'
  ),
  new RegExp(
    `\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+("?\\w+"?\\.)?"${TABLES}"(?![\\w"])`,
    'g'
  ),
];
const REFRESH_PATTERN =
  /\b(userBountyCountCache|userBountyEntryCountCache|userContentOverviewCache|userHasReceivedReviewsCache|userComicCount(Sfw|Public)?Cache|userModel3DCount(Sfw|Public)?Cache)\s*\.\s*(refresh|bust)\s*\(|\b(refreshHasReceivedReviews|refreshHasReceivedReviewsForModels|refreshUserComicCountsForProjects|refreshOwnersReviewFlag|markComicProjectsChapterPublished)\s*\(|\bbustCachedObject\(\s*`\$\{REDIS_KEYS\.CACHES\.OVERVIEW_USERS\}/g;

const TTL = 'bounded by USER_CONTENT_COUNT_NOT_FOUND_TTL';
const LEDGER: Record<string, { writes: number; refreshes: number; why: string }> = {
  'src/server/services/bounty.service.ts': {
    writes: 13,
    refreshes: 3,
    why:
      'createBounty, updateBounty and the refund path refresh all three bounty counts ' +
      '(userBountyCountCache.refresh covers every variant); the rest are payout/complete/refund ' +
      'columns no count reads, the nsfw lock (can only lower a count) and deletes',
  },
  'src/server/services/bountyEntry.service.ts': {
    writes: 4,
    refreshes: 1,
    why:
      'upsertBountyEntry refreshes the entry count after the create; the description edit, the ' +
      'award marks on the bounty and the delete cannot move a count off 0',
  },
  'src/server/services/text-scan/actions/bounty-poi.ts': {
    writes: 3,
    refreshes: 1,
    why:
      'a granted appeal brings the bounty back from Private and refreshes the count; the flag ' +
      'and the upheld stamp only hide or annotate',
  },
  'src/server/services/text-scan/actions/bounty-nsfw.ts': {
    writes: 1,
    refreshes: 0,
    why: 'raises the rating, which can only take a bounty out of the sfw/public counts',
  },
  'src/server/jobs/prepare-bounties.ts': {
    writes: 4,
    refreshes: 0,
    why: 'complete/refund/payout columns; no count reads them',
  },
  'src/server/services/nsfwLevels.service.ts': {
    writes: 5,
    refreshes: 0,
    why: `the async rating job; a new rating can move a sfw/public count off 0, ${TTL}`,
  },
  'apps/moderator/src/lib/server/rating-reviews.service.ts': {
    writes: 2,
    refreshes: 0,
    why: `a moderator's rating of a bounty or entry; can move a sfw/public bounty count, ${TTL}`,
  },
  'src/server/services/model3d.service.ts': {
    writes: 13,
    refreshes: 7,
    why:
      'publish, unpublish, delete, restore, rating set, flag toggle and the ban unpublish ' +
      'refresh every overview count (userContentOverviewCache.refresh); the rest write drafts, ' +
      'gallery settings or the workflow import, which are not Published',
  },
  'apps/moderator/src/lib/server/model3d.service.ts': {
    writes: 1,
    refreshes: 3,
    why: 'a moderator unpublish (only lowers a count); deletes all three 3D-model count keys',
  },
  'apps/moderator/src/lib/server/image-nsfw-level.ts': {
    writes: 1,
    refreshes: 0,
    why: `a 3D model's rating from its thumbnail; can move a sfw/public count, ${TTL}`,
  },
  'src/server/services/report.service.ts': {
    writes: 1,
    refreshes: 0,
    why: 'marks a reported 3D model nsfw, which can only lower a sfw/public count',
  },
  'src/pages/api/testing/model3d-seed.ts': {
    writes: 1,
    refreshes: 0,
    why: 'test-only seed endpoint',
  },
  'src/server/routers/comics.router.ts': {
    writes: 19,
    refreshes: 1,
    why:
      'publishChapter calls markComicProjectsChapterPublished, which refreshes the owner’s comic ' +
      'counts; the rest create projects and Draft chapters, rename, reorder, set early access, ' +
      'delete or unpublish, none of which moves a count off 0',
  },
  'src/server/services/comics/chapter-publish.service.ts': {
    writes: 2,
    refreshes: 2,
    why:
      'markComicProjectsChapterPublished (its own declaration matches the pattern) refreshes the ' +
      'owners via refreshUserComicCountsForProjects',
  },
  'src/server/jobs/process-scheduled-publishing.ts': {
    writes: 1,
    refreshes: 2,
    why:
      'scheduled chapters go live, then markComicProjectsChapterPublished; released reviews ' +
      'refresh their model owners (refreshHasReceivedReviews)',
  },
  'scripts/seed-comics.ts': {
    writes: 4,
    refreshes: 0,
    why: 'local seed script',
  },
  'src/server/services/resourceReview.service.ts': {
    writes: 7,
    refreshes: 5,
    why:
      "createResourceReview, upsertResourceReview's create and an edit that moves the review to " +
      "another model refresh that model's owner (refreshOwnersReviewFlag); edits in place, " +
      'exclude and deletes cannot give an owner a first review',
  },
  'src/server/services/user.service.ts': {
    writes: 7,
    refreshes: 3,
    why:
      "toggleReview's create refreshes the model owner; its recommend flip and delete, and the " +
      'account-deletion cleanup, cannot give an owner a first review or item',
  },
  'src/server/services/resourceReview.visibility.ts': {
    writes: 2,
    refreshes: 0,
    why:
      '`releasedAt` bookkeeping; visibility is the post’s publish, refreshed by its callers ' +
      '(post publish/unpublish pass onReviews to refreshHasReceivedReviews)',
  },
  'src/server/services/model-version.service.ts': {
    writes: 3,
    refreshes: 2,
    why: 'merging versions of one model re-points and dedupes its reviews; the owner is unchanged',
  },
  'src/server/services/model.service.ts': {
    writes: 1,
    refreshes: 3,
    why: "splitting a model moves its reviews to the owner's new models; the owner is unchanged",
  },
  'src/server/jobs/count-review-images.ts': {
    writes: 1,
    refreshes: 0,
    why: "a review's image count; no counter reads it",
  },
  'src/server/api-routes/admin/migrate-likes.ts': {
    writes: 1,
    refreshes: 0,
    why: `one-off admin migration of likes into reviews, ${TTL}`,
  },
  'src/server/api-routes/admin/migrate-likes-models.ts': {
    writes: 1,
    refreshes: 0,
    why: `one-off admin migration of likes into reviews, ${TTL}`,
  },
};

function count(text: string, patterns: RegExp[]) {
  return patterns.reduce((sum, re) => sum + (text.match(re) ?? []).length, 0);
}

function scan(root = ROOT) {
  const files = globSync('{src,apps,packages,scripts}/**/*.{ts,tsx,js,mjs,cjs,svelte}', {
    cwd: root,
    exclude: (f: string | { name: string }) =>
      /node_modules|\.svelte-kit|(^|[\\/])dist([\\/]|$)/.test(typeof f === 'string' ? f : f.name),
  })
    .map((f) => f.split(path.sep).join('/'))
    .filter(
      (f) =>
        !/(__tests__|\.test\.|\.spec\.|\/migrations\/)/.test(f) &&
        statSync(path.join(root, f)).isFile()
    );
  const found: Record<string, { writes: number; refreshes: number }> = {};
  for (const f of files) {
    const text = stripCodeComments(readFileSync(path.join(root, f), 'utf8'));
    const writes = count(text, WRITE_PATTERNS);
    if (writes) found[f] = { writes, refreshes: count(text, [REFRESH_PATTERN]) };
  }
  return { files, found };
}

describe('user content count write ledger', () => {
  const { files, found } = scan();

  it('scans the source tree (instrument control)', () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain('src/server/services/bounty.service.ts');
  });

  it('each pattern still matches what it was written for (instrument control)', () => {
    const [prisma, kysely, raw] = WRITE_PATTERNS.map(
      (re) => new RegExp(re.source, re.flags.replace('g', ''))
    );
    const refresh = new RegExp(REFRESH_PATTERN.source);
    expect('tx.bounty.create({').toMatch(prisma);
    expect('dbWrite.model3D\n      .update({').toMatch(prisma);
    expect('dbWrite.comicChapter.update({').toMatch(prisma);
    expect(".updateTable('BountyEntry')").toMatch(kysely);
    expect('UPDATE "ComicChapter"').toMatch(raw);
    expect('DELETE FROM "ResourceReview" WHERE').toMatch(raw);
    expect('INSERT INTO "ResourceReview" (').toMatch(raw);
    // Reads, and tables with a counted table's name as a prefix, are not writes.
    expect('FROM "Bounty" b').not.toMatch(raw);
    expect('UPDATE "BountyBenefactor" bf').not.toMatch(raw);
    expect('dbWrite.bounty.findMany({').not.toMatch(prisma);
    expect('userBountyCountCache.refresh(bounty.userId)').toMatch(refresh);
    expect('refreshHasReceivedReviewsForModels([modelId])').toMatch(refresh);
    expect('bustCachedObject(`${REDIS_KEYS.CACHES.OVERVIEW_USERS}:model3dCount`, owner)').toMatch(
      refresh
    );
    expect('userBountyCountCache.fetch(ids)').not.toMatch(refresh);
  });

  it('every write is listed with how it is handled, and nothing listed has gone away', () => {
    const actual = Object.fromEntries(Object.entries(found).sort(([a], [b]) => a.localeCompare(b)));
    const expected = Object.fromEntries(
      Object.entries(LEDGER)
        .map(([f, { writes, refreshes }]) => [f, { writes, refreshes }] as const)
        .sort(([a], [b]) => a.localeCompare(b))
    );
    expect(actual).toEqual(expected);
  });
});
