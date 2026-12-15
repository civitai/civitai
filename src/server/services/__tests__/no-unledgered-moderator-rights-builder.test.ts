import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parse, productionSources, readSource, walk } from './source-ratchet.harness';

/**
 * Moderator rights on a request follow its credential. tRPC contexts, callers and flag reads take
 * the user through `withTrpcModeratorView`; REST viewers through `withModeratorRightsFor` /
 * `withholdsModerator`. Two checks keep a new site from skipping that:
 *
 * (a) the REST helpers are a ledger of files and their identifier counts: one more use is a
 *     decision, made here.
 * (b) every file that builds a tRPC caller or SSR helpers either calls `withTrpcModeratorView`
 *     with the user and the credential, builds on `createContext` (which does), or is ledgered
 *     below with the reason it needs neither.
 *
 * (b) works per file: a file that narrows one builder passes even if it also builds another from the
 * raw user. Flag-only reads (`getFeatureFlagsAsync({ user: withTrpcModeratorView(...) })`) build no
 * ctx, so (b) does not reach them: `trpc-banned-viewer.test.ts` and
 * `settings-bootstrap.event-cosmetic.test.ts` have a row per site for those.
 */

const files = productionSources(['src/**/*.{ts,tsx}']);

const REST_HELPERS = new Set(['withModeratorRightsFor', 'withholdsModerator']);
const BUILDERS = new Set(['createCaller', 'createCallerFactory', 'createServerSideHelpers']);

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

/** How many identifiers in a source name a REST moderator-rights helper (comments excluded). */
function restHelperCount(sf: ts.SourceFile): number {
  let count = 0;
  walk(sf, (node) => {
    if (ts.isIdentifier(node) && REST_HELPERS.has(node.text)) count++;
  });
  return count;
}

/** 'none' (builds no ctx), 'narrowed' (narrows or builds on createContext) or 'unnarrowed'. */
function builderKind(sf: ts.SourceFile): 'none' | 'narrowed' | 'unnarrowed' {
  let builds = false;
  let narrows = false;
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const name = calleeName(node);
    if (name && BUILDERS.has(name)) builds = true;
    if (name === 'createContext') narrows = true;
    if (name === 'withTrpcModeratorView' && node.arguments.length === 2) narrows = true;
  });
  if (!builds) return 'none';
  return narrows ? 'narrowed' : 'unnarrowed';
}

// Each count is the definition or import plus each call.
const REST_HELPER_LEDGER: Record<string, number> = {
  'src/pages/api/blocks/submit-version.ts': 2,
  'src/pages/api/v1/models/index.ts': 2,
  'src/server/auth/full-user-credential.ts': 3,
  'src/server/auth/rest-viewer.ts': 2,
  'src/server/auth/session-scope.ts': 2,
  'src/server/services/image.service.ts': 2,
  'src/server/utils/download-credential-gate.ts': 2,
};

const UNNARROWED_BUILDER_LEDGER: Record<string, string> = {
  'src/server/public-api-context.ts': 'no user on ctx',
  'src/server/services/post-planner.service.ts': "re-uses its procedure's ctx",
  'src/server/services/blocks/block-workflow-rest.ts':
    'block token: ctx.user has no moderator flag, features keep it',
};

describe('no-unledgered-moderator-rights-builder', () => {
  it('scans the source tree', () => {
    expect(files.length).toBeGreaterThan(1000);
  });

  it('(a) names the REST moderator-rights helpers only in the ledgered files', () => {
    const found = Object.fromEntries(
      files
        .map((file) => [file, restHelperCount(parse(file, readSource(file)))] as const)
        .filter(([, count]) => count > 0)
    );
    expect(found).toEqual(REST_HELPER_LEDGER);
  });

  it('(b) narrows the user in every file that builds a tRPC ctx, or ledgers why not', () => {
    const unnarrowed = files.filter(
      (file) => builderKind(parse(file, readSource(file))) === 'unnarrowed'
    );
    expect(unnarrowed.sort()).toEqual(Object.keys(UNNARROWED_BUILDER_LEDGER).sort());
  });

  describe('fails on', () => {
    const fixture = (text: string) => parse('fixture.ts', text);

    it('an unlisted REST helper caller', () => {
      expect(restHelperCount(fixture(`const v = withModeratorRightsFor(user, credential);`))).toBe(
        1
      );
      expect(restHelperCount(fixture(`// withModeratorRightsFor in a comment`))).toBe(0);
    });

    it('a caller built from the raw user', () => {
      expect(builderKind(fixture(`const c = createCaller({ user: session.user });`))).toBe(
        'unnarrowed'
      );
    });

    it('a narrowing call missing the credential', () => {
      expect(
        builderKind(fixture(`createCaller({ user: withTrpcModeratorView(session.user) });`))
      ).toBe('unnarrowed');
    });

    it('but passes a caller on the narrowed user, or on createContext', () => {
      expect(
        builderKind(fixture(`createCaller({ user: withTrpcModeratorView(user, credential) });`))
      ).toBe('narrowed');
      expect(
        builderKind(fixture(`const ctx = await createContext({ req, res }); createCaller(ctx);`))
      ).toBe('narrowed');
    });
  });
});
