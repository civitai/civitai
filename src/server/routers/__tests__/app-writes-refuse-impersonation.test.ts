import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * App grant and ownership-transfer writes are refused while impersonating, like API key creation:
 * the refusal is the mutation's FIRST statement, ahead of every lookup and write. These routers sit
 * behind feature-flag and developer middleware that a caller test would have to fake wholesale, so
 * the ordering is read off the source, anchored from the procedure name to its mutation.
 */

const routers = path.join(__dirname, '..');

function procedureBlock(file: string, name: string) {
  const text = readFileSync(path.join(routers, file), 'utf8').replace(/\r\n/g, '\n');
  const start = text.indexOf(`\n  ${name}: `);
  expect(start, `${name} not found in ${file}`).toBeGreaterThan(-1);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z]\w*: /);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

const MUTATION_OPEN = '    .mutation(async ({ ctx, input }) => {\n';

describe.each([
  ['blocks.router.ts', 'installOnModel', "App permissions can't be changed while impersonating"],
  ['blocks.router.ts', 'grantScopes', "App permissions can't be changed while impersonating"],
  [
    'blocks.router.ts',
    'optInConfirmWithinLimit',
    "App permissions can't be changed while impersonating",
  ],
  [
    'blocks.router.ts',
    'raiseAppDailyLimit',
    "App permissions can't be changed while impersonating",
  ],
  [
    'blocks.router.ts',
    'upsertSubscription',
    "App permissions can't be changed while impersonating",
  ],
  [
    'app-collaborators.router.ts',
    'initiateTransfer',
    "App ownership can't be transferred while impersonating",
  ],
  [
    'app-collaborators.router.ts',
    'acceptTransfer',
    "App ownership can't be transferred while impersonating",
  ],
])('%s %s', (file, name, message) => {
  it('refuses an impersonating session before anything else in the mutation', () => {
    const block = procedureBlock(file, name);
    const open = block.indexOf(MUTATION_OPEN);
    expect(open, `${name} has no mutation of the expected shape`).toBeGreaterThan(-1);
    const firstStatement = block.slice(open + MUTATION_OPEN.length).split('\n')[0];
    expect(firstStatement).toBe(`      assertNotImpersonating(ctx, "${message}");`);
  });
});
