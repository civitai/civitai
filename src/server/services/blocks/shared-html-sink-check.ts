import { SHARED_STORAGE_SCOPE_PREFIX } from '~/components/AppBlocks/sandbox';
import { bundleIsBuilt } from '~/server/services/blocks/bundle-module-graph';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';
import { HOLD_REASON_MAX } from '~/shared/constants/publish-request-holds.constants';

/**
 * App Block review: the SHARED-CONTENT HTML SINK CHECK, the pure half (the hold it places and the
 * approve gate: `shared-html-sink-check.service.ts`).
 *
 * WHY: a document in a shared collection is written by one user and read by every viewer of the
 * app, signed-out included, and its writes get no HTML filtering. Under the
 * `appBlocksSameOriginFrames` flag an unverified app that declares shared collections runs at its
 * real origin, so a stored value the app renders AS HTML could run script there, and what that
 * script writes (storage, a service worker) outlives the visit. GATE-2 in
 * `src/server/services/apps/shared-content-safety.ts` rests on this check plus text rendering.
 *
 * APPLIES to an app whose manifest declares shared storage ({@link appRendersSharedContent}).
 *
 * WHAT IT READS: the files of the version under review whose extension is a script or markup one
 * ({@link SCANNED_SOURCE_FILE}), less a skip list that depends on whether the platform BUILDS the
 * bundle ({@link sinkCheckSourcePaths}, which asks `bundleIsBuilt` in `bundle-module-graph.ts`,
 * the build pipeline's own rule: a `package.json` at the bundle root):
 *   - BUILT: the submitted files are source, and what is served is the build's output. Skipped
 *     ({@link SKIPPED_PATH_BUILT}): any path under a directory named `node_modules`, `.git`,
 *     `dist`, `build` or `coverage` (at any depth), under `__tests__`, and any `*.test.*`,
 *     `*.spec.*` or `.d.ts` file. A framework's own HTML handling (React's
 *     `dangerouslySetInnerHTML` support, Lit's template creation) lives in dependencies the build
 *     installs, so it is never read.
 *   - AS SHIPPED (no root `package.json`): the files are served as submitted, so a file under
 *     `dist/`, `build/` or a nested `node_modules/` is code that runs in the frame. Only `.git/` is
 *     skipped ({@link SKIPPED_PATH_AS_SHIPPED}). A ROOT `node_modules/` is read too, though the
 *     build pipeline removes it before serving today: that step lives outside this repository and
 *     nothing here pins it, so the check does not rest on it (failing closed). Tests
 *     (`__tests__/`, `*.test.*`, `*.spec.*`) are served like any other file, so they are read. A
 *     `.d.ts` is read too, failing closed: its name does not stop a page loading it with a
 *     `<script src>`, and whether it then runs depends on the content type the static server
 *     sends, which this check does not decide; a declarations-only file that spells a sink costs
 *     one override. So framework or library code the app vendors (a copy of React DOM) can be a
 *     finding; the moderator reads it and overrides the hold with a reason when no shared value
 *     reaches it. That is the intended trade.
 *
 * WHAT IT FINDS: each place the code passes a value into an HTML sink ({@link HTML_SINK_KINDS}).
 * An assignment-shaped sink (`innerHTML`, `outerHTML`, `srcdoc`, the `__html` of
 * `dangerouslySetInnerHTML`) whose whole value is ONE string literal with no `${` is not a
 * finding: no data reaches it. Every call-shaped sink is a finding whatever its arguments, with
 * one exception: a `parseFromString(` call whose first MIME-type-shaped string literal (within
 * its first 500 argument characters) is not an HTML one (`'application/xml'`, `'text/xml'`; the
 * HTML ones are `text/html`, `application/xhtml+xml` and `image/svg+xml`) is not a finding. A
 * computed MIME type is.
 *
 * KNOWN LIMITS (deterministic pattern matching, not a proof). Not found:
 *   - a sink reached by a computed name (`el['inner' + 'HTML']`), through `eval`, or set without an
 *     assignment (`Object.assign(el, { innerHTML })`, render-function props `{ innerHTML: x }`);
 *   - library HTML helpers not listed above (jQuery `.html(x)` / `$(html)`);
 *   - script run WITHOUT an HTML sink: a `javascript:` URL in an `href`, an event-handler
 *     attribute set from data (`setAttribute('onclick', x)`), a `blob:`/`data:` HTML frame;
 *   - in a BUILT bundle, any file its skip list skips, even one the app's own code imports (for
 *     example a component under a directory named `build`);
 *   - in a BUILT bundle, prebuilt files COMMITTED under `dist/` or `build/`: when that directory
 *     is the build's output and the build leaves them in place they are served, and this check
 *     skips them;
 *   - in either kind, script in a file whose extension is not a script or markup one (a `.txt`
 *     loaded by a `<script src>`), and anything under `.git/`.
 * A sink spelled in a comment IS a finding. The moderator still reads the version's code.
 */

/** The `placed_by_label` of this check's review hold (placed by the system user). */
export const SHARED_HTML_SINK_HOLD_LABEL = 'Shared-content HTML sink check';

/** The clear reason recorded when a later version of the app lifts an earlier version's hold. */
export const SHARED_HTML_SINK_HOLD_CLEAR_REASON =
  'A later version of this app was submitted; the shared-content HTML sink check ran on it.';

export const HTML_SINK_KINDS = [
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'document.write',
  'document.writeln',
  'dangerouslySetInnerHTML',
  'v-html',
  'x-html',
  '{@html}',
  'createContextualFragment',
  'parseFromString',
  'srcdoc',
  'setHTMLUnsafe',
  'parseHTMLUnsafe',
  'unsafeHTML',
] as const;
export type HtmlSinkKind = (typeof HTML_SINK_KINDS)[number];

export type HtmlSinkFinding = { path: string; line: number; sink: HtmlSinkKind };

/** Script and markup sources (`[cm]?[jt]sx?`, MDX, Vue, Svelte, Astro, HTML). Case-insensitive. */
const SCANNED_SOURCE_FILE = /\.(?:[cm]?[jt]sx?|mdx|vue|svelte|astro|html?)$/i;

/**
 * This check's skip list for a BUILT bundle: dependencies, build output and tests, which are not
 * what the platform serves (it serves the build's output). Its own (not shared with any other
 * scanner), so a change made for another purpose cannot widen what this gate does not read.
 */
export const SKIPPED_PATH_BUILT =
  /(?:^|\/)(?:node_modules|\.git|dist|build|coverage|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/i;

/** This check's skip list for an AS-SHIPPED bundle: every served file is read; only `.git/` is not. */
export const SKIPPED_PATH_AS_SHIPPED = /(?:^|\/)\.git\//i;

/** Whether the platform builds the bundle (`bundleIsBuilt`), which decides the skip list. */
export type SinkCheckBundle = { built: boolean };

/** True when the check reads this path of a bundle that is (or is not) built. */
export function isScannedSourcePath(path: string, { built }: SinkCheckBundle): boolean {
  const skipped = built ? SKIPPED_PATH_BUILT : SKIPPED_PATH_AS_SHIPPED;
  return SCANNED_SOURCE_FILE.test(path) && !skipped.test(path);
}

/**
 * From EVERY file path of a bundle (the root `package.json` that makes it built is not itself a
 * scanned file, so this must see the unfiltered list): whether it is built, and the paths the
 * check reads.
 */
export function sinkCheckSourcePaths(
  paths: Iterable<string>
): SinkCheckBundle & { paths: string[] } {
  const all = Array.from(paths);
  const bundle = { built: bundleIsBuilt(all) };
  return { ...bundle, paths: all.filter((path) => isScannedSourcePath(path, bundle)) };
}

/**
 * True when the manifest declares shared storage: a collection with `visibility: 'shared'`, an
 * import (it can read another app's shared collection; the source app's manifest is not read, so
 * every import counts), or an `apps:storage:shared:*` scope. A `storage` value that does not parse
 * counts as shared: what it declares cannot be read.
 */
export function appRendersSharedContent(manifest: unknown): boolean {
  const parsed = parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON);
  if (parsed.declared && parsed.errors.length > 0) return true;
  for (const collection of parsed.collections.values())
    if (collection.visibility === 'shared') return true;
  if (parsed.imports.size > 0) return true;
  const scopes =
    manifest && typeof manifest === 'object' ? (manifest as { scopes?: unknown }).scopes : null;
  return (
    Array.isArray(scopes) &&
    scopes.some((s) => typeof s === 'string' && s.startsWith(SHARED_STORAGE_SCOPE_PREFIX))
  );
}

const QUOTES = new Set(["'", '"', '`']);
/** After a string literal, one of these continues the expression (`'<b>' + name`). */
const CONTINUATION = /[+\-*/%.[(?|&^<=`]/;
const WHITESPACE = /\s/;

function skipWhitespace(text: string, i: number): number {
  while (i < text.length && WHITESPACE.test(text[i])) i++;
  return i;
}

/**
 * True when the value starting at `start` is ONE string literal and nothing else: quoted with
 * `'`, `"` or a backtick, holding no `${` (in any quote: a quoted attribute inside a template
 * literal is interpolated), and not continued by an operator. A `'` or `"` literal cannot cross a
 * line.
 */
function isLiteralValue(text: string, start: number): boolean {
  let i = skipWhitespace(text, start);
  const quote = text[i];
  if (!QUOTES.has(quote)) return false;
  for (i++; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '$' && text[i + 1] === '{') return false;
    if (c === quote) break;
    if (quote !== '`' && (c === '\n' || c === '\r')) return false;
  }
  if (i >= text.length) return false;
  const next = skipWhitespace(text, i + 1);
  if (next >= text.length) return true;
  if (text[next] === '/' && text[next + 1] === '>') return true;
  return !CONTINUATION.test(text[next]);
}

/** A Vue binding (`:innerHTML="expr"`, `v-bind:srcdoc="expr"`): its quoted value is an expression. */
function isBinding(text: string, nameStart: number): boolean {
  return text[nameStart - 1] === ':';
}

type Rule = {
  sink: HtmlSinkKind;
  re: RegExp;
  /** Assignment-shaped: the match ends where the value starts; a literal-only value is not a finding. */
  literalAllowed?: boolean;
};

const assignment = (name: string) =>
  // `name =`, `name +=`, `['name'] =`; never `==` / `===`. `\b` keeps `getinnerHTML` out.
  new RegExp(`(?:\\b${name}\\b|\\[\\s*(['"\`])${name}\\1\\s*\\])\\s*\\+?=(?!=)`, 'g');
// `name(` and the optional call `name?.(`.
const call = (name: string) => new RegExp(`\\b${name}\\s*(?:\\?\\.\\s*)?\\(`, 'g');

const RULES: readonly Rule[] = [
  { sink: 'innerHTML', re: assignment('innerHTML'), literalAllowed: true },
  { sink: 'outerHTML', re: assignment('outerHTML'), literalAllowed: true },
  {
    sink: 'srcdoc',
    re: new RegExp(assignment('srcdoc').source, 'gi'),
    literalAllowed: true,
  },
  { sink: 'srcdoc', re: /\bsetAttribute\s*\(\s*(['"`])srcdoc\1/gi },
  { sink: 'insertAdjacentHTML', re: call('insertAdjacentHTML') },
  // Two kinds: `write\s*\(` cannot match `writeln(`.
  // `document`, an iframe's `contentDocument`, a node's `ownerDocument`.
  { sink: 'document.write', re: /\b(?:document|contentDocument|ownerDocument)\s*\.\s*write\s*\(/g },
  {
    sink: 'document.writeln',
    re: /\b(?:document|contentDocument|ownerDocument)\s*\.\s*writeln\s*\(/g,
  },
  { sink: 'v-html', re: /\bv-html\s*=/g },
  // Alpine.js.
  { sink: 'x-html', re: /\bx-html\s*=/g },
  { sink: '{@html}', re: /\{\s*@html\b/g },
  { sink: 'createContextualFragment', re: call('createContextualFragment') },
  { sink: 'setHTMLUnsafe', re: call('setHTMLUnsafe') },
  { sink: 'parseHTMLUnsafe', re: call('parseHTMLUnsafe') },
  { sink: 'unsafeHTML', re: call('unsafeHTML') },
];

const DANGEROUSLY = /\bdangerouslySetInnerHTML\b/g;
/**
 * The opening of an inline `__html` value right after the prop name: JSX `={{ __html:` or a
 * props object's `: { __html:`. Sticky, so a later, unrelated `__html` is never read as this one's.
 */
const INLINE_HTML_KEY = /\s*(?:=\s*\{|:)\s*\{\s*(['"]?)__html\1\s*:/y;

const PARSE_FROM_STRING = /\bparseFromString\s*\(/g;
/** The longest `parseFromString(` argument list read for its MIME type literal. */
const PARSE_ARGS_MAX = 500;
const MIME_LITERAL = /(['"`])([a-z]+\/[a-z0-9.+-]+)\1/i;
/** The `DOMParser` types whose documents carry HTML elements (scripts, event-handler attributes). */
const HTML_MIME_TYPES = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml']);

/**
 * The argument text of a call whose `(` ends at `from`: up to its matching `)` (parentheses
 * counted, strings not parsed), at most {@link PARSE_ARGS_MAX} characters.
 */
function callArguments(text: string, from: number): string {
  let depth = 1;
  const end = Math.min(text.length, from + PARSE_ARGS_MAX);
  for (let i = from; i < end; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(from, i);
  }
  return text.slice(from, end);
}

/** The 1-based line of each index, by binary search over the line starts. */
function lineIndex(text: string): (index: number) => number {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** The HTML sinks one file's text passes a value into, in source order. */
export function findHtmlSinksInText(path: string, text: string): HtmlSinkFinding[] {
  const hits: { index: number; sink: HtmlSinkKind }[] = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(text); m; m = rule.re.exec(text)) {
      if (rule.literalAllowed && !isBinding(text, m.index)) {
        if (isLiteralValue(text, m.index + m[0].length)) continue;
      }
      hits.push({ index: m.index, sink: rule.sink });
    }
  }
  DANGEROUSLY.lastIndex = 0;
  for (let m = DANGEROUSLY.exec(text); m; m = DANGEROUSLY.exec(text)) {
    // `{ __html: '<b>static</b>' }` is not a finding; a computed `__html`, a shorthand
    // `{ __html }` or a whole object passed in (`dangerouslySetInnerHTML={props}`) is.
    INLINE_HTML_KEY.lastIndex = m.index + m[0].length;
    const key = INLINE_HTML_KEY.exec(text);
    if (key && isLiteralValue(text, key.index + key[0].length)) continue;
    hits.push({ index: m.index, sink: 'dangerouslySetInnerHTML' });
  }
  PARSE_FROM_STRING.lastIndex = 0;
  for (let m = PARSE_FROM_STRING.exec(text); m; m = PARSE_FROM_STRING.exec(text)) {
    const mime = MIME_LITERAL.exec(callArguments(text, m.index + m[0].length));
    // A literal non-HTML type (`'application/xml'`) is not a sink; a computed type may be HTML.
    if (mime && !HTML_MIME_TYPES.has(mime[2].toLowerCase())) continue;
    hits.push({ index: m.index, sink: 'parseFromString' });
  }
  if (!hits.length) return [];
  const lineOf = lineIndex(text);
  return hits
    .sort((a, b) => a.index - b.index)
    .map(({ index, sink }) => ({ path, line: lineOf(index), sink }));
}

/**
 * Every HTML sink in the version's scanned source ({@link isScannedSourcePath} for this bundle;
 * other paths are ignored), by path then line.
 */
export function findHtmlSinks(
  files: Iterable<{ path: string; text: string }>,
  bundle: SinkCheckBundle
): HtmlSinkFinding[] {
  const out: HtmlSinkFinding[] = [];
  for (const { path, text } of files) {
    if (!isScannedSourcePath(path, bundle)) continue;
    out.push(...findHtmlSinksInText(path, text));
  }
  return out.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));
}

/** How many findings the hold's reason names; the rest are counted. */
export const HOLD_REASON_MAX_FINDINGS = 10;
const MAX_PATH_CHARS = 120;

const REASON_TAIL =
  '. Documents in shared storage are written by other users, and the app can run at its own ' +
  'origin, so a value rendered as HTML could run script there. Render shared values as text. ' +
  'Override only with a reason saying why none of these sinks can receive shared content. A ' +
  'later version of this app that declares shared storage is checked again and replaces this hold';

/** The hold's reason: what was found, where, and what lifts it. Never longer than a hold allows. */
export function sharedHtmlSinkHoldReason(findings: readonly HtmlSinkFinding[]): string {
  const named = findings.slice(0, HOLD_REASON_MAX_FINDINGS).map(({ path, line, sink }) => {
    const p = path.length > MAX_PATH_CHARS ? `…${path.slice(-(MAX_PATH_CHARS - 1))}` : path;
    return `${sink} at ${p}:${line}`;
  });
  const more = findings.length - named.length;
  const head =
    'This app declares shared storage and its own code passes a value into an HTML sink: ' +
    named.join('; ') +
    (more > 0 ? `; and ${more} more` : '');
  const reason = head + REASON_TAIL;
  return reason.length <= HOLD_REASON_MAX ? reason : `${reason.slice(0, HOLD_REASON_MAX - 1)}…`;
}
