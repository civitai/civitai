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
  'app-collaborators.router.ts',
  'app-feedback.router.ts',
  'app-hibernation.router.ts',
  'app-listings.router.ts',
  'app-platform-updates.router.ts',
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
    // An exact count, so a row that silently stops matching shows up. Adding a refused,
    // rate-limited procedure raises it; a drop means the block split broke.
    expect(rows.length).toBe(16);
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
