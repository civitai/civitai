/**
 * The secret scan an app's source passes before it is published (`app-source-publish.service`):
 * {@link scanFiles} reads files and returns findings.
 *
 * Publishing scans exactly what the source view serves: every file of the published commit, its
 * path and its whole content, binary or not (read as Latin-1 text, so a NUL byte hides nothing).
 * History is not served, so it is not scanned.
 *
 * What it flags:
 *   - a path the fork seed would leave out as a secret (`forkSeedExclusionReason`: `env`, `key`,
 *     `credentials`), except an env template (`.env.example` and the like) and a `.pub` key;
 *   - a line containing a match for one of {@link SECRET_PATTERNS}: private keys, the token
 *     formats of common providers, and a URL carrying a password. A line longer than
 *     {@link SCAN_WINDOW} characters (minified code) is scanned in windows of that length that
 *     overlap by {@link SCAN_OVERLAP}, so every match shorter than the overlap is still found.
 *
 * Every pattern's quantifiers are bounded and each runs only on a window holding its literal hint,
 * so the scan is linear in the size of the files; it yields to the event loop between files and
 * after every {@link SCAN_YIELD_CHARS} characters of one.
 *
 * ⚠ A DENYLIST, NOT A GUARANTEE: a credential in a shape none of the patterns knows (a bare
 * password, a provider not listed, a key split across lines, an encoded or compressed value) is
 * not found.
 */

import { forkSeedExclusionReason } from '~/server/services/blocks/fork-seed-exclusions';

export type SecretFinding = {
  commit: string;
  path: string;
  /** A rule id: `path:<reason>` or a {@link SECRET_PATTERNS} id. Never the matched text. */
  rule: string;
};

/**
 * Token shapes whose presence in a file refuses the publish. `hints`: literals one of which every
 * match contains; a window holding none of them is not run through `re`.
 */
export const SECRET_PATTERNS: ReadonlyArray<{ id: string; hints: string[]; re: RegExp }> = [
  {
    id: 'private-key',
    hints: ['PRIVATE KEY'],
    re: /-----BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----/,
  },
  {
    id: 'aws-access-key',
    hints: ['AKIA', 'ASIA', 'ABIA', 'ACCA'],
    re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/,
  },
  {
    id: 'github-token',
    hints: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'],
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/,
  },
  { id: 'gitlab-token', hints: ['glpat-'], re: /\bglpat-[A-Za-z0-9_-]{20,255}/ },
  { id: 'slack-token', hints: ['xox'], re: /\bxox[abposr]-[A-Za-z0-9-]{10,255}/ },
  {
    id: 'slack-webhook',
    hints: ['hooks.slack.com'],
    re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/]{20,255}/,
  },
  {
    id: 'discord-webhook',
    hints: ['/api/webhooks/'],
    re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d{1,30}\/[A-Za-z0-9_-]{20,255}/,
  },
  { id: 'stripe-secret-key', hints: ['_live_'], re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,255}/ },
  {
    id: 'openai-key',
    hints: ['T3BlbkFJ'],
    re: /\bsk-[A-Za-z0-9_-]{8,200}T3BlbkFJ[A-Za-z0-9_-]{8,200}/,
  },
  {
    id: 'anthropic-key',
    hints: ['sk-ant-'],
    re: /\bsk-ant-[a-z]{1,20}\d{2}-[A-Za-z0-9_-]{40,255}/,
  },
  { id: 'google-api-key', hints: ['AIza'], re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'npm-token', hints: ['npm_'], re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: 'huggingface-token', hints: ['hf_'], re: /\bhf_[A-Za-z0-9]{34,255}\b/ },
  // `scheme://user:password@host`, unless the password is a placeholder (`${…}`, `<…>`, `{…}`).
  {
    id: 'url-password',
    hints: ['://'],
    re: /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:@/'"`]{1,256}:(?![$<{*])[^\s@/'"`]{3,256}@[\w.-]{1,256}/i,
  },
];

/** The longest stretch of one line a pattern is run on at a time. */
export const SCAN_WINDOW = 4096;
/** How far consecutive windows of a long line overlap: longer than any match the patterns find. */
export const SCAN_OVERLAP = 1024;

const SECRET_PATH_REASONS = new Set(['env', 'key', 'credentials']);
const ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist|defaults)$/i;

/** Why `path` refuses the publish (`path:<reason>`), or `null`. */
export function secretPathRule(path: string): string | null {
  const reason = forkSeedExclusionReason(path);
  if (!reason || !SECRET_PATH_REASONS.has(reason)) return null;
  const base = path.split('/').pop() ?? '';
  if (reason === 'env' && ENV_TEMPLATE_RE.test(base)) return null;
  if (reason === 'key' && base.endsWith('.pub')) return null;
  return `path:${reason}`;
}

/** `line` as the windows it is scanned in: itself, or overlapping slices of a long line. */
function* windowsOf(line: string): Generator<string> {
  if (line.length <= SCAN_WINDOW) {
    yield line;
    return;
  }
  for (let start = 0; ; start += SCAN_WINDOW - SCAN_OVERLAP) {
    yield line.slice(start, start + SCAN_WINDOW);
    if (start + SCAN_WINDOW >= line.length) return;
  }
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** How much of a file is scanned between yields to the event loop, in characters. */
export const SCAN_YIELD_CHARS = 1024 * 1024;

/**
 * The ids of the patterns found anywhere in `content`, read as Latin-1 a chunk of about
 * {@link SCAN_YIELD_CHARS} characters at a time, yielding to the event loop between chunks. A chunk
 * ends at a line break when one is near; otherwise it cuts the line and the next chunk starts
 * {@link SCAN_OVERLAP} characters back.
 */
async function patternsIn(content: Buffer): Promise<Set<string>> {
  const found = new Set<string>();
  let since = 0;
  for (let start = 0; start < content.length; ) {
    let end = Math.min(content.length, start + SCAN_YIELD_CHARS);
    let next = end;
    if (end < content.length) {
      const nl = content.indexOf(0x0a, end);
      if (nl !== -1 && nl - end < SCAN_WINDOW) next = end = nl + 1;
      // Cut inside a long line: the next chunk starts SCAN_OVERLAP back, so a match spanning the
      // cut is whole in one of them.
      else next = end - SCAN_OVERLAP;
    }
    for (const line of content.toString('latin1', start, end).split('\n'))
      for (const window of windowsOf(line))
        for (const { id, hints, re } of SECRET_PATTERNS) {
          if (found.has(id) || !hints.some((h) => window.includes(h))) continue;
          if (re.test(window)) found.add(id);
        }
    since += end - start;
    start = next;
    if (since >= SCAN_YIELD_CHARS) {
      since = 0;
      await yieldToEventLoop();
    }
  }
  return found;
}

/**
 * The findings in the files of commit `commit`, at most one per (path, rule), in file then pattern
 * order. Yields to the event loop between files and inside a large one, so a large source does
 * not stall the server.
 */
export async function scanFiles(
  commit: string,
  files: ReadonlyArray<{ path: string; content: Buffer }>
): Promise<SecretFinding[]> {
  const findings: SecretFinding[] = [];
  for (const file of files) {
    const pathRule = secretPathRule(file.path);
    if (pathRule) findings.push({ commit, path: file.path, rule: pathRule });
    const found = await patternsIn(file.content);
    for (const { id } of SECRET_PATTERNS)
      if (found.has(id)) findings.push({ commit, path: file.path, rule: id });
    await yieldToEventLoop();
  }
  return findings;
}

/** How many findings a refusal message names; the rest are counted. */
export const SECRET_FINDINGS_SHOWN = 10;

/** The refusal a user (and App Assistant) reads when the scan finds something. Names no secret. */
export function secretScanRefusalMessage(findings: readonly SecretFinding[]): string {
  const shown = findings
    .slice(0, SECRET_FINDINGS_SHOWN)
    .map((f) => `${f.path || '(unknown file)'} in commit ${f.commit.slice(0, 10)} (${f.rule})`);
  const more = findings.length - shown.length;
  return `The source was not made public: its files may hold secrets. Found ${
    findings.length
  } possible secret${findings.length === 1 ? '' : 's'}: ${shown.join('; ')}${
    more > 0 ? `; and ${more} more` : ''
  }. Remove them from the app's files (and rotate any real credential), then publish again.`;
}
