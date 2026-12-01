import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * App grant, collaborator, ownership-transfer and Buzz consent writes are refused while
 * impersonating, like API key creation: ahead of every lookup and write. These routers sit behind
 * feature-flag and developer middleware that a caller test would have to fake wholesale, so the
 * ordering is read off the source, anchored from the procedure name to its mutation.
 */

const routers = path.join(__dirname, '..');

function source(file: string) {
  return readFileSync(path.join(routers, file), 'utf8').replace(/\r\n/g, '\n');
}

function procedureBlock(file: string, name: string) {
  const text = source(file);
  const start = text.indexOf(`\n  ${name}: `);
  expect(start, `${name} not found in ${file}`).toBeGreaterThan(-1);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z]\w*: /);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

const MUTATION_OPEN = '    .mutation(async ({ ctx, input }) => {\n';

const PERMISSIONS = `"App permissions can't be changed while impersonating"`;
const SPEND = `"Buzz can't be spent while impersonating"`;

describe.each([
  ['blocks.router.ts', 'installOnModel', PERMISSIONS],
  ['blocks.router.ts', 'grantScopes', PERMISSIONS],
  ['blocks.router.ts', 'optInConfirmWithinLimit', PERMISSIONS],
  ['blocks.router.ts', 'raiseAppDailyLimit', PERMISSIONS],
  ['blocks.router.ts', 'upsertSubscription', PERMISSIONS],
  ['blocks.router.ts', 'consentQuoteGrant', SPEND],
  ['blocks.router.ts', 'consentQuoteGrantStanding', SPEND],
  ['blocks.router.ts', 'consentTrainingQuote', SPEND],
  ['blocks.router.ts', 'unlockOutput', SPEND],
  ['app-collaborators.router.ts', 'respondToInvite', 'COLLABORATORS_REFUSED'],
  ['app-collaborators.router.ts', 'acceptTransfer', 'TRANSFER_REFUSED'],
])('%s %s', (file, name, message) => {
  it('refuses an impersonating session before anything else in the mutation', () => {
    const block = procedureBlock(file, name);
    const open = block.indexOf(MUTATION_OPEN);
    expect(open, `${name} has no mutation of the expected shape`).toBeGreaterThan(-1);
    const firstStatement = block.slice(open + MUTATION_OPEN.length).split('\n')[0];
    expect(firstStatement).toBe(`      assertNotImpersonating(ctx, ${message});`);
  });
});

// A rate limit counts the attempt before the procedure runs, so these refuse ahead of it: a refused
// impersonated call must not spend the user's invite or transfer allowance. The limiter is a no-op
// under test, so the order is read off the source rather than off a count.
describe.each([
  ['invite', 'COLLABORATORS_REFUSED'],
  ['initiateTransfer', 'TRANSFER_REFUSED'],
])('app-collaborators.router.ts %s', (name, message) => {
  it('refuses an impersonating session ahead of its rate limit', () => {
    const block = procedureBlock('app-collaborators.router.ts', name);
    const refusal = block.indexOf(`    .use(refuseWhileImpersonating(${message}))\n`);
    const limit = block.indexOf('    .use(rateLimit(');
    expect(refusal, `${name} has no impersonation refusal`).toBeGreaterThan(-1);
    expect(limit, `${name} has no rate limit`).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(limit);
  });
});

describe('app-collaborators.router.ts refusals', () => {
  it.each([
    ['COLLABORATORS_REFUSED', "App collaborators can't be changed while impersonating"],
    ['TRANSFER_REFUSED', "App ownership can't be transferred while impersonating"],
  ])('%s says %s', (name, message) => {
    expect(source('app-collaborators.router.ts')).toContain(`\nconst ${name} = "${message}";\n`);
  });

  it('the refusing middleware asserts before it calls next', () => {
    expect(source('app-collaborators.router.ts')).toContain(
      '\nconst refuseWhileImpersonating = (message: string) =>\n' +
        '  middleware(({ ctx, next }) => {\n' +
        '    assertNotImpersonating(ctx, message);\n' +
        '    return next();\n' +
        '  });\n'
    );
  });
});
