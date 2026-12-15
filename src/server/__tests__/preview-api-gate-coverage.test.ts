import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Every API route either takes the preview gate's refusal (#11436) or is recorded below with the
 * reason it does not need it. On a dev-database preview the gate answers a signed-out or restricted
 * request 403; a route outside it only loses that request's session, and still answers it as an
 * anonymous viewer.
 *
 * A route file is read from its `export default`: the exported expression, and every top-level
 * declaration of the file it refers to, must call a wrapper below. A call the default export does not
 * reach, or one in a comment, does not count. Known limit: a default export that reaches a wrapper on
 * one branch and answers bare on another reads as gated.
 */

const SRC = path.resolve(__dirname, '../..');
const ROUTE_ROOTS = ['pages/api', 'server/api-routes'];

/** Wrappers that call `refusePreviewApiRequest`, directly or through another wrapper here. */
const REFUSING_WRAPPERS: Record<string, string> = {
  refusePreviewApiRequest: 'server/auth/preview-api-gate.ts',
  withPreviewApiGate: 'server/auth/preview-api-gate.ts',
  PublicEndpoint: 'server/utils/endpoint-helpers.ts',
  AuthedEndpoint: 'server/utils/endpoint-helpers.ts',
  MixedAuthEndpoint: 'server/utils/endpoint-helpers.ts',
  OrchestratorEndpoint: 'server/utils/endpoint-helpers.ts',
  GiftEndpoint: 'server/utils/model-gift-endpoint.ts',
  createModelDownloadHandler: 'pages/api/download/models/[modelVersionId].ts',
};

/** Moderators only: the gate always admits a moderator, and a refused request has no session. */
const MODERATOR_WRAPPERS = new Set([
  'ModEndpoint',
  'defineModeratorEndpoint',
  'defineModeratorStreamEndpoint',
]);

/** A service credential (shared token, signature, partner token); no user session is read. */
const SERVICE_WRAPPERS = new Set([
  'WebhookEndpoint',
  'JobEndpoint',
  'TokenSecuredEndpoint',
  'HeaderTokenSecuredEndpoint',
  'AdminTokenEndpoint',
  'ProbeEndpoint',
  'PartnerEndpoint',
]);

/**
 * A block token, minted only by `/api/v1/block-tokens` (gated); without one the block routes answer
 * 401. A hub OAuth bearer resolves through `getSessionFromBearerToken`, which applies the gate.
 */
const BLOCK_WRAPPERS = new Set(['withBlockScope']);

type Reason =
  | 'auth-flow' // sign-in / sign-out mechanics; any session they read is already gated at the session layer
  | 'service' // a shared secret, signature, runner grant or path secret; no user session
  | 'bearer' // an API key / OAuth bearer only, through getSessionFromBearerToken (gated); 401 without one
  | 'capability' // the URL is the credential, minted by a gated route
  | 'no-data' // answers from code constants, a fixed redirect, or a write-only beacon
  | 'router'; // dispatches to server/api-routes, which this test checks file by file

const UNGATED: Record<string, Reason> = {
  'pages/api/.well-known/openid-configuration.ts': 'no-data',
  'pages/api/admin/[...path].ts': 'router',
  'pages/api/apps/dev-tunnel/authz/[secret].ts': 'service',
  'pages/api/auth/accounts.ts': 'auth-flow',
  'pages/api/auth/authorize.ts': 'auth-flow',
  'pages/api/auth/callback.ts': 'auth-flow',
  'pages/api/auth/connect.ts': 'auth-flow',
  'pages/api/auth/jwks.ts': 'no-data',
  'pages/api/auth/linked.ts': 'auth-flow',
  'pages/api/auth/login-popup.ts': 'auth-flow',
  'pages/api/auth/logout.ts': 'auth-flow',
  'pages/api/auth/oauth/[...path].ts': 'auth-flow',
  'pages/api/auth/post-login.ts': 'auth-flow',
  'pages/api/auth/session.ts': 'auth-flow',
  'pages/api/auth/switch.ts': 'auth-flow',
  'pages/api/download/l/[id].ts': 'capability',
  'pages/api/image/[entityType]/[entityId].ts': 'no-data',
  'pages/api/internal/activity.ts': 'no-data',
  'pages/api/internal/app-assistant/app-activity.ts': 'service',
  'pages/api/internal/app-assistant/app-feedback/review.ts': 'service',
  'pages/api/internal/app-assistant/app-feedback/user.ts': 'service',
  // The runner's listing read: the runner's shared secret plus a signed run grant, reading only
  // the grant's own user (`runnerAssistantListingRoute`), as its sibling `cover/listing.ts`.
  'pages/api/internal/app-assistant/cover/assistant-listing.ts': 'service',
  'pages/api/internal/app-assistant/cover/listing.ts': 'service',
  'pages/api/internal/app-assistant/dev-tunnel/keepalive.ts': 'service',
  'pages/api/internal/app-assistant/dev-tunnel/start.ts': 'service',
  'pages/api/internal/app-assistant/dev-tunnel/stop.ts': 'service',
  'pages/api/internal/app-assistant/platform-updates/index.ts': 'service',
  'pages/api/internal/app-assistant/platform-updates/resolve.ts': 'service',
  'pages/api/internal/app-assistant/preview/open.ts': 'service',
  'pages/api/internal/app-assistant/runner-token.ts': 'service',
  'pages/api/internal/app-assistant/sleeping-apps.ts': 'service',
  'pages/api/internal/app-assistant/source-save.ts': 'service',
  'pages/api/internal/app-assistant/turn.ts': 'service',
  'pages/api/internal/app-assistant/wake-seed.ts': 'service',
  'pages/api/internal/app-hibernation/begin.ts': 'service',
  'pages/api/internal/app-hibernation/commit.ts': 'service',
  'pages/api/internal/app-hibernation/secrets.ts': 'service',
  'pages/api/internal/blocks/agent-report-callback.ts': 'service',
  'pages/api/internal/blocks/build-callback.ts': 'service',
  'pages/api/internal/blocks/git-push.ts': 'service',
  'pages/api/internal/blocks/review-build-callback.ts': 'service',
  'pages/api/internal/blocks/storage/[[...path]].ts': 'service',
  'pages/api/internal/dev-tunnel-gate.ts': 'service',
  'pages/api/internal/game-frame/reports/games/[slug].ts': 'service',
  'pages/api/internal/game-frame/reports/index.ts': 'service',
  'pages/api/internal/mod-gate.ts': 'service',
  'pages/api/mod/[...path].ts': 'router',
  'pages/api/readyz.ts': 'no-data',
  'pages/api/region-status.ts': 'no-data',
  'pages/api/v1/block-tokens/jwks.ts': 'no-data',
  'pages/api/v1/blocks/dev-token.ts': 'bearer',
  'pages/api/v1/blocks/media/[ticket].ts': 'capability',
  'pages/api/v1/blocks/sdk-floor.ts': 'no-data',
  'pages/api/v1/blocks/submissions.ts': 'bearer',
  'pages/api/v1/blocks/submit-version.ts': 'bearer',
  'pages/api/v1/blocks/withdraw.ts': 'bearer',
  'pages/api/v1/catalog/items/[externalId].ts': 'bearer',
  'pages/api/v1/catalog/items/index.ts': 'bearer',
  'pages/api/v1/developer/block-manifests.ts': 'service',
  'pages/api/v1/download-links/[linkId].ts': 'bearer',
  'pages/api/v1/download-links/index.ts': 'bearer',
  'pages/api/v1/enums.ts': 'no-data',
  'pages/api/webhooks/clickup.ts': 'service',
  'pages/api/webhooks/coinbase.ts': 'service',
  'pages/api/webhooks/emerchantpay.ts': 'service',
  'pages/api/webhooks/feature-pages-author-erase.ts': 'service',
  'pages/api/webhooks/hq.ts': 'service',
  'pages/api/webhooks/nowpayments.ts': 'service',
  'pages/api/webhooks/paddle.ts': 'service',
  'pages/api/webhooks/resource-availability.ts': 'service',
  'pages/api/webhooks/shopify.ts': 'service',
  'pages/api/webhooks/stripe-connect.ts': 'service',
  'pages/api/webhooks/stripe.ts': 'service',
  'pages/api/webhooks/tipalti.ts': 'service',
};

function listRouteFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        out.push(path.relative(SRC, full));
      }
    }
  };
  for (const root of ROUTE_ROOTS) walk(path.join(SRC, root));
  return out.sort();
}

function parse(fileName: string, text: string) {
  return ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
}

/**
 * Names of every function called inside `node` (`f(...)` and `a.f(...)` both give `f`). With `sf`,
 * also inside every top-level declaration of that file `node` refers to by name, transitively, so a
 * default export that delegates (`return endpoint(req, res)`, `byMethod[m](req, res)`) is read
 * through to what it delegates to.
 */
function calleeNames(node: ts.Node, sf?: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const followed = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isIdentifier(callee)) names.add(callee.text);
      else if (ts.isPropertyAccessExpression(callee)) names.add(callee.name.text);
    }
    if (sf && ts.isIdentifier(n) && !followed.has(n.text)) {
      followed.add(n.text);
      const decl = topLevelDeclaration(sf, n.text);
      if (decl && decl !== node) visit(decl);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return names;
}

/** The node a top-level name is declared by in this file: a function or a variable's initializer. */
function topLevelDeclaration(sf: ts.SourceFile, name: string): ts.Node | undefined {
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) return stmt;
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) return decl.initializer;
      }
    }
  }
  return undefined;
}

/** What the file's default export is built from, or undefined when it has none. */
function defaultExport(sf: ts.SourceFile): ts.Node | undefined {
  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expr = stmt.expression;
      if (ts.isIdentifier(expr)) return topLevelDeclaration(sf, expr.text) ?? expr;
      return expr;
    }
    if (
      ts.isFunctionDeclaration(stmt) &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    )
      return stmt;
  }
  return undefined;
}

type Gate = 'refusing' | 'moderator' | 'service' | 'block' | null;

/** How a route's default export is gated, from the wrappers it calls. */
function classifyRoute(fileName: string, text: string): Gate {
  const sf = parse(fileName, text);
  const exported = defaultExport(sf);
  if (!exported) return null;
  const called = calleeNames(exported, sf);
  const has = (set: Iterable<string>) => [...set].some((name) => called.has(name));
  if (has(Object.keys(REFUSING_WRAPPERS))) return 'refusing';
  if (has(MODERATOR_WRAPPERS)) return 'moderator';
  if (has(SERVICE_WRAPPERS)) return 'service';
  if (has(BLOCK_WRAPPERS)) return 'block';
  return null;
}

describe('preview API gate coverage', () => {
  it('classifies by the default export, not by a mention elsewhere in the file (instrument check)', () => {
    expect(
      classifyRoute(
        'a.ts',
        `// PublicEndpoint(handler) is not used here
         const helper = () => PublicEndpoint(x);
         export default async function handler(req, res) { res.end(); }`
      )
    ).toBeNull();
    expect(
      classifyRoute('b.ts', `const upload = PublicEndpoint(async () => {}); export default upload;`)
    ).toBe('refusing');
    expect(
      classifyRoute('c.ts', `async function h(req, res) {} export default withPreviewApiGate(h);`)
    ).toBe('refusing');
    expect(classifyRoute('d.ts', `export default withBlockScope(withAxiom(h), {});`)).toBe('block');
    expect(classifyRoute('e.ts', `export default withAxiom(async (req, res) => {});`)).toBeNull();
    // Read through a delegation to a wrapped declaration of the same file.
    expect(
      classifyRoute(
        'f.ts',
        `const endpoint = AuthedEndpoint(async () => {});
         export default function route(req, res) { return endpoint(req, res); }`
      )
    ).toBe('refusing');
    // A service token checked first, the refusal on the session path only.
    expect(
      classifyRoute(
        'g.ts',
        `export default async function handler(req, res) {
           if (!tokenOk(req)) { if (await refusePreviewApiRequest(req, res)) return; }
         }`
      )
    ).toBe('refusing');
  });

  it('every API route is gated or recorded with a reason (fails when the ungated set grows or shrinks)', () => {
    const files = listRouteFiles();
    // Positive control on the walk: it reaches both roots and the route the gate was first missing on.
    expect(files).toContain('pages/api/page-data/images/[imageId].ts');
    expect(files.some((f) => f.startsWith('server/api-routes/'))).toBe(true);

    const ungated = files.filter(
      (f) => classifyRoute(f, fs.readFileSync(path.join(SRC, f), 'utf8')) === null
    );
    expect(ungated).toEqual(Object.keys(UNGATED).sort());
  });

  it('each refusing wrapper calls refusePreviewApiRequest, directly or through another one', () => {
    for (const [name, file] of Object.entries(REFUSING_WRAPPERS)) {
      if (name === 'refusePreviewApiRequest') continue;
      const sf = parse(file, fs.readFileSync(path.join(SRC, file), 'utf8'));
      const decl = topLevelDeclaration(sf, name);
      expect(decl, `${name} is declared in ${file}`).toBeDefined();
      const called = calleeNames(decl!);
      expect(
        Object.keys(REFUSING_WRAPPERS).some((w) => w !== name && called.has(w)),
        `${name} calls a refusing wrapper`
      ).toBe(true);
    }
  });

  it('the routes the gate was first missing on take the refusal', () => {
    for (const f of [
      'pages/api/page-data/images/[imageId].ts',
      'pages/api/v1/block-tokens/index.ts',
      'pages/api/og.tsx',
      'pages/api/run/[modelVersionId].ts',
    ])
      expect(classifyRoute(f, fs.readFileSync(path.join(SRC, f), 'utf8')), f).toBe('refusing');
  });
});
