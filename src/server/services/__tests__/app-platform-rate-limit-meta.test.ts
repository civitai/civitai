import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Every server 429 carries the house `rateLimit` meta: the App Platform's, and the site's.
 *
 * THE POPULATIONS are every non-test source file under `APP_PLATFORM_PATHS` (the App Platform),
 * and every other one under `SITE_SERVER_PATHS` (the site). In those files an AST walk finds every
 * place that SPELLS a rate-limited refusal: the number `429` or the string `'TOO_MANY_REQUESTS'`.
 * A comment or a string that merely contains those characters is not such a node, so neither
 * counts.
 *
 * THE RULE, PER SPELLING: it is not an emission (a comparison `=== 429`, a `case`, a type, or a
 * field of the refusal recorder's own call); or it is METERED — the 429 and its meta are built in
 * ONE expression: the spelling is a property of an object literal, or an argument of a call, and
 * a sibling property or argument holds the meta (a call of one of the population's meta builders,
 * or a property named `rateLimit`), or it is the `429` of `res.status(429).json(…)` whose body
 * holds the meta; or it is a reviewed exemption in the population's ledger with its reason.
 * Anything else fails, naming the file, the function and the spelling. Also failing: a call of
 * `throwRateLimitError`, which throws a 429 with no meta; in the App Platform, a call of a helper
 * that builds a meta with no `id`/`kind` (`ID_LESS_BUILDERS`); and a `withInFlightLimit` call
 * whose options carry no `refusalMeta`.
 *
 * WHAT IT CANNOT SEE: a 429 whose status or code arrives in a variable from outside these files
 * (a shared helper that throws its own bare TOO_MANY_REQUESTS, or a status forwarded from
 * upstream), meta on an error's `cause`, whether a `rateLimit` property holds a meta at all (it
 * reads the name, not the type), a helper imported under another name, and whether a meta's id
 * or retry time is right. The behavioural suites pin the meta per surface.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/** The App Platform: every file whose path starts with one of these. */
export const APP_PLATFORM_PATHS = [
  'src/server/routers/blocks.router.ts',
  'src/server/routers/app-',
  'src/server/routers/apps',
  'src/server/routers/block-image-',
  'src/server/routers/remix-app.router.ts',
  'src/server/services/blocks/',
  'src/server/services/apps/',
  'src/server/services/app-',
  'src/server/services/block-',
  'src/server/utils/block-',
  'src/server/utils/blocks-',
  'src/server/utils/app-',
  'src/server/utils/apps-',
  'src/server/utils/shared-storage-rate-limit.ts',
  'src/server/middleware/block-scope.middleware.ts',
  'src/pages/api/v1/blocks/',
  'src/pages/api/v1/block-tokens/',
  'src/pages/api/v1/apps/',
  'src/pages/api/v1/catalog/',
  'src/pages/api/blocks/',
  'src/pages/api/apps/',
  'src/pages/api/internal/blocks/',
  'src/pages/api/internal/app-',
];

/** The site: every server file outside the App Platform. Client code only reads a 429. */
export const SITE_SERVER_PATHS = ['src/server/', 'src/pages/api/'];

/** The App Platform's helper module: it is where the meta and the 429 are put together. */
const HELPER_MODULE = 'src/server/utils/app-rate-limit.ts';

/** A function that calls one of these builds the refusal's meta. */
const META_BUILDERS = new Set([
  'appRateLimitMeta',
  'throwAppRateLimited',
  'sendAppRateLimited',
  'appRateLimitBody',
  'rateLimitedTrpcError',
  'throwRateLimited',
]);

/** Build a meta with no `id` or `kind`; an App Platform refusal uses `appRateLimitMeta`. */
const ID_LESS_BUILDERS = new Set(['rateLimitMetaFor']);

/** A site refusal may carry an id-less meta: not every site limit is a registry entry. */
const SITE_META_BUILDERS = new Set([
  ...META_BUILDERS,
  'rateLimitMetaFor',
  'rateLimitMetaUntil',
  'usageLimitMeta',
  'counterRefusalMeta',
  'sendRestRateLimited',
]);

/** Throw a 429 with no meta. */
const BANNED_CALLS = new Set(['throwRateLimitError']);

/** The refusal recorder: a `status: 429` among its arguments is a metric field, not a reply. */
const RECORDERS = new Set([
  'recordAppBlockRateLimitRefusal',
  'recordBlockClaimsRateLimitRefusal',
  'recordBridgeRateLimitRefusal',
]);

export type Rules = { metaBuilders: ReadonlySet<string>; idLessBuilders: ReadonlySet<string> };
const APP_RULES: Rules = { metaBuilders: META_BUILDERS, idLessBuilders: ID_LESS_BUILDERS };
const SITE_RULES: Rules = { metaBuilders: SITE_META_BUILDERS, idLessBuilders: new Set() };

/**
 * Reviewed spellings that are not a 429 without meta, keyed `file :: function :: spelling`, each
 * with HOW MANY such spellings that function holds. The count is part of the exemption: a second
 * bare 429 added beside an exempt one (in the same function, or at a module's top level) moves the
 * count, so it fails rather than hiding under the first one's reason.
 * Closing condition for each: the PR that removes the spelling (the entry then fails as stale).
 */
type Ledger = Readonly<Record<string, { count: number; reason: string }>>;
const EXEMPT: Ledger = {
  'src/server/services/apps/doc-store-api.ts :: <module> :: 429': {
    count: 1,
    reason:
      "The document store's code-to-status table. `sendError` attaches the meta to every `rate_limited` reply (pinned by the doc-store REST tests).",
  },
  'src/server/services/blocks/dev-tunnel-access.service.ts :: <module> :: 429': {
    count: 1,
    reason:
      "The dev-tunnel refusal code-to-status table. A TOO_MANY_REQUESTS refusal's type requires its meta, which `devTunnelRefusalAnswer` sends.",
  },
  'src/server/services/blocks/pass-through-quote-failure.ts :: <module> :: 429': {
    count: 2,
    reason:
      "Classifies an UPSTREAM provider's status (which failures are the viewer's); it never answers one.",
  },
  'src/server/services/blocks/rate-limit-refusal.service.ts :: recordBridgeRateLimitRefusal :: 429':
    {
      count: 1,
      reason:
        'The refusal recorder: the status it logs when a caller names none (a parameter default).',
    },
  'src/pages/api/v1/blocks/images.ts :: handler :: 429': {
    count: 1,
    reason:
      "A paging bound, not a rate limit: a page past 1000 items is refused whatever the wait, mirroring the public images endpoint's status. No retry can succeed, so it names no retry time.",
  },
};

const TABLE = 'A status or code table, not an emission.';
/**
 * A 429 that has no honest retry time yet. Each entry's closing condition is the follow-up task's:
 * it carries a meta with a stated, measured retry time, or it is reclassified with a reason.
 */
const DEFERRED = 'Deferred: no honest retry time yet (follow-up task).';

/** The site's ledger, as `EXEMPT` is the App Platform's. */
const SITE_EXEMPT: Ledger = {
  'src/pages/api/orchestrator/getConsumerBlobUploadUrl.ts :: presignErrorStatus :: 429': {
    count: 1,
    reason: TABLE,
  },
  'src/server/http/nowpayments/nowpayments.caller.ts :: <module> :: 429': {
    count: 1,
    reason: TABLE,
  },
  'src/server/logging/client.ts :: <module> :: TOO_MANY_REQUESTS': { count: 1, reason: TABLE },
  'src/server/meilisearch/client.ts :: <module> :: 429': { count: 1, reason: TABLE },
  'src/server/prom/feed-go-forwarder.metrics.ts :: <module> :: 429': { count: 1, reason: TABLE },
  'src/server/registry-adapter/registrations.ts :: <module> :: 429': { count: 1, reason: TABLE },
  'src/server/services/orchestrator/training/training.orch.ts :: <module> :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: TABLE,
  },
  'src/server/services/csam-original-image.ts :: <module> :: 429': { count: 1, reason: TABLE },
  'src/server/services/download-link/download-link.service.ts :: <module> :: 429': {
    count: 1,
    reason: TABLE,
  },
  'src/server/trpc/feed-go-forwarder.ts :: <module> :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: TABLE,
  },
  'src/server/utils/rest-error-envelope.ts :: <module> :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: TABLE,
  },
  'src/server/registry-adapter/registrations.ts :: register :: 429': {
    count: 1,
    reason: "Maps an upstream registry's 429 to its own error; it answers no viewer.",
  },
  'src/pages/api/v1/verify.ts :: handler :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: 'Reads a thrown error code to pick a status; the refusal it maps carries its own meta.',
  },
  'src/server/takedown-requests/case-route.ts :: handler :: 429': {
    count: 1,
    reason: 'Forwards a status already chosen; a no-meta fallback, not a limit of its own.',
  },
  'src/pages/api/webhooks/feature-pages-author-erase.ts :: handler :: 429': {
    count: 1,
    reason: "A webhook reply to the sender's retry machinery, not to a viewer.",
  },
  'src/server/services/download-link/download-link.service.ts :: mintDownloadLinks :: 429': {
    count: 1,
    reason: 'Reads the status of a refusal that already carries its meta.',
  },
  'src/pages/api/download/models/[modelVersionId].ts :: downloadModel :: 429': {
    count: 1,
    reason: 'The browser branch answers an HTML page, which has no JSON body to carry the meta.',
  },
  'src/pages/api/testing/eventloop-stall.ts :: buildHandler :: 429': {
    count: 1,
    reason: 'A test-only endpoint.',
  },
  'src/server/utils/ssr-loop-guard.server.ts :: sendTooManyRequests :: 429': {
    count: 1,
    reason: 'An HTML page reply, with Retry-After; no JSON body to carry the meta.',
  },
  'src/server/routers/post-intent.router.ts :: toTrpcError :: TOO_MANY_REQUESTS': {
    count: 1,
    reason:
      "Its meta rides on the error's `cause`, which this walk cannot see; it reaches clients.",
  },
  'src/server/utils/errorHandling.ts :: throwRateLimitError :: TOO_MANY_REQUESTS': {
    count: 1,
    reason:
      'The meta-less helper itself; each call of it is flagged and ledgered at its call site.',
  },
  'src/server/utils/in-flight-limit.ts :: withInFlightLimit :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: 'The fallback for a caller with no `refusalMeta`, which is flagged at its call site.',
  },
  'src/server/utils/rate-limit-bucket.ts :: refuseWith :: TOO_MANY_REQUESTS': {
    count: 1,
    reason:
      'Sent only when the binding rule has no retry time (a limit-0 gate); otherwise it sends the meta.',
  },
  'src/server/utils/rate-limit-bucket.ts :: claimRateLimitAttempt :: TOO_MANY_REQUESTS': {
    count: 1,
    reason:
      '`refuseWith` always throws for a refused claim first; this line only satisfies the type checker.',
  },
  'src/server/utils/rate-limit-error.ts :: throwUpstreamRateLimited :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: 'An upstream 429 that named no Retry-After: no retry time would be true.',
  },
  'src/server/services/orchestrator/queue-limits.ts :: assertCanGenerate :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/utils/request-bulkhead.ts :: withBulkheadSlotOrBusy :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/services/feature-pages.service.ts :: postToSigner :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/services/creator-program.service.ts :: bankBuzz :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/services/crucible.service.ts :: submitEntry :: TOO_MANY_REQUESTS': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/middleware.trpc.ts :: inFlightLimit :: withInFlightLimit without refusalMeta': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/controllers/training.controller.ts :: moderateTrainingData :: throwRateLimitError': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/services/creator-mystery-pack-approve.service.ts :: applyBoxRevision :: throwRateLimitError':
    { count: 1, reason: DEFERRED },
  'src/server/services/mystery-box.service.ts :: opened :: throwRateLimitError': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/services/orchestrator/workflows.ts :: queryWorkflows :: throwRateLimitError': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/services/orchestrator/workflows.ts :: getWorkflow :: throwRateLimitError': {
    count: 1,
    reason: DEFERRED,
  },
  'src/server/services/orchestrator/workflows.ts :: throwOrchestratorFailure :: throwRateLimitError':
    { count: 1, reason: DEFERRED },
  'src/server/services/shop-purchase-charge.ts :: claimUnderItemHolderLock :: throwRateLimitError':
    {
      count: 1,
      reason: DEFERRED,
    },
  'src/server/services/training.service.ts :: toOrchestratorError :: throwRateLimitError': {
    count: 1,
    reason: DEFERRED,
  },
};

type Population = 'app' | 'site';

/** Which population a repo path is in, or `null` when neither walks it. */
export function populationOf(rel: string): Population | null {
  if (!/\.(ts|tsx)$/.test(rel) || /\.(test|spec)\.tsx?$/.test(rel)) return null;
  if (rel.split('/').includes('__tests__')) return null;
  if (APP_PLATFORM_PATHS.some((p) => rel.startsWith(p)))
    return rel === HELPER_MODULE ? null : 'app';
  if (SITE_SERVER_PATHS.some((p) => rel.startsWith(p))) return 'site';
  return null;
}

function populationFiles(): Record<Population, string[]> {
  const out: Record<Population, string[]> = { app: [], site: [] };
  const walkDir = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        walkDir(rel);
      } else {
        const population = populationOf(rel);
        if (population) out[population].push(rel);
      }
    }
  };
  walkDir('src');
  out.app.sort();
  out.site.sort();
  return out;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void) {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

function calleeName(call: ts.CallExpression): string | null {
  const t = call.expression;
  if (ts.isIdentifier(t)) return t.text;
  if (ts.isPropertyAccessExpression(t)) return t.name.text;
  return null;
}

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n);

function enclosingFunction(n: ts.Node): ts.FunctionLikeDeclaration | null {
  for (let p = n.parent; p; p = p.parent) if (isFunctionLike(p)) return p;
  return null;
}

/** The function's own name, its variable's, or its property's; `<module>` at the top level. */
function functionName(fn: ts.FunctionLikeDeclaration | null): string {
  if (!fn) return '<module>';
  for (let n: ts.Node | undefined = fn; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name)
      return n.name.getText();
    if (ts.isFunctionExpression(n) && n.name) return n.name.text;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text;
    if (ts.isPropertyAssignment(n)) return n.name.getText();
  }
  return '<anonymous>';
}

/** Whether `node` holds a meta: a meta builder's call, or a `rateLimit` property. */
function holdsMeta(node: ts.Node, rules: Rules): boolean {
  let found = false;
  walk(node, (n) => {
    if (found) return;
    if (ts.isCallExpression(n) && rules.metaBuilders.has(calleeName(n) ?? '')) found = true;
    if (ts.isShorthandPropertyAssignment(n) && n.name.text === 'rateLimit') found = true;
    // A `rateLimit` property only holds a meta when its value can be one: `undefined`, `null` and
    // `void …` cannot.
    if (
      ts.isPropertyAssignment(n) &&
      n.name.getText() === 'rateLimit' &&
      !(ts.isIdentifier(n.initializer) && n.initializer.text === 'undefined') &&
      n.initializer.kind !== ts.SyntaxKind.NullKeyword &&
      !ts.isVoidExpression(n.initializer)
    )
      found = true;
  });
  return found;
}

/** The `.json(…)`/`.send(…)` call chained on `status`, the call whose only argument is `429`. */
function chainedBody(status: ts.CallExpression): ts.CallExpression | null {
  if (!ts.isPropertyAccessExpression(status.expression) || calleeName(status) !== 'status')
    return null;
  const access = status.parent;
  if (!ts.isPropertyAccessExpression(access) || access.expression !== status) return null;
  if (access.name.text !== 'json' && access.name.text !== 'send') return null;
  const body = access.parent;
  return ts.isCallExpression(body) && body.expression === access ? body : null;
}

/** Whether the spelling's own object literal, argument list or reply body holds its meta. */
function isMetered(node: ts.Node, rules: Rules): boolean {
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent) && parent.initializer === node) {
    const object = parent.parent;
    return (
      ts.isObjectLiteralExpression(object) &&
      object.properties.some((p) => p !== parent && holdsMeta(p, rules))
    );
  }
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments) {
    const args = parent.arguments;
    if (!args.includes(node as ts.Expression)) return false;
    if (args.some((a) => a !== node && holdsMeta(a, rules))) return true;
    const body = ts.isCallExpression(parent) ? chainedBody(parent) : null;
    return !!body && body.arguments.some((a) => holdsMeta(a, rules));
  }
  return false;
}

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

/** A spelling that reads or types a 429 rather than answering one. */
function isNotAnEmission(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind)) return true;
  if (ts.isCaseClause(parent) && parent.expression === node) return true;
  for (let p: ts.Node | undefined = parent; p; p = p.parent) {
    if (ts.isTypeNode(p)) return true;
    if (ts.isCallExpression(p) && RECORDERS.has(calleeName(p) ?? '')) return true;
    if (isFunctionLike(p) || ts.isSourceFile(p)) break;
  }
  return false;
}

/**
 * A file whose text matches none of these spells nothing the walk flags, so it is not parsed.
 * Built from the same names the walk checks, so the two cannot drift apart.
 */
export function prefilterFor(rules: Rules): RegExp {
  return new RegExp(
    ['429', 'TOO_MANY_REQUESTS', 'withInFlightLimit', ...BANNED_CALLS, ...rules.idLessBuilders]
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|')
  );
}
const PREFILTER = new Map([APP_RULES, SITE_RULES].map((r) => [r, prefilterFor(r)]));

export type Violation = { file: string; fn: string; what: string; line: number };

/** Every unmetered 429 spelling, meta-less refusal helper and meta-less in-flight limit in a file. */
export function classifyFile(file: string, text: string, rules: Rules = APP_RULES): Violation[] {
  if (!PREFILTER.get(rules)!.test(text)) return [];
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const out: Violation[] = [];
  const at = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  walk(source, (n) => {
    const spelling =
      ts.isNumericLiteral(n) && n.text === '429'
        ? '429'
        : ts.isStringLiteralLike(n) && n.text === 'TOO_MANY_REQUESTS'
        ? 'TOO_MANY_REQUESTS'
        : null;
    if (spelling) {
      if (isNotAnEmission(n) || isMetered(n, rules)) return;
      out.push({ file, fn: functionName(enclosingFunction(n)), what: spelling, line: at(n) });
      return;
    }
    if (!ts.isCallExpression(n)) return;
    const name = calleeName(n) ?? '';
    if (rules.idLessBuilders.has(name) || BANNED_CALLS.has(name)) {
      out.push({ file, fn: functionName(enclosingFunction(n)), what: name, line: at(n) });
    }
    if (name === 'withInFlightLimit') {
      const options = n.arguments[0];
      const hasMeta =
        !!options &&
        ts.isObjectLiteralExpression(options) &&
        options.properties.some(
          (p) =>
            (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
            p.name.getText() === 'refusalMeta'
        );
      if (!hasMeta) {
        out.push({
          file,
          fn: functionName(enclosingFunction(n)),
          what: 'withInFlightLimit without refusalMeta',
          line: at(n),
        });
      }
    }
  });
  return out;
}

/** A file classified by the rules of the population its path is in; nothing outside both. */
export function classifyPath(file: string, text: string): Violation[] {
  const population = populationOf(file);
  if (!population) return [];
  return classifyFile(file, text, population === 'app' ? APP_RULES : SITE_RULES);
}

const keyOf = (v: Violation) => `${v.file} :: ${v.fn} :: ${v.what}`;

const FILES = populationFiles();
/** Each file is read and parsed once per run; a real-tree control reparses only the file it edits. */
const BY_FILE = new Map(
  [...FILES.app, ...FILES.site].map((f) => [f, classifyPath(f, read(f))] as const)
);

function allViolations(
  population: Population,
  override?: { file: string; text: string }
): Violation[] {
  return FILES[population].flatMap((f) =>
    override && override.file === f ? classifyPath(f, override.text) : BY_FILE.get(f)!
  );
}

function expectLedgerMatches(violations: Violation[], ledger: Ledger) {
  const unexempt = violations
    .filter((v) => !(keyOf(v) in ledger))
    .map((v) => `${keyOf(v)} (line ${v.line})`);
  expect(unexempt).toEqual([]);
  const counts: Record<string, number> = {};
  for (const v of violations) counts[keyOf(v)] = (counts[keyOf(v)] ?? 0) + 1;
  expect(counts).toEqual(
    Object.fromEntries(Object.entries(ledger).map(([key, { count }]) => [key, count]))
  );
}

describe('the App Platform population', () => {
  it('MAGNITUDE CONTROL — the walk reads the files it claims to cover', () => {
    expect(FILES.app.length).toBeGreaterThan(300);
    for (const f of [
      'src/server/routers/blocks.router.ts',
      'src/server/routers/app-listings.router.ts',
      'src/pages/api/v1/block-tokens/index.ts',
      'src/pages/api/v1/blocks/tip.ts',
      'src/pages/api/v1/blocks/goods/purchase.ts',
      'src/server/services/apps/doc-store-api.ts',
      'src/server/services/blocks/app-fork-start.service.ts',
    ]) {
      expect(FILES.app, f).toContain(f);
    }
  });

  it('every path prefix still names a file (a prefix that outlived its files fails)', () => {
    for (const prefix of APP_PLATFORM_PATHS) {
      expect(
        FILES.app.some((f) => f.startsWith(prefix)),
        prefix
      ).toBe(true);
    }
  });
});

describe('the site population', () => {
  it('MAGNITUDE CONTROL — the walk reads the server files it claims to cover', () => {
    // 3,102 on 2026-12-30: the floor catches a lost subtree, not only a lost root.
    expect(FILES.site.length).toBeGreaterThan(2800);
    for (const f of [
      'src/pages/api/search/token.ts',
      'src/pages/api/v1/image-upload/relay.ts',
      'src/server/services/image-search-upload.service.ts',
      'src/server/services/orchestrator/workflows.ts',
      'src/server/routers/user.router.ts',
      'src/server/trpc/caller-rate-limit.ts',
      'src/server/utils/rate-limit-bucket.ts',
    ]) {
      expect(FILES.site, f).toContain(f);
    }
    for (const f of [HELPER_MODULE, ...FILES.app]) {
      expect(FILES.site, f).not.toContain(f);
    }
  });
});

describe('every server 429 carries the rateLimit meta', () => {
  it('App Platform: nothing spells a 429 without the meta except what EXEMPT names (and every one of those exists)', () => {
    expectLedgerMatches(allViolations('app'), EXEMPT);
  });

  it('site: nothing spells a 429 without the meta except what SITE_EXEMPT names (and every one of those exists)', () => {
    expectLedgerMatches(allViolations('site'), SITE_EXEMPT);
  });
});

describe('the classifier can go red', () => {
  const FIXTURE = 'src/server/routers/fixture.router.ts';
  const verdict = (body: string) => classifyFile(FIXTURE, body).map((v) => v.what);
  const SITE_SERVICE = 'src/server/services/fixture.service.ts';
  const SITE_ROUTE = 'src/pages/api/fixture.ts';
  const siteVerdict = (file: string, body: string) => classifyPath(file, body).map((v) => v.what);

  const RAW_THROW = `function refuse() {
    throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'slow down' });
  }`;
  const RAW_STATUS = `const handler = (res) => {
    res.setHeader('Retry-After', '5');
    res.status(429).json({ error: 'Rate limit exceeded' });
  };`;

  it('POSITIVE CONTROL — a bare TOO_MANY_REQUESTS throw is caught', () => {
    expect(verdict(RAW_THROW)).toEqual(['TOO_MANY_REQUESTS']);
  });

  it('POSITIVE CONTROL — a bare REST 429 is caught', () => {
    expect(verdict(RAW_STATUS)).toEqual(['429']);
  });

  it('POSITIVE CONTROL — a meta with no id, and an in-flight limit with no meta, are caught', () => {
    expect(
      verdict(`async function a(rl) { throwRateLimited(rateLimitMetaFor(rl.retryAfterSeconds), 'x'); }
        async function b(user) { return withInFlightLimit({ ...POOL, userId: user.id }, run); }`)
    ).toEqual(['rateLimitMetaFor', 'withInFlightLimit without refusalMeta']);
  });

  it('POSITIVE CONTROL — a file whose only fault is an id-less meta is still parsed', () => {
    expect(verdict(`const meta = rateLimitMetaFor(5);`)).toEqual(['rateLimitMetaFor']);
  });

  it('NEGATIVE CONTROL — the same refusals through the helpers, and reads of a 429, pass', () => {
    expect(
      verdict(`function refuse(rate) {
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }
      function send(res, rate) {
        const meta = appRateLimitMeta('apps.tip-rate', rate.retryAfterSeconds);
        return { status: 429, body: appRateLimitBody(meta, 'Too many tips') };
      }
      function read(err) {
        if (err.status === 429) return true;
        switch (err.code) { case 'TOO_MANY_REQUESTS': return true; }
        recordBridgeRateLimitRefusal('p', 'catalog', claims, 5, 429);
      }
      type Code = 'TOO_MANY_REQUESTS';
      async function b(user) {
        return withInFlightLimit({ ...POOL, userId: user.id, refusalMeta: () => meta }, run);
      }`)
    ).toEqual([]);
  });

  it('POSITIVE CONTROL — a meta built elsewhere in the function does not meter a bare 429', () => {
    expect(
      verdict(`function handler(res, rate) {
        sendAppRateLimited(res, appRateLimitMeta('apps.catalog', rate.retryAfterSeconds), 'x');
        res.status(429).json({ error: 'too many pages' });
      }`)
    ).toEqual(['429']);
  });

  it('POSITIVE CONTROL — a `rateLimit` sibling that holds no value does not meter a 429', () => {
    expect(
      verdict(`function refuse(message) {
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message, cause: { rateLimit: undefined } });
      }`)
    ).toEqual(['TOO_MANY_REQUESTS']);
  });

  it('POSITIVE CONTROL ON THE REAL TREE — a second bare 429 beside an exempt one fails', () => {
    const file = 'src/pages/api/v1/blocks/images.ts';
    const text = read(file);
    const site =
      /sendAppRateLimited\(\s*res,\s*appRateLimitMeta\('apps\.catalog', rateLimit\.retryAfterSeconds\),\s*'Rate limit exceeded, please retry shortly\.'\s*\);/;
    expect(site.test(text), 'images.ts no longer refuses the way this control expects').toBe(true);
    const reverted = text.replace(
      site,
      `res.status(429).json({ error: 'Rate limit exceeded, please retry shortly.' });`
    );
    const n = allViolations('app', { file, text: reverted }).filter(
      (v) => keyOf(v) === `${file} :: handler :: 429`
    ).length;
    expect(n).toBe(2);
    expect(n).not.toBe(EXEMPT[`${file} :: handler :: 429`].count);
  });

  it('NEGATIVE CONTROL — a comment or a string containing the characters is not a spelling', () => {
    expect(
      verdict(`// throw new TRPCError({ code: 'TOO_MANY_REQUESTS' }) answers 429
        const note = 'a 429 TOO_MANY_REQUESTS here';`)
    ).toEqual([]);
  });

  it('POSITIVE CONTROL ON THE REAL TREE — reverting one bridge refusal to a bare throw fails', () => {
    const file = 'src/server/routers/blocks.router.ts';
    const text = read(file);
    const site =
      /recordBridgeRateLimitRefusal\('getImagesByIds', 'catalog', claims, rate\.retryAfterSeconds\);\s*throwAppRateLimited\('apps\.catalog', rate\.retryAfterSeconds\);/;
    expect(site.test(text), 'getImagesByIds no longer refuses the way this control expects').toBe(
      true
    );
    const reverted = text.replace(
      site,
      `recordBridgeRateLimitRefusal('getImagesByIds', 'catalog', claims, rate.retryAfterSeconds);
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Rate limit exceeded' });`
    );
    const keys = allViolations('app', { file, text: reverted }).map(keyOf);
    expect(keys).toContain(`${file} :: getImagesByIds :: TOO_MANY_REQUESTS`);
  });

  it('POSITIVE CONTROL — a bare site throw and a bare site REST 429 are caught at site paths', () => {
    expect(siteVerdict(SITE_SERVICE, RAW_THROW)).toEqual(['TOO_MANY_REQUESTS']);
    expect(siteVerdict(SITE_ROUTE, RAW_STATUS)).toEqual(['429']);
  });

  it('NEGATIVE CONTROL — client code is in neither population', () => {
    expect(siteVerdict('src/components/Fixture/fixture.ts', RAW_THROW)).toEqual([]);
  });

  it('POSITIVE CONTROL — throwRateLimitError, and a chained 429 whose body has no meta, are caught at a site path', () => {
    expect(
      siteVerdict(
        SITE_SERVICE,
        `function a() { throwRateLimitError('slow down'); }
        function b(res) { return res.status(429).json({ error: 'busy', rateLimit: undefined }); }`
      )
    ).toEqual(['throwRateLimitError', '429']);
  });

  it('NEGATIVE CONTROL — a site refusal with an id-less meta, and a chained 429 whose body holds one, pass', () => {
    expect(
      siteVerdict(
        SITE_ROUTE,
        `function a(rl) { throwRateLimited(rateLimitMetaFor(rl.retryAfterSeconds), 'x'); }
        function b(res, rl) {
          return res.status(429).json({ error: 'busy', rateLimit: rateLimitMetaFor(rl.retryAfterSeconds) });
        }
        function c(res, meta) { return res.status(429).send({ error: 'busy', rateLimit: meta }); }`
      )
    ).toEqual([]);
  });

  it('PREFILTER CONTROL — every spelling the walk flags gets a file parsed', () => {
    for (const [rules, sample] of [
      [APP_RULES, RAW_THROW],
      [APP_RULES, RAW_STATUS],
      [APP_RULES, `const meta = rateLimitMetaFor(5);`],
      [SITE_RULES, `throwRateLimitError('x');`],
      [SITE_RULES, `return withInFlightLimit({ ...POOL }, run);`],
    ] as const) {
      expect(PREFILTER.get(rules)!.test(sample), sample).toBe(true);
    }
  });

  it('POSITIVE CONTROL ON THE REAL TREE — dropping the search token refusal’s meta fails', () => {
    const file = 'src/pages/api/search/token.ts';
    const text = read(file);
    const site = /\n\s*rateLimit: rateLimitMetaFor\(rateLimit\.retryAfterSeconds\),/;
    expect(site.test(text), 'token.ts no longer refuses the way this control expects').toBe(true);
    const keys = allViolations('site', { file, text: text.replace(site, '') }).map(keyOf);
    expect(keys).toContain(`${file} :: handler :: 429`);
  });
});
