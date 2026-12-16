import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * A refused impersonated write must not spend the user's allowance, so every app procedure that
 * has both a refusal and a rate limit refuses first, as a `.use(rejectImpersonation(...))` ahead
 * of the limiter. An inline `assertNotImpersonating` in the resolver runs after every middleware,
 * so it cannot sit beside a limiter. Order is read off the source: the rate limiter is a no-op
 * under test, so a count cannot show it. The refusals themselves are driven through callers in
 * the per-router impersonation suites.
 */

const FILES = [
  'app-access-request.router.ts',
  'app-collaborators.router.ts',
  'app-feedback.router.ts',
  'app-hibernation.router.ts',
  'app-listings.router.ts',
  'app-platform-updates.router.ts',
  'app-storage.router.ts',
];

// Comments go first: app-listings mentions `rateLimit()` in two JSDoc blocks.
function procedureBlocks(file: string) {
  const text = readFileSync(path.join(__dirname, '..', file), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const starts = [...text.matchAll(/\n {2}([A-Za-z]\w*): /g)];
  return starts.map((m, i) => ({
    name: m[1],
    block: text.slice(m.index! + 1, i + 1 < starts.length ? starts[i + 1].index! + 1 : undefined),
  }));
}

const rows = FILES.flatMap((file) =>
  procedureBlocks(file)
    .filter(
      ({ block }) =>
        block.includes('rateLimit(') &&
        (block.includes('rejectImpersonation(') || block.includes('assertNotImpersonating('))
    )
    .map(({ name, block }) => ({ id: `${file} ${name}`, block }))
);

describe('app writes refuse impersonation ahead of their rate limit', () => {
  it('finds the refused, rate-limited procedures', () => {
    // Named, not counted: a procedure that drops its limiter or refusal while another gains one
    // would leave a count unchanged and its order unchecked. Add a new refused, rate-limited
    // procedure here.
    expect(rows.map((r) => r.id).sort()).toEqual(
      [
        'app-collaborators.router.ts initiateTransfer',
        'app-collaborators.router.ts invite',
        'app-feedback.router.ts create',
        'app-hibernation.router.ts deleteMine',
        'app-hibernation.router.ts getWakeSeed',
        'app-listings.router.ts ingestAssetFromDataUri',
        'app-listings.router.ts ingestAssetFromUrl',
        'app-listings.router.ts persistAssetImage',
        'app-listings.router.ts postReviewMessage',
        'app-listings.router.ts republishOwnListing',
        'app-listings.router.ts setListingVisibility',
        'app-listings.router.ts setSourcePublic',
        'app-listings.router.ts submitExternalListing',
        'app-listings.router.ts submitListingRevision',
        'app-listings.router.ts unpublishOwnListing',
        'app-listings.router.ts updateListing',
        'app-listings.router.ts updateRevisionDraft',
        'app-listings.router.ts reportListing',
        'app-listings.router.ts upsertReview',
        'app-storage.router.ts emptyMine',
      ].sort()
    );
  });

  it.each(rows)('$id', ({ id, block }) => {
    expect(block, `${id} refuses inline, after its limiter`).not.toContain(
      'assertNotImpersonating('
    );
    const refusal = block.indexOf('.use(rejectImpersonation(');
    const limit = block.indexOf('rateLimit(');
    expect(refusal, `${id} has no middleware refusal`).toBeGreaterThan(-1);
    expect(refusal, `${id} refuses after its rate limit`).toBeLessThan(limit);
  });
});
