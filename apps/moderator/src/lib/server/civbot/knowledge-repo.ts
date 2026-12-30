import { createPrivateKey, type KeyObject } from 'node:crypto';
import { SignJWT } from 'jose';
import { env } from '$env/dynamic/private';
import { logToAxiom } from '../axiom';
import { createCache } from '../cache';

/**
 * The knowledge repo on GitHub. Credentials are read at request time, and a deployment without them
 * renders "not configured". Every save is a live edit: the store has no staging branch. Nothing GitHub
 * answers, nor the app JWT or any token, leaves this module except as the fixed messages below.
 */

const API = 'https://api.github.com';
const BRANCH = 'main';
const TIMEOUT_MS = 15_000;
const MAX_CONCURRENT = 10;

export const NOT_CONFIGURED = 'The knowledge repo is not configured on this deployment.';
const UNAVAILABLE = 'GitHub did not answer as expected. Nothing was changed; try again.';
/** A write GitHub never confirmed: a commit can land after the request gave up, or behind a 5xx. */
const UNCONFIRMED =
  "GitHub didn't confirm the save, but it may have landed. Reload to check before trying again.";
export const CHANGED_SINCE_OPENED =
  'This file changed since you opened it. Reload to see the current version, then make your change again.';

type AppAuth = { kind: 'app'; appId: string; privateKey: string; installationId: string };
type TokenAuth = { kind: 'token'; token: string };

export type RepoConfig = { repo: string; auth: AppAuth | TokenAuth };

/**
 * The repo and how to reach it: a GitHub App installed on that repo alone, or, where none is set up, a
 * token that can write to it (a fine-grained token, or a developer's own locally). The App wins when both
 * are set.
 */
export function knowledgeRepoConfig(): RepoConfig | null {
  const repo = env.CIVBOT_KNOWLEDGE_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  const appId = env.CIVBOT_KNOWLEDGE_GITHUB_APP_ID;
  const privateKey = env.CIVBOT_KNOWLEDGE_GITHUB_APP_PRIVATE_KEY;
  const installationId = env.CIVBOT_KNOWLEDGE_GITHUB_INSTALLATION_ID;
  if (appId && privateKey && installationId)
    return { repo, auth: { kind: 'app', appId, privateKey, installationId } };
  const token = env.CIVBOT_KNOWLEDGE_GITHUB_TOKEN;
  return token ? { repo, auth: { kind: 'token', token } } : null;
}

/** A failure whose message is safe to show a moderator. */
export class KnowledgeRepoError extends Error {}

let signingKey: { pem: string; key: KeyObject } | null = null;
let installationToken: { installationId: string; token: string; expiresAt: number } | null = null;

function appKey(pem: string): KeyObject {
  if (signingKey?.pem !== pem) {
    // GitHub issues PKCS#1 keys, which jose's importPKCS8 refuses; Node reads either. Env files often
    // carry the newlines escaped.
    signingKey = { pem, key: createPrivateKey(pem.replace(/\\n/g, '\n')) };
  }
  return signingKey.key;
}

function logGitHub(message: string, details: Record<string, unknown>) {
  void logToAxiom({ name: 'civbot-knowledge-repo', type: 'error', message, details });
}

async function token(config: RepoConfig): Promise<string> {
  if (config.auth.kind === 'token') return config.auth.token;
  const app = config.auth;
  const now = Date.now();
  if (
    installationToken?.installationId === app.installationId &&
    installationToken.expiresAt - 5 * 60_000 > now
  )
    return installationToken.token;

  const seconds = Math.floor(now / 1000);
  // iat a minute back absorbs clock drift; GitHub refuses an exp more than 10 minutes out.
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt(seconds - 60)
    .setExpirationTime(seconds + 9 * 60)
    .setIssuer(app.appId)
    .sign(appKey(app.privateKey));
  const response = await fetch(`${API}/app/installations/${app.installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${jwt}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    logGitHub('installation token exchange failed', {
      status: response.status,
      body: (await response.text()).slice(0, 500),
    });
    throw new KnowledgeRepoError(UNAVAILABLE);
  }
  const body = (await response.json()) as { token: string; expires_at: string };
  installationToken = {
    installationId: app.installationId,
    token: body.token,
    expiresAt: Date.parse(body.expires_at),
  };
  return body.token;
}

type GitHubResponse = { status: number; body: unknown };

async function github(
  config: RepoConfig,
  method: 'GET' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown
): Promise<GitHubResponse> {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${await token(config)}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof KnowledgeRepoError) throw error;
    logGitHub('request failed', {
      method,
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new KnowledgeRepoError(UNAVAILABLE);
  }
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok && response.status !== 404)
    logGitHub('request answered an error', {
      method,
      path,
      status: response.status,
      body: text.slice(0, 500),
    });
  return { status: response.status, body: parsed };
}

async function expectOk(config: RepoConfig, path: string): Promise<unknown> {
  const response = await github(config, 'GET', path);
  if (response.status !== 200) throw new KnowledgeRepoError(UNAVAILABLE);
  return response.body;
}

const repoPath = (config: RepoConfig, rest: string) => `/repos/${config.repo}${rest}`;
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const decodeBase64 = (content: string) => Buffer.from(content, 'base64').toString('utf8');

/** Runs `work` over `items`, at most `limit` at a time, keeping their order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index]!);
    }
  });
  await Promise.all(lanes);
  return out;
}

export type TreeEntry = { path: string; sha: string };

async function fetchTree(config: RepoConfig): Promise<TreeEntry[]> {
  const body = (await expectOk(config, repoPath(config, `/git/trees/${BRANCH}?recursive=1`))) as {
    tree: { path: string; sha: string; type: string }[];
    truncated?: boolean;
  };
  if (body.truncated) logGitHub('tree truncated', { entries: body.tree.length });
  return body.tree
    .filter((entry) => entry.type === 'blob')
    .map((entry) => ({ path: entry.path, sha: entry.sha }));
}

/** The config for a cache fill: the args carry only the repo slug, which keys the entry. */
function configFor(repo: string): RepoConfig {
  const config = knowledgeRepoConfig();
  if (!config || config.repo !== repo) throw new KnowledgeRepoError(NOT_CONFIGURED);
  return config;
}

const treeCache = createCache({
  name: 'civbot:knowledge:tree',
  fetch: ({ repo }: { repo: string }) => fetchTree(configFor(repo)),
  ttlSeconds: 60,
});

// A blob's sha is its content, and a commit never changes, so neither entry goes stale.
const MONTH_SECONDS = 30 * 24 * 60 * 60;

const blobCache = createCache({
  name: 'civbot:knowledge:blob',
  fetch: async ({ repo, sha }: { repo: string; sha: string }) => {
    const config = configFor(repo);
    const body = (await expectOk(config, repoPath(config, `/git/blobs/${sha}`))) as {
      content: string;
    };
    return decodeBase64(body.content);
  },
  ttlSeconds: MONTH_SECONDS,
});

export const getTree = (config: RepoConfig): Promise<TreeEntry[]> =>
  treeCache.get({ repo: config.repo });

/** The text of each blob, in order. */
export const getBlobTexts = (config: RepoConfig, shas: readonly string[]): Promise<string[]> =>
  mapLimited(shas, MAX_CONCURRENT, (sha) => blobCache.get({ repo: config.repo, sha }));

export type RepoFile = { sha: string; text: string };

/** A file at `ref` (the branch head when omitted), read past every cache; null when absent there. */
export async function getFile(
  config: RepoConfig,
  path: string,
  ref: string = BRANCH
): Promise<RepoFile | null> {
  const response = await github(
    config,
    'GET',
    repoPath(config, `/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`)
  );
  if (response.status === 404) return null;
  const body = response.body as { sha?: string; content?: string; type?: string } | null;
  if (response.status !== 200 || body?.type !== 'file' || typeof body.content !== 'string')
    throw new KnowledgeRepoError(UNAVAILABLE);
  return { sha: body.sha!, text: decodeBase64(body.content) };
}

export type RepoCommit = {
  sha: string;
  message: string;
  date: string | null;
  author: string | null;
};

/** The newest commits on `main` touching `path` (a file or a directory). */
export async function listCommits(
  config: RepoConfig,
  path: string,
  limit = 20
): Promise<RepoCommit[]> {
  const body = (await expectOk(
    config,
    repoPath(config, `/commits?sha=${BRANCH}&path=${encodeURIComponent(path)}&per_page=${limit}`)
  )) as {
    sha: string;
    commit: { message: string; author: { name?: string; date?: string } | null };
    author: { login?: string } | null;
  }[];
  return body.map((entry) => ({
    sha: entry.sha,
    message: entry.commit.message.split('\n')[0] ?? '',
    date: entry.commit.author?.date ?? null,
    // The app commits as its bot account; the moderator is named in the message.
    author:
      /\(by ([^)]+)\)\s*$/.exec(entry.commit.message.split('\n')[0] ?? '')?.[1] ??
      entry.author?.login ??
      entry.commit.author?.name ??
      null,
  }));
}

export type CommitFiles = { parent: string | null; files: { path: string; status: string }[] };

const commitCache = createCache({
  name: 'civbot:knowledge:commit',
  fetch: async ({ repo, sha }: { repo: string; sha: string }): Promise<CommitFiles> => {
    const config = configFor(repo);
    const body = (await expectOk(config, repoPath(config, `/commits/${sha}`))) as {
      parents: { sha: string }[];
      files?: { filename: string; status: string }[];
    };
    return {
      parent: body.parents[0]?.sha ?? null,
      files: (body.files ?? []).map((file) => ({ path: file.filename, status: file.status })),
    };
  },
  ttlSeconds: MONTH_SECONDS,
});

/** The files each commit changed, in order. */
export const getCommitFiles = (
  config: RepoConfig,
  shas: readonly string[]
): Promise<CommitFiles[]> =>
  mapLimited(shas, MAX_CONCURRENT, (sha) => commitCache.get({ repo: config.repo, sha }));

export type StaleShaDecision = 'retry' | 'changed' | 'fail';

/**
 * What to do when a write was refused. A 409 or 422 with the file still at the sha the moderator opened
 * means another commit landed on the branch at the same moment, so one retry is safe; at any other sha the
 * file itself changed under them.
 */
export function staleShaDecision(
  status: number,
  openedSha: string | null,
  currentSha: string | null,
  attempt: number
): StaleShaDecision {
  if (status !== 409 && status !== 422) return 'fail';
  if (currentSha !== openedSha) return 'changed';
  return attempt === 0 ? 'retry' : 'fail';
}

export type WriteResult = { ok: true; commitSha: string } | { ok: false; error: string };

/**
 * One commit on `main`: writes `text` to `path`, or deletes it when `text` is null. `openedSha` is the
 * file's sha when the moderator opened it (null for a file that didn't exist), so a write never lands on
 * a version they haven't seen. The tree cache is replaced afterwards, so the list shows the change.
 */
export async function writeFile(
  config: RepoConfig,
  {
    path,
    text,
    openedSha,
    message,
  }: { path: string; text: string | null; openedSha: string | null; message: string }
): Promise<WriteResult> {
  if (text === null && openedSha === null) return { ok: false, error: CHANGED_SINCE_OPENED };
  const url = repoPath(config, `/contents/${encodePath(path)}`);
  // Minted up front, so a failed token exchange reads as "nothing changed", not as an unconfirmed write.
  await token(config);
  for (let attempt = 0; ; attempt++) {
    let response: GitHubResponse;
    try {
      response =
        text === null
          ? await github(config, 'DELETE', url, { message, sha: openedSha, branch: BRANCH })
          : await github(config, 'PUT', url, {
              message,
              content: Buffer.from(text, 'utf8').toString('base64'),
              branch: BRANCH,
              ...(openedSha ? { sha: openedSha } : {}),
            });
    } catch (error) {
      if (error instanceof KnowledgeRepoError && error.message === UNAVAILABLE)
        return { ok: false, error: UNCONFIRMED };
      throw error;
    }
    if (response.status === 200 || response.status === 201) {
      const commitSha = (response.body as { commit?: { sha?: string } } | null)?.commit?.sha ?? '';
      await refreshTree(config);
      return { ok: true, commitSha };
    }
    const current = await getFile(config, path);
    const decision = staleShaDecision(response.status, openedSha, current?.sha ?? null, attempt);
    if (decision === 'retry') continue;
    if (decision === 'changed') return { ok: false, error: CHANGED_SINCE_OPENED };
    return { ok: false, error: response.status >= 500 ? UNCONFIRMED : UNAVAILABLE };
  }
}

async function refreshTree(config: RepoConfig) {
  try {
    await treeCache.replace({ repo: config.repo }, await fetchTree(config));
  } catch (error) {
    // The commit landed; the list catches up when the cached tree expires.
    logGitHub('tree refresh after a write failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
