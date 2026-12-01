import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * A refused impersonated invite or transfer must not spend the user's allowance, so these two
 * refuse ahead of their rate limit. Order is read off the source: the rate limiter is a no-op under
 * test, so a count cannot show it. The refusal itself is driven through a caller in
 * app-collaborators.router.impersonation.test.ts.
 */

function procedureBlock(name: string) {
  const text = readFileSync(
    path.join(__dirname, '..', 'app-collaborators.router.ts'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  const start = text.indexOf(`\n  ${name}: `);
  expect(start, `${name} not found`).toBeGreaterThan(-1);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z]\w*: /);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe.each([
  ['invite', 'COLLABORATORS_REFUSED'],
  ['initiateTransfer', 'TRANSFER_REFUSED'],
])('appCollaborators.%s', (name, message) => {
  it('refuses an impersonating session ahead of its rate limit', () => {
    const block = procedureBlock(name);
    const refusal = block.indexOf(`.use(rejectImpersonation(${message}))`);
    const limit = block.indexOf('.use(rateLimit(');
    expect(refusal, `${name} has no impersonation refusal`).toBeGreaterThan(-1);
    expect(limit, `${name} has no rate limit`).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(limit);
  });
});
