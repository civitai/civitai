import {
  clientBasicAuth,
  generatePkce,
  hubBaseUrl,
  hubFetch,
  isProdOrchestratorEndpoint,
  ORCHESTRATION_RESOURCE,
  randomState,
  safePath,
} from '@civitai/auth';
import { REDIS_KEYS, type RedisKeyTemplateCache } from '@civitai/redis';
import type { Cookies } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { getRedis } from './redis';
import type { ManagerFetch } from './user-workflows.service';

const CALLBACK_PATH = '/api/auth/orchestrator/callback';
const FLOW_COOKIE = 'mods_orchestrator_oauth';
const FLOW_TTL_SECONDS = 600;
const EXPIRY_MARGIN_SECONDS = 60;
const HUB_TIMEOUT_MS = 10_000;
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const SCOPE = 'AIServicesRead AIServicesWrite';

/** The moderator has no orchestrator sign-in: send them through `signInPath`. */
export class OrchestratorSignInRequired extends Error {
  constructor() {
    super('Sign in to the orchestrator as yourself first.');
  }
}

/** This deploy has no orchestrator sign-in: no client, no hub, or an orchestrator origin it may not use. */
export class OrchestratorSignInNotConfigured extends Error {
  constructor() {
    super('The orchestrator sign-in is not configured.');
  }
}

/** The auth hub could not be asked (unreachable, timed out, or a 5xx): the sign-in may be fine. */
export class OrchestratorSignInUnavailable extends Error {
  constructor(cause?: unknown) {
    super('The auth hub could not be reached to sign you in to the orchestrator.', { cause });
  }
}

/** What a call made as the moderator failed on, when it was the sign-in: `signInRequired` sends them to
 *  sign in; anything else (hub down, not configured) is a 503. Null for any other error. */
export function orchestratorSignInFailure(
  e: unknown
): { status: 401 | 503; error: string; signInRequired: boolean } | null {
  if (e instanceof OrchestratorSignInRequired)
    return { status: 401, error: e.message, signInRequired: true };
  if (e instanceof OrchestratorSignInUnavailable || e instanceof OrchestratorSignInNotConfigured)
    return { status: 503, error: e.message, signInRequired: false };
  return null;
}

/** Where a page sends a moderator to sign in to the orchestrator, coming back to `returnTo`. Client-safe,
 *  so it lives in `$lib/orchestrator-sign-in` and a panel can build the link itself. */
export { signInPath } from '$lib/orchestrator-sign-in';

type Client = { id: string; secret: string };

function client(): Client | null {
  const { OAUTH_CLIENT_ID: id, OAUTH_CLIENT_SECRET: secret } = env;
  return id && secret ? { id, secret } : null;
}

function orchestratorBase(): string | null {
  const endpoint = env.ORCHESTRATOR_ENDPOINT;
  if (!endpoint || !isProdOrchestratorEndpoint(endpoint)) return null;
  return endpoint.replace(/\/+$/, '');
}

type Flow = { state: string; verifier: string; userId: number; returnTo: string };

export function startSignIn(opts: {
  userId: number;
  returnTo: unknown;
  origin: string;
  cookies: Cookies;
}): string {
  const app = client();
  const hub = hubBaseUrl();
  if (!app || !hub) throw new OrchestratorSignInNotConfigured();

  const { verifier, challenge } = generatePkce();
  const flow: Flow = {
    state: randomState(),
    verifier,
    userId: opts.userId,
    returnTo: safePath(opts.returnTo),
  };
  opts.cookies.set(FLOW_COOKIE, JSON.stringify(flow), {
    path: CALLBACK_PATH,
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: FLOW_TTL_SECONDS,
  });

  const authorize = new URL(`${hub}/api/auth/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: app.id,
    redirect_uri: `${opts.origin}${CALLBACK_PATH}`,
    scope: SCOPE,
    state: flow.state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return authorize.href;
}

export type SignInResult =
  | { ok: true; returnTo: string }
  | { ok: false; status: number; error: string };

export async function completeSignIn(opts: {
  userId: number;
  url: URL;
  cookies: Cookies;
}): Promise<SignInResult> {
  const raw = opts.cookies.get(FLOW_COOKIE);
  opts.cookies.delete(FLOW_COOKIE, { path: CALLBACK_PATH });
  const flow = raw ? parseFlow(raw) : null;
  const params = opts.url.searchParams;
  if (!flow || flow.state !== params.get('state') || flow.userId !== opts.userId)
    return {
      ok: false,
      status: 400,
      error: 'This sign-in expired or was started elsewhere. Try again.',
    };

  const hubError = params.get('error');
  if (hubError)
    return { ok: false, status: 403, error: `The auth hub refused the sign-in (${hubError}).` };
  const code = params.get('code');
  const app = client();
  if (!code || !app) return { ok: false, status: 400, error: 'The auth hub returned no code.' };

  let issued: TokenResponse | null;
  let exchanged: ExchangedToken | null;
  try {
    issued = await tokenRequest(app, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: `${opts.url.origin}${CALLBACK_PATH}`,
      code_verifier: flow.verifier,
    });
    exchanged = issued && (await exchange(app, issued.access_token));
  } catch (e) {
    if (!(e instanceof OrchestratorSignInUnavailable)) throw e;
    return { ok: false, status: 502, error: e.message };
  }
  if (!issued) return { ok: false, status: 502, error: 'The auth hub did not issue a token.' };

  if (!exchanged)
    return { ok: false, status: 502, error: 'The auth hub would not exchange the token.' };
  // The hub signs in whichever account its own session holds, which can differ from this app's.
  if (exchanged.userId !== opts.userId)
    return {
      ok: false,
      status: 409,
      error:
        'The auth hub is signed in as a different account than this app. Switch accounts and try again.',
    };

  await getRedis().set(tokenKey(opts.userId), issued.access_token, {
    EX: Math.max(1, issued.expires_in - EXPIRY_MARGIN_SECONDS),
  });
  exchangedTokens.set(opts.userId, exchanged);
  return { ok: true, returnTo: flow.returnTo };
}

/**
 * A fetch to the orchestrator as the moderator `userId`, so the write is theirs. Throws
 * `OrchestratorSignInRequired` when they have no orchestrator sign-in.
 */
export async function moderatorOrchestratorFetch(
  userId: number,
  path: string,
  init?: RequestInit
): Promise<Response> {
  const base = orchestratorBase();
  const app = client();
  if (!base || !app) throw new OrchestratorSignInNotConfigured();

  const token = await orchestratorToken(app, userId);
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(`${base}${path}`, { ...init, headers });
  if (res.status === 401) exchangedTokens.delete(userId);
  return res;
}

/** The workflow reader's manager-API fetch, made as the moderator `userId`. */
export const asModerator =
  (userId: number): ManagerFetch =>
  (path, init) =>
    moderatorOrchestratorFetch(userId, path, init);

/**
 * Resolves when the moderator `userId` has an orchestrator sign-in, throwing `OrchestratorSignInRequired`
 * when not. For a read that fans out into calls that swallow their errors, so the missing sign-in is
 * still told apart from an orchestrator that did not answer.
 */
export async function requireOrchestratorSignIn(userId: number): Promise<void> {
  const app = client();
  if (!orchestratorBase() || !app) throw new OrchestratorSignInNotConfigured();
  await orchestratorToken(app, userId);
}

type ExchangedToken = { token: string; userId: number; expiresAt: number };

const exchangedTokens = new Map<number, ExchangedToken>();

async function orchestratorToken(app: Client, userId: number): Promise<string> {
  const cached = exchangedTokens.get(userId);
  if (cached && cached.expiresAt - EXPIRY_MARGIN_SECONDS * 1000 > Date.now()) return cached.token;

  const accessToken = await getRedis().get(tokenKey(userId));
  if (!accessToken) throw new OrchestratorSignInRequired();
  const exchanged = await exchange(app, accessToken);
  if (!exchanged || exchanged.userId !== userId) {
    await getRedis().del(tokenKey(userId));
    throw new OrchestratorSignInRequired();
  }
  exchangedTokens.set(userId, exchanged);
  return exchanged.token;
}

async function exchange(app: Client, accessToken: string): Promise<ExchangedToken | null> {
  const res = await tokenRequest(app, {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: accessToken,
    subject_token_type: ACCESS_TOKEN_TYPE,
    resource: ORCHESTRATION_RESOURCE,
  });
  const userId = res ? Number(jwtPayload(res.access_token)?.sub) : NaN;
  if (!res || !Number.isSafeInteger(userId)) return null;
  return { token: res.access_token, userId, expiresAt: Date.now() + res.expires_in * 1000 };
}

type TokenResponse = { access_token: string; expires_in: number };

/**
 * Null when the hub refuses the request (400/401: the token or code is not good). Throws
 * `OrchestratorSignInUnavailable` when the hub could not be asked or answered anything else, so an
 * outage or a rate limit never reads as a refusal: `orchestratorToken` deletes a stored sign-in only
 * on a refusal.
 */
async function tokenRequest(
  app: Client,
  body: Record<string, string>
): Promise<TokenResponse | null> {
  let res: Response;
  try {
    res = await hubFetch('/api/auth/oauth/token', {
      method: 'POST',
      headers: {
        authorization: clientBasicAuth(app.id, app.secret),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    });
  } catch (e) {
    throw new OrchestratorSignInUnavailable(e);
  }
  // Only 400/401 are the hub refusing the token or code; anything else not ok (a 429 rate limit, a
  // 5xx) says nothing about it, and must not cost the moderator their sign-in.
  if (res.status === 400 || res.status === 401) {
    void res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    void res.body?.cancel();
    throw new OrchestratorSignInUnavailable();
  }
  const json = (await res.json()) as Partial<TokenResponse>;
  return typeof json.access_token === 'string' && typeof json.expires_in === 'number'
    ? { access_token: json.access_token, expires_in: json.expires_in }
    : null;
}

function jwtPayload(jwt: string): { sub?: unknown } | null {
  try {
    return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function parseFlow(raw: string): Flow | null {
  try {
    const flow = JSON.parse(raw) as Partial<Flow>;
    return typeof flow.state === 'string' &&
      typeof flow.verifier === 'string' &&
      typeof flow.userId === 'number' &&
      typeof flow.returnTo === 'string'
      ? (flow as Flow)
      : null;
  } catch {
    return null;
  }
}

const tokenKey = (userId: number) =>
  `${REDIS_KEYS.APP.ORCHESTRATOR_TOKEN}:${userId}` as RedisKeyTemplateCache;
