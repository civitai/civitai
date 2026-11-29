import { EXCLUDED_PATH } from './theme-evidence';

/**
 * App Assistant's NATIVE DIALOG CHECK, the pure half (the runner reads the open app's files:
 * `apps/assistant-runner/src/app-assistant/native-dialogs.ts`; the gate refuses report_ready and
 * submit_for_review on a finding: `nativeDialogs` in `gate.ts`).
 *
 * WHY: an App Block frame is sandboxed without `allow-modals` (an unverified app does not get it),
 * so the browser skips `window.confirm`, `alert`, `prompt` and `print` and they return at once:
 * `confirm` returns false and `prompt` null. An app that asks for Buzz approval with
 * `window.confirm` reads every answer as "declined" and silently does nothing.
 *
 * WHAT IT READS: the app's script and markup files (`NATIVE_DIALOG_SOURCE_FILE`), less the theme
 * scan's skip list (`EXCLUDED_PATH`: dependencies, build output, tests, `*.test.*`, `*.spec.*`,
 * `.d.ts`, scratch, the template's `src/dev`). In a markup file only its `<script>` blocks and its
 * `on…=` event-handler attributes are read.
 *
 * WHAT IT FINDS, in code with comments and string/template text blanked out:
 *   - `window.`, `globalThis.` or `self.` (also with `?.`) followed by `confirm`, `alert`, `prompt`,
 *     `print` or `showModalDialog` and `(`;
 *   - a bare `confirm(`, `alert(` or `prompt(` that is not a member call (`foo.confirm(`), not a
 *     definition (`function confirm(`, a method `confirm() {`, a signature `confirm(): boolean`),
 *     in a file that does not itself declare or import that name (`const { confirm } = useX()`,
 *     `import { confirm } from …`): one that does, its own `confirm` is called, not the global's.
 * KNOWN LIMITS (pattern matching, not a proof): a computed name (`window['confirm']`), an alias
 * (`const ask = window.confirm`), a parameter named `confirm` shadowing the global (a finding), a
 * bare call spelled with a space before its `(` (JSX text reads that way), a regex literal holding
 * a quote (can blank code after it on that line), and a Vue/Svelte template
 * expression outside `<script>` are not decided.
 */

/** The dialogs found through `window.`, `globalThis.` or `self.`. */
export const NATIVE_DIALOG_CALLS = [
  'confirm',
  'alert',
  'prompt',
  'print',
  'showModalDialog',
] as const;
/** The dialogs found as a bare call: `print` and `showModalDialog` are common names of an app's own. */
export const BARE_NATIVE_DIALOG_CALLS = ['confirm', 'alert', 'prompt'] as const;

export type NativeDialogCall = (typeof NATIVE_DIALOG_CALLS)[number];

export interface NativeDialogFinding {
  /** The file's path, as the read named it. */
  path: string;
  /** 1-based. */
  line: number;
  /** As written: `window.confirm`, `confirm`. */
  call: string;
}

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/i;
const MARKUP_FILE = /\.(?:html?|vue|svelte)$/i;
/** The files the check reads, before `EXCLUDED_PATH`. */
export const NATIVE_DIALOG_SOURCE_FILE = /\.(?:[cm]?[jt]sx?|html?|vue|svelte)$/i;

const QUALIFIED = new RegExp(
  `\\b(window|globalThis|self)\\s*(?:\\?\\.|\\.)\\s*(${NATIVE_DIALOG_CALLS.join('|')})\\s*\\(`,
  'g'
);
// No space before the `(`: formatted code never has one, and JSX text ("please confirm (once)") does.
const BARE = new RegExp(`\\b(${BARE_NATIVE_DIALOG_CALLS.join('|')})\\(`, 'g');

/**
 * `code` with every comment and every string's (and template literal's) text replaced by spaces,
 * newlines kept, so an index in the result is the same index (and line) in `code`. A template's
 * `${…}` expressions are kept as code. Not a full tokenizer: a regex literal is read as code.
 */
export function blankCommentsAndStrings(code: string): string {
  const out = code.split('');
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  // Brace depth of each open `${`, innermost last: its `}` returns to the template's text.
  const templates: number[] = [];
  let depth = 0;
  let i = 0;
  const n = code.length;
  /** Reads template text from `i` to its closing backtick or a `${`; blanks the text. */
  const templateText = () => {
    const start = i;
    while (i < n) {
      const c = code[i];
      if (c === '\\') i += 2;
      else if (c === '`') {
        blank(start, i);
        i++;
        return;
      } else if (c === '$' && code[i + 1] === '{') {
        blank(start, i);
        i += 2;
        templates.push(depth);
        depth++;
        return;
      } else i++;
    }
    blank(start, n);
  };
  while (i < n) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      const stop = end < 0 ? n : end;
      blank(i, stop);
      i = stop;
    } else if (c === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && code[j] !== c && code[j] !== '\n') j += code[j] === '\\' ? 2 : 1;
      blank(i + 1, Math.min(j, n));
      i = j + 1;
    } else if (c === '`') {
      i++;
      templateText();
    } else if (c === '{') {
      depth++;
      i++;
    } else if (c === '}') {
      depth--;
      i++;
      if (templates.length && depth === templates[templates.length - 1]) {
        templates.pop();
        templateText();
      }
    } else i++;
  }
  return out.join('');
}

/** Whether `code` (blanked) declares or imports `name` itself. */
function declaresLocally(code: string, name: string): boolean {
  const id = `(?<![\\w$.])${name}(?![\\w$])`;
  return [
    new RegExp(`\\bfunction\\s*\\*?\\s*${name}\\s*\\(`),
    new RegExp(`\\b(?:const|let|var|class)\\s+${name}(?![\\w$])`),
    // A destructuring declaration: `const { confirm } = useConfirm()`, `const [a, confirm] = …`.
    new RegExp(`\\b(?:const|let|var)\\s*[{[][^=;()]*${id}[^=;()]*[}\\]]\\s*=`),
    // An import: `import confirm from '…'`, `import { confirm }`, `import { a as confirm }`. The
    // clause holds no quote or paren, so it never runs on into code (`Array.from(`).
    new RegExp(`\\bimport\\s+(?:type\\s+)?[^'"\`;()]*${id}[^'"\`;()]*\\bfrom\\s*['"]`),
  ].some((re) => re.test(code));
}

/** The index just past the `)` that closes the `(` at `open`, or -1. */
function closingParen(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

const previousChar = (code: string, at: number) => {
  let i = at - 1;
  while (i >= 0 && /\s/.test(code[i]!)) i--;
  return i < 0 ? '' : code[i]!;
};
const nextChar = (code: string, at: number) => {
  let i = at;
  while (i < code.length && /\s/.test(code[i]!)) i++;
  return i < code.length ? code[i]! : '';
};
const previousWord = (code: string, at: number) =>
  /([\w$]+)\s*\*?\s*$/.exec(code.slice(Math.max(0, at - 40), at))?.[1] ?? '';

/** The native dialog calls in `code` (script, blanked by `blankCommentsAndStrings`), as `index`. */
function callsInBlanked(code: string): { index: number; call: string }[] {
  const found: { index: number; call: string }[] = [];
  for (const match of code.matchAll(QUALIFIED))
    found.push({ index: match.index, call: `${match[1]}.${match[2]}` });
  const local = new Map<string, boolean>();
  for (const match of code.matchAll(BARE)) {
    const name = match[1]!;
    const at = match.index;
    if (at > 0 && /[\w$]/.test(code[at - 1]!)) continue;
    const before = previousChar(code, at);
    // A member call (`foo.confirm(`, `foo?.confirm(`) or a qualified one, already found.
    if (before === '.') continue;
    if (previousWord(code, at) === 'function') continue;
    const close = closingParen(code, at + match[0].length - 1);
    const after = close < 0 ? '' : nextChar(code, close);
    // A method definition (`confirm() {`), or a signature (`confirm(): boolean`) outside a ternary.
    if (after === '{' || (after === ':' && before !== '?')) continue;
    if (!local.has(name)) local.set(name, declaresLocally(code, name));
    if (local.get(name)) continue;
    found.push({ index: at, call: name });
  }
  return found.sort((a, b) => a.index - b.index);
}

const lineAt = (text: string, index: number) => {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
};

/** `text` with everything but a markup file's `<script>` contents and `on…=` handler values blanked. */
function markupCode(text: string): string {
  const out = text.replace(/[^\n]/g, ' ').split('');
  const keep = (from: number, to: number) => {
    for (let k = from; k < to; k++) out[k] = text[k]!;
  };
  for (const m of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const start = m.index + m[0].indexOf('>') + 1;
    keep(start, start + m[1]!.length);
  }
  // A handler's value is code: `onclick="return confirm('Sure?')"`. Its quotes stay blanked.
  for (const m of text.matchAll(/\son[a-z]+\s*=\s*(["'])([\s\S]*?)\1/gi)) {
    const start = m.index + m[0].length - 1 - m[2]!.length;
    keep(start, start + m[2]!.length);
  }
  return out.join('');
}

/** The native dialog calls in one file; none for a file the check does not read. */
export function nativeDialogCallsIn(path: string, text: string): NativeDialogFinding[] {
  if (!NATIVE_DIALOG_SOURCE_FILE.test(path) || EXCLUDED_PATH.test(path)) return [];
  const code = SCRIPT_FILE.test(path)
    ? blankCommentsAndStrings(text)
    : MARKUP_FILE.test(path)
    ? blankCommentsAndStrings(markupCode(text))
    : '';
  return callsInBlanked(code).map(({ index, call }) => ({
    path,
    line: lineAt(text, index),
    call,
  }));
}

/** The native dialog calls in the app's files (path → text), in path then line order. */
export function nativeDialogFindings(files: ReadonlyMap<string, string>): NativeDialogFinding[] {
  return [...files.keys()]
    .sort()
    .flatMap((path) => nativeDialogCallsIn(path, files.get(path) ?? ''));
}

/** The most findings a refusal names; the rest are counted. */
export const NATIVE_DIALOG_REFUSAL_MAX = 10;

/** What report_ready and submit_for_review are refused with while the app calls a native dialog. */
export function nativeDialogRefusal(
  findings: readonly NativeDialogFinding[],
  tool: string
): string {
  const named = findings
    .slice(0, NATIVE_DIALOG_REFUSAL_MAX)
    .map(({ path, line, call }) => `${path}:${line} (${call})`);
  const more =
    findings.length > NATIVE_DIALOG_REFUSAL_MAX
      ? ` and ${findings.length - NATIVE_DIALOG_REFUSAL_MAX} more`
      : '';
  return `Not ready yet. The app calls a native browser dialog at ${named.join(
    ', '
  )}${more}. Native dialogs (confirm, alert, prompt, print) are blocked in an App Block frame and return immediately (confirm returns false, prompt null), so the app would act as if the user said no. Replace each with in-app UI: for a Buzz spend, an inline confirm button beside the action that shows the quoted price; for a notice, a status message near the action. If one is a function of the app's own, rename it. Then run the preview check, the tests and the typecheck again, and call ${tool} again.`;
}
