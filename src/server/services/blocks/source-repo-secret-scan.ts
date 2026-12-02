/**
 * The secret scan an app's source passes before it is published (`app-source-publish.service`).
 * Pure: it reads the text of commit diffs and returns findings.
 *
 * What it looks at, per commit: every file path the diff names (a file added, changed, renamed or
 * deleted) and every line the diff adds. Run over every commit the published commit reaches, that
 * is every line its history ever added, so every line of the published files too.
 *
 * What it flags:
 *   - a path the fork seed would leave out as a secret (`forkSeedExclusionReason`: `env`, `key`,
 *     `credentials`), except an env template (`.env.example` and the like) and a `.pub` key;
 *   - an added line matching one of {@link SECRET_PATTERNS}: private keys and the token formats of
 *     common providers, and a URL carrying a password.
 *
 * ⚠ A DENYLIST, NOT A GUARANTEE: a credential in a shape none of the patterns knows (a bare
 * password, a provider not listed, a key split across lines, an encoded value) is not found, and a
 * binary file's content is not read.
 */

import { forkSeedExclusionReason } from '~/server/services/blocks/fork-seed-exclusions';

export type SecretFinding = {
  commit: string;
  path: string;
  /** A rule id: `path:<reason>` or a {@link SECRET_PATTERNS} id. Never the matched text. */
  rule: string;
};

/** Token shapes whose presence in an added line refuses the publish. */
export const SECRET_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'private-key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/ },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { id: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { id: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { id: 'slack-webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/]{20,}/ },
  {
    id: 'discord-webhook',
    re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{20,}/,
  },
  { id: 'stripe-secret-key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/ },
  { id: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{8,}T3BlbkFJ[A-Za-z0-9_-]{8,}/ },
  { id: 'anthropic-key', re: /\bsk-ant-[a-z]+\d{2}-[A-Za-z0-9_-]{40,}/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: 'huggingface-token', re: /\bhf_[A-Za-z0-9]{34,}\b/ },
  // `scheme://user:password@host`, unless the password is a placeholder (`${…}`, `<…>`, `{…}`).
  {
    id: 'url-password',
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/'"`]+:(?![$<{*])[^\s@/'"`]{3,}@[\w.-]+/i,
  },
];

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

/** A diff header path (`a/x`, `b/x`, `"b/x"`), without its prefix; `null` for `/dev/null`. */
function headerPath(raw: string): string | null {
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (value === '/dev/null') return null;
  return value.replace(/^[ab]\//, '');
}

/** The findings in one commit's diff, at most one per (path, rule). */
export function scanCommitDiff(commit: string, diff: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();
  const add = (path: string, rule: string) => {
    const key = `${path}\0${rule}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ commit, path, rule });
  };
  const checkPath = (path: string | null) => {
    if (!path) return;
    const rule = secretPathRule(path);
    if (rule) add(path, rule);
  };

  let path = '';
  // Between a `diff --git` line and its first hunk: only there is `+++ x` a header, not an added
  // line that starts with `++`.
  let inHeader = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      // `diff --git a/<p> b/<p>`: the `+++`/`rename to` lines below name the path precisely; this
      // covers a mode-only change, which has neither.
      const m = / "?b\/(.*)$/.exec(line);
      path = m ? m[1].replace(/"$/, '') : '';
      checkPath(path);
      inHeader = true;
      continue;
    }
    if (inHeader) {
      if (line.startsWith('@@')) inHeader = false;
      else if (line.startsWith('+++ ')) {
        path = headerPath(line.slice(4)) ?? path;
        checkPath(path);
      } else if (line.startsWith('--- ')) checkPath(headerPath(line.slice(4)));
      else if (line.startsWith('rename from ') || line.startsWith('rename to ')) {
        const renamed = line.replace(/^rename (?:from|to) /, '');
        checkPath(renamed);
        if (line.startsWith('rename to ')) path = renamed;
      }
      continue;
    }
    if (!line.startsWith('+')) continue;
    const added = line.slice(1);
    for (const { id, re } of SECRET_PATTERNS) if (re.test(added)) add(path, id);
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
  return `The source was not made public: its history may hold secrets. Found ${
    findings.length
  } possible secret${findings.length === 1 ? '' : 's'}: ${shown.join('; ')}${
    more > 0 ? `; and ${more} more` : ''
  }. Remove them from every commit of the repository's history (and rotate any real credential), then try again.`;
}
