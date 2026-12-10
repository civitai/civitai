import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  FAIL_CLOSED_RATE_LIMIT_SCOPES,
  RATE_LIMIT_FALLBACK_SCOPES,
} from '~/server/utils/rate-limit-bucket';

/**
 * LEDGER. Every router module that rate-limits a procedure must be classified, by its tRPC router
 * key, as fail-closed or fallback. The set is asserted in both directions: a new router that starts
 * rate-limiting (a new payment provider, say) fails here until someone decides which it is, and a
 * classified router that stops rate-limiting fails too, so the lists never rot into reassurance.
 * Procedures added to a fail-closed router inherit fail-closed with no further step.
 */
describe('rate-limit fail-closed ledger', () => {
  const routersDir = path.resolve(__dirname, '../../routers');
  const indexSrc = readFileSync(path.join(routersDir, 'loaders.ts'), 'utf8');
  const keyByFile = new Map<string, string>();
  for (const m of indexSrc.matchAll(/^\s+([a-zA-Z0-9]+): \(\) =>\s*import\('([^']+)'\)/gm)) {
    keyByFile.set(path.basename(m[2]), m[1]);
  }

  // A type argument (`rateLimit<T>(`) must not hide a file.
  const RATE_LIMIT_CALL = /\brateLimit\s*(<[^>(]*>)?\s*\(/;

  function rateLimitedRouterFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' ? [] : rateLimitedRouterFiles(full);
      if (!e.name.endsWith('.ts')) return [];
      return RATE_LIMIT_CALL.test(readFileSync(full, 'utf8')) ? [full] : [];
    });
  }

  it('finds a router whose only call has a type argument (positive control)', () => {
    expect(RATE_LIMIT_CALL.test('rateLimit<Input>([{ limit: 1, period: 60 }])')).toBe(true);
    expect(RATE_LIMIT_CALL.test('x.use(rateLimit(usageLimits("a.b")))')).toBe(true);
  });

  it('can see the routers it classifies (positive control)', () => {
    expect(keyByFile.get('buzz.router')).toBe('buzz');
    expect(keyByFile.size).toBeGreaterThan(50);
  });

  it('classifies every rate-limiting router exactly once', () => {
    const files = rateLimitedRouterFiles(routersDir);
    const unmapped = files.filter((f) => !keyByFile.has(path.basename(f, '.ts')));
    expect(unmapped).toEqual([]);
    const keys = new Set(files.map((f) => keyByFile.get(path.basename(f, '.ts'))));

    const closed = new Set(FAIL_CLOSED_RATE_LIMIT_SCOPES);
    const fallback = new Set(RATE_LIMIT_FALLBACK_SCOPES);
    expect([...closed].filter((k) => fallback.has(k))).toEqual([]);
    // REST callers draw from a procedure's bucket under its router key, so they classify there too.
    expect(new Set([...closed, ...fallback])).toEqual(keys);
  });

  /**
   * GUARD. A site router's limits are usage-limit registry entries (`rateLimit(usageLimits(...))`),
   * so each 429 names its id and each limit is tunable from the `usage-limits` KeyValue row. A
   * literal rule list (`rateLimit({ limit, period })`, or the bare default) fails here, also when it
   * is bound to a name in the router or in the module it imports it from. The App Platform's
   * routers move on their own project, and generation's stays as it is: named below.
   */
  const FIXED_RULES_ALLOWED = new Set(['generation.router.ts', 'app-listings.router.ts']);
  const srcRoot = path.resolve(__dirname, '../../..');

  function parse(file: string) {
    return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  }

  function resolveModule(from: string, spec: string) {
    const base = spec.startsWith('~/')
      ? path.join(srcRoot, spec.slice(2))
      : spec.startsWith('.')
      ? path.resolve(path.dirname(from), spec)
      : undefined;
    if (!base) return undefined;
    return [`${base}.ts`, path.join(base, 'index.ts')].find((f) => existsSync(f));
  }

  const unwrap = (node: ts.Expression): ts.Expression =>
    ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
      ? unwrap(node.expression)
      : node;

  /** The initializer `name` is bound to in `file`, following one named import. */
  function bindingOf(
    file: string,
    name: string,
    depth: number
  ): [string, ts.Expression] | undefined {
    const sf = parse(file);
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt))
        for (const decl of stmt.declarationList.declarations)
          if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer)
            return [file, decl.initializer];
      if (
        depth > 0 &&
        ts.isImportDeclaration(stmt) &&
        stmt.importClause?.namedBindings &&
        ts.isNamedImports(stmt.importClause.namedBindings) &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const el = stmt.importClause.namedBindings.elements.find((e) => e.name.text === name);
        if (!el) continue;
        const target = resolveModule(file, stmt.moduleSpecifier.text);
        return target ? bindingOf(target, (el.propertyName ?? el.name).text, depth - 1) : undefined;
      }
    }
    return undefined;
  }

  /** `literal`: a fixed rule list; `registry`: usage-limit entries; `unknown`: neither could be shown. */
  function classify(file: string, node: ts.Expression | undefined, depth = 4): string {
    if (!node) return 'literal';
    const expr = unwrap(node);
    if (ts.isObjectLiteralExpression(expr) || ts.isArrayLiteralExpression(expr)) return 'literal';
    if (ts.isCallExpression(expr))
      return ts.isIdentifier(expr.expression) && expr.expression.text === 'usageLimits'
        ? 'registry'
        : 'unknown';
    if (depth === 0) return 'unknown';
    if (ts.isIdentifier(expr)) {
      const bound = bindingOf(file, expr.text, 1);
      return bound ? classify(bound[0], bound[1], depth - 1) : 'unknown';
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const path: string[] = [];
      let head: ts.Expression = expr;
      while (ts.isPropertyAccessExpression(head)) {
        path.unshift(head.name.text);
        head = unwrap(head.expression);
      }
      if (!ts.isIdentifier(head)) return 'unknown';
      const bound = bindingOf(file, head.text, 1);
      if (!bound) return 'unknown';
      let value: ts.Expression = unwrap(bound[1]);
      for (const key of path) {
        if (!ts.isObjectLiteralExpression(value)) return 'unknown';
        const prop = value.properties.find(
          (p): p is ts.PropertyAssignment =>
            ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === key
        );
        if (!prop) return 'unknown';
        value = unwrap(prop.initializer);
      }
      return classify(bound[0], value, depth - 1);
    }
    return 'unknown';
  }

  /** `line: kind` for each `rateLimit(...)` call whose rules are not shown to be registry entries. */
  function fixedRuleCalls(file: string, sf = parse(file)) {
    const found: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'rateLimit'
      ) {
        const kind = classify(file, node.arguments[0]);
        if (kind !== 'registry')
          found.push(`${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${kind}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  }

  const callsIn = (code: string) =>
    fixedRuleCalls(
      path.join(routersDir, 'fixture.router.ts'),
      ts.createSourceFile('f.ts', code, ts.ScriptTarget.Latest, true)
    );

  it('finds a literal rule, inline or bound (positive control)', () => {
    expect(callsIn('x.use(rateLimit({ limit: 1, period: 60 }))')).toEqual(['1: literal']);
    expect(callsIn('x.use(rateLimit([{ limit: 1, period: 60 }]))')).toEqual(['1: literal']);
    expect(callsIn('x.use(rateLimit())')).toEqual(['1: literal']);
    // A type argument hid hidden-preferences' literal list from the old text match.
    expect(callsIn('x.use(rateLimit<T>([{ limit: 1, period: 60 }]))')).toEqual(['1: literal']);
    expect(callsIn("x.use(rateLimit(usageLimits('a.b')))")).toEqual([]);
    // A comment holding `//` inside a string must not hide the call after it.
    expect(callsIn("const u = 'https://x'; x.use(rateLimit({ limit: 1, period: 60 }))")).toEqual([
      '1: literal',
    ]);
    // A call in a comment is not a call.
    expect(callsIn('// rateLimit({ limit: 1 })\nx.use(rateLimit(usageLimits("a.b")))')).toEqual([]);
  });

  it('resolves a bound rule list through an import (positive control)', () => {
    // Real bindings: `postRateLimits` is imported from post.schema and built with usageLimits.
    const post = path.join(routersDir, 'post.router.ts');
    expect(classify(post, ts.factory.createIdentifier('postRateLimits'))).toBe('registry');
    expect(classify(post, ts.factory.createIdentifier('notBoundAnywhere'))).toBe('unknown');
  });

  it('no site router keeps a literal rule list', () => {
    const offenders = rateLimitedRouterFiles(routersDir).flatMap((file) =>
      FIXED_RULES_ALLOWED.has(path.basename(file))
        ? []
        : fixedRuleCalls(file).map((at) => `${path.relative(routersDir, file)}:${at}`)
    );
    expect(offenders).toEqual([]);
  });
});
