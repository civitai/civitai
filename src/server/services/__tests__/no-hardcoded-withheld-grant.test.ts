import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';

/**
 * 🔴 Fails when server code sets `csamReview` to anything but the caller's own grant, `false`, or a
 * value passed through. The writers take the grant as an argument, so a hard-coded `true` at an entry
 * point leaves every service test green while the withheld rule stops applying.
 */

const REPO = path.resolve(__dirname, '../../../..');
const ROOT = path.join(REPO, 'src/server');
const PAGES = path.join(REPO, 'src/pages');
const MODERATOR_APP = path.join(REPO, 'apps/moderator/src');

/** A text-scan setting of the same name, not a moderator's grant. */
const SKIP_DIRS = ['src/server/services/text-scan'];

const ALLOWED_VALUES = [
  'false',
  '!!ctx.features?.csamReports',
  'ctx.user.isModerator && !!ctx.features?.csamReports',
  '!!getFeatureFlags({ user, req }).csamReports',
  '!!getFeatureFlags({ user: ctx.actor, req: ctx.req }).csamReports',
  '!!flags.csamReports',
  'input.csamReview',
  // A token route's request schema: the moderator app forwards its moderator's grant, fail-closed.
  // WebhookEndpoint routes only: in a session or tRPC input a client would assert its own grant.
  'forwardedCsamGrantInBody',
  'forwardedCsamGrantInQuery',
];

/** The moderator app takes the grant from its own access check, never from a request. */
const MODERATOR_APP_ALLOWED_VALUES = [
  'false',
  'holdsCsamReview(locals.user)',
  'holdsCsamReview(event.locals.user)',
  'holdsCsamReview(moderator)',
  'holdsCsamReview(user)',
  'holdsCsamReview(viewer)',
  'input.csamReview',
  'String(input.csamReview)',
];

const FORWARDED_GRANT = /\bforwardedCsamGrantIn(?:Body|Query)\b/;
const FORWARDED_GRANT_HOME = 'src/server/services/moderator-withheld.service.ts';

// What may follow an allowed value: the end of the argument, the object or the statement.
const TERMINATOR = /^\s*(?:[,;)}]|$)/;

// Bare, quoted (`'csamReview':`) or computed (`['csamReview']`). A quoted key must open an entry, so a
// string value (`case 'csamReview':`, `? 'csamReview' :`) is not read as one.
const SETTING =
  /(?:\bcsamReview|(?<=(?:^|[{,(])\s*)(['"`])csamReview\1|\[\s*(['"`])csamReview\2\s*\])(?<optional>\??)\s*(?:[:=]|\|\|=|\?\?=)(?!=)\s*/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const rel = path.relative(REPO, full).split(path.sep).join('/');
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || SKIP_DIRS.includes(rel)) continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

/** The setting's value if it is not a type annotation; `null` when it is one. */
function settingValue(line: string, match: RegExpMatchArray) {
  const rest = line.slice((match.index ?? 0) + match[0].length);
  if (match.groups?.optional === '?' || /^boolean\b/.test(rest)) return null;
  return rest;
}

function isAllowedValue(rest: string, allowed = ALLOWED_VALUES) {
  return allowed.some(
    (value) => rest.startsWith(value) && TERMINATOR.test(rest.slice(value.length))
  );
}

/** Each line of `source` that sets `csamReview` to a value not in `allowed`, as `<line>: <text>`. */
function sourceSettingViolations(source: string, allowed = ALLOWED_VALUES) {
  const found: string[] = [];
  source.split('\n').forEach((line, i) => {
    for (const match of line.matchAll(SETTING)) {
      const rest = settingValue(line, match);
      if (rest !== null && !isAllowedValue(rest, allowed)) found.push(`${i + 1}: ${line.trim()}`);
    }
  });
  return found;
}

function settingViolations(files: string[], allowed: string[]) {
  return files.flatMap((file) =>
    sourceSettingViolations(readFileSync(file, 'utf8'), allowed).map(
      (found) => `${path.relative(REPO, file)}:${found}`
    )
  );
}

/**
 * A destructure binding `csamReview` by shorthand, by a rename into it or with a default, with what it
 * reads from: `{ csamReview } = req.query` or `{ isModerator: csamReview } = ctx.user` hands a value
 * nobody checked to a writer and has no `csamReview:` or `csamReview =` setting it.
 */
const SHORTHAND_DESTRUCTURE = /\{([^{}]*)\}(?:\s*:\s*\{[^{}]*\})?\s*=(?![=>])\s*([^;\n]*)/g;
const SHORTHAND = /(?:^|[{,])\s*(?:\.\.\.|[\w$]+\s*:\s*)?csamReview\s*(?:=[^,}]*)?(?:[,}]|$)/;

/** A service file that does not bind `input` itself, so `input` is its caller's argument. */
const isServiceInput = (source: string, file: string) =>
  /\.service\.ts$/.test(file) && !/\b(?:const|let|var)\s+input\b|\binput\s*=(?![=>])/.test(source);

/**
 * A default `{}` for a parameter, a service's own `input` (as `input.csamReview` is), or a token route's
 * schema parse (the forwarded-grant rule decides it). A route's `input` is its request, never allowed.
 */
function shorthandSourceAllowed(rhs: string, source: string, file: string) {
  if (/^\{\s*\}/.test(rhs)) return true;
  if (/^input\s*;?\s*$/.test(rhs)) return isServiceInput(source, file);
  return (
    /^\w+\.parse\(req\.(?:body|query)\)/.test(rhs) &&
    FORWARDED_GRANT.test(source) &&
    mayNameForwardedGrant(source)
  );
}

/** A rest binding is an object, so truthy whatever it reads from. */
const REST = /\.\.\.\s*csamReview\b/;

/** The shorthand destructures in `source` that read `csamReview` from anything else. */
function shorthandViolations(source: string, file = '') {
  const found: string[] = [];
  for (const match of source.matchAll(SHORTHAND_DESTRUCTURE)) {
    if (
      SHORTHAND.test(match[1]) &&
      (REST.test(match[1]) || !shorthandSourceAllowed(match[2].trim(), source, file))
    )
      found.push(match[0].replace(/\s+/g, ' ').trim());
  }
  return found;
}

const violations = () => {
  const files = [...walk(ROOT), ...walk(PAGES)];
  return [
    ...settingViolations(files, ALLOWED_VALUES),
    ...[...files, ...walk(MODERATOR_APP)].flatMap((file) =>
      shorthandViolations(readFileSync(file, 'utf8'), file).map(
        (found) => `${path.relative(REPO, file)}: ${found}`
      )
    ),
  ];
};

/**
 * Whether a file that names a forwarded-grant schema may: only a token route, whose default export is
 * a `WebhookEndpoint`. Named in any form (an import, a destructured or aliased binding, a namespace
 * member), so a rename cannot carry it into a session or tRPC input.
 */
function mayNameForwardedGrant(source: string) {
  return /\bexport\s+default\s+WebhookEndpoint\(/.test(source);
}

/** Whether a file other than the schemas' home names a forwarded-grant schema where it may not. */
function namesForwardedGrantWrongly(source: string) {
  return FORWARDED_GRANT.test(source) && !mayNameForwardedGrant(source);
}

function forwardedGrantViolations() {
  return [...walk(ROOT), ...walk(PAGES), ...walk(MODERATOR_APP)]
    .map((file) => [path.relative(REPO, file).split(path.sep).join('/'), file] as const)
    .filter(([rel]) => rel !== FORWARDED_GRANT_HOME)
    .filter(([, file]) => namesForwardedGrantWrongly(readFileSync(file, 'utf8')))
    .map(([rel]) => rel);
}

describe('no-hardcoded-withheld-grant', () => {
  it('sets csamReview only from the caller, to false, or passed through', () => {
    expect(violations()).toEqual([]);
  });

  it('sets csamReview in the moderator app only from its own access check, or to false', () => {
    expect(settingViolations(walk(MODERATOR_APP), MODERATOR_APP_ALLOWED_VALUES)).toEqual([]);
  });

  it('names a forwarded-grant schema only in a WebhookEndpoint route', () => {
    expect(forwardedGrantViolations()).toEqual([]);
  });

  it('scans src/pages', () => {
    expect(
      walk(PAGES).filter((file) => new RegExp(SETTING.source).test(readFileSync(file, 'utf8')))
        .length
    ).toBeGreaterThan(0);
  });

  it('scans the routes that name a forwarded-grant schema, and the moderator app', () => {
    expect(
      walk(ROOT).filter((file) => FORWARDED_GRANT.test(readFileSync(file, 'utf8'))).length
    ).toBeGreaterThan(1);
    expect(
      walk(MODERATOR_APP).filter((file) =>
        new RegExp(SETTING.source).test(readFileSync(file, 'utf8'))
      ).length
    ).toBeGreaterThan(0);
  });

  it.each([
    [
      'a tRPC procedure',
      `import { forwardedCsamGrantInBody } from 'x';\nexport const r = router({});`,
    ],
    ['an aliased import', `import { forwardedCsamGrantInQuery as grant } from 'x';`],
    ['a destructured binding', `const { forwardedCsamGrantInBody: grant } = mod;`],
    [
      'a named WebhookEndpoint',
      `export const h = WebhookEndpoint(() => forwardedCsamGrantInBody);`,
    ],
  ])('control: refuses %s', (_, source) => {
    expect(namesForwardedGrantWrongly(source)).toBe(true);
  });

  it('control: accepts a WebhookEndpoint route', () => {
    const source = `const s = z.object({ csamReview: forwardedCsamGrantInQuery });\nexport default WebhookEndpoint(async function h() {});`;
    expect(namesForwardedGrantWrongly(source)).toBe(false);
  });

  it.each([
    ['a request query', `const { ids, csamReview } = req.query;`],
    ['a request body over lines', `const {\n  ids,\n  csamReview,\n} = req.body;`],
    ['a parse outside a token route', `const { csamReview } = schema.parse(req.query);`],
    ['a spread', `const { ...csamReview } = input;`],
    ['a rename into it', `const { isModerator: csamReview } = ctx.user;`],
    ['a default', `const { csamReview = true } = req.query;`],
    ['a member of input', `const { csamReview } = input.user;`],
  ])('control: refuses a shorthand destructure from %s', (_, source) => {
    expect(shorthandViolations(source)).toHaveLength(1);
  });

  it.each([
    ['in an API route', `const { csamReview } = input;`, 'src/pages/api/x.ts'],
    [
      'bound from the request in a service',
      `const input = req.body;\nconst { csamReview } = input;`,
      'src/server/services/x.service.ts',
    ],
  ])('control: refuses a destructure from `input` %s', (_, source, file) => {
    expect(shorthandViolations(source, file)).toHaveLength(1);
  });

  it.each([
    ['a parameter default', `function f({ csamReview }: { csamReview: boolean } = {}) {}`],
    [
      'a token route parse',
      `const s = z.object({ csamReview: forwardedCsamGrantInQuery });\nconst { csamReview } = s.parse(req.query);\nexport default WebhookEndpoint(async function h() {});`,
    ],
    ['an object built from a checked value', `const csamReview = false;\nf({ csamReview });`],
  ])('control: accepts %s', (_, source) => {
    expect(shorthandViolations(source)).toEqual([]);
  });

  it("control: accepts a destructure from a service's own input", () => {
    const source = `export function f(input: I) {\n  const { ids, csamReview = false } = input;\n}`;
    expect(shorthandViolations(source, 'apps/moderator/src/lib/server/x.service.ts')).toEqual([]);
  });

  it.each(['true', 'locals.user.isModerator', "url.searchParams.get('csamReview') === 'true'"])(
    'control: refuses `%s` in the moderator app',
    (value) => {
      expect(isAllowedValue(value, MODERATOR_APP_ALLOWED_VALUES)).toBe(false);
    }
  );

  it('scans the entry points that set it', () => {
    const setter = new RegExp(SETTING.source);
    const setters = walk(ROOT).filter((file) => setter.test(readFileSync(file, 'utf8')));
    expect(setters).toContain(path.join(REPO, 'src/server/controllers/image.controller.ts'));
  });

  it.each([
    ['a quoted key', `f({ 'csamReview': true });`],
    ['a double-quoted key', `const o = { "csamReview": isModerator };`],
    ['a computed key', `const o = { ['csamReview']: true };`],
    ['a computed assignment', `opts['csamReview'] = true;`],
    ['a property assignment', `opts.csamReview = ctx.user.isModerator;`],
    ['a logical-or assignment', `opts.csamReview ||= true;`],
    ['a nullish assignment', `opts.csamReview ??= true;`],
  ])('control: refuses %s', (_, line) => {
    expect(sourceSettingViolations(line)).toHaveLength(1);
  });

  it.each([
    ['a case label', `case 'csamReview':`],
    ['a ternary', `const kind = held ? 'csamReview' : 'other';`],
    ['a quoted type member', `type T = { 'csamReview'?: boolean };`],
  ])('control: accepts %s', (_, line) => {
    expect(sourceSettingViolations(line)).toEqual([]);
  });

  it.each(['true })', '!!ctx.features?.csamReports || true', 'isModerator,', 'true'])(
    'control: refuses `%s`',
    (value) => {
      expect(isAllowedValue(value)).toBe(false);
    }
  );

  it.each(['!!ctx.features?.csamReports,', 'false }', 'input.csamReview })', 'false'])(
    'control: accepts `%s`',
    (value) => {
      expect(isAllowedValue(value)).toBe(true);
    }
  );
});
