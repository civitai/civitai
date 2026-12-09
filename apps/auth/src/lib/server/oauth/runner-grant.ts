import { isHttpError, json } from '@sveltejs/kit';
import { createHash, timingSafeEqual } from 'crypto';
import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { isSystemAccountMeta } from '@civitai/auth';
import {
  lockRunnerAuthorizationForMint,
  readRunnerAuthorizationForGrant,
} from '@civitai/db-queries/recipe-runner';
import { MemorializedAccountError } from '$lib/server/auth/account-refusal';
import { db } from '$lib/server/db/db';
import { runnerGrantTotal, type RunnerGrantOutcome } from '$lib/server/metrics';
import { logOAuthEvent } from './audit-log';
import { authenticatedConfidentialClient, clientIdMismatch } from './client-auth';
import { SYSTEM_USER_ID } from './constants';
import { basicCredentials } from './http';
import { offlineDb, offlineGrantedAtUtc } from './offline-columns';
import { isOfflineGrantOn } from './offline-grant';
import {
  chargeTokenExchangeFailure,
  checkOAuthRateLimit,
  oauthRateLimitRef,
  oauthRetryAfter,
  rateLimitedResponse,
  releaseRunnerGrantMiss,
  reserveRunnerGrantMiss,
  type OAuthRateLimitBucket,
} from './rate-limit';
import { readRunnerAdmission, RUNNER_TOKEN_SCOPE } from './runner-client';
import { findExchangeClient, userRefusal } from './token-exchange';
import { createAppAccessToken } from './token-helpers';

// A recipe runner's access token, minted from a run authorization the user gave it and that
// authorization's handle (`urn:civitai:grant:runner`). The client authenticates with its secret and sends
// `authorization_id` and `authorization_handle`; the answer is an opaque Access token with exactly
// RUNNER_TOKEN_SCOPE for 15 minutes, and no refresh token.
//
// Every refusal after client authentication answers one of two errors: `unauthorized_client` while the
// client may not use the grant at all (the flag is off, or the client is not an enabled runner), and
// `invalid_grant` for anything about the authorization, its handle, the consent or the user. The reason is
// only in the `runner_grant.refused` audit event. No log field ever carries the handle or its hash.

export const RUNNER_GRANT = 'urn:civitai:grant:runner';

/** How long a runner token lives. */
export const RUNNER_TOKEN_TTL = 15 * 60;

const AUTHORIZATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_HANDLE_LENGTH = 256;
const STORED_HASH = /^[0-9a-f]{64}$/;
const CAP_PERIODS: readonly unknown[] = ['day', 'week', 'month'];

type GrantError =
  | 'invalid_request'
  | 'invalid_client'
  | 'unauthorized_client'
  | 'invalid_grant'
  | 'temporarily_unavailable';

const STATUS: Record<GrantError, number> = {
  invalid_request: 400,
  invalid_client: 401,
  unauthorized_client: 400,
  invalid_grant: 400,
  temporarily_unavailable: 503,
};

const DESCRIPTION: Record<GrantError, string> = {
  invalid_request: 'Invalid runner grant request',
  invalid_client: 'Client authentication failed',
  unauthorized_client: 'This client may not use this grant',
  invalid_grant: 'The authorization cannot be used',
  temporarily_unavailable: 'Try again',
};

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

/** Whether the handle hashes to the stored hash. A NULL or malformed stored hash never matches. */
export function handleMatches(handle: string, storedHash: string | null): boolean {
  if (storedHash === null || !STORED_HASH.test(storedHash)) return false;
  const stored = Buffer.from(storedHash, 'hex');
  if (stored.length !== 32) return false;
  return timingSafeEqual(createHash('sha256').update(handle, 'utf8').digest(), stored);
}

export interface RunnerGrantInput {
  request: Request;
  body: Record<string, unknown>;
  clientIp: string | null;
}

/** Handle a token request whose `grant_type` is RUNNER_GRANT. Answers every outcome itself. */
export async function handleRunnerGrant(input: RunnerGrantInput): Promise<Response> {
  const { request, body } = input;
  const ip = input.clientIp ?? 'unknown';
  // What the audit event carries, as far as each is known. Never the handle or its hash.
  const ctx: { clientId?: string; authorizationId?: string; userId?: number } = {};

  const audit = (
    outcome: RunnerGrantOutcome,
    reason: string,
    error?: GrantError | 'rate_limited'
  ) => {
    runnerGrantTotal.inc({ outcome });
    logOAuthEvent({
      type: 'runner_grant.refused',
      userId: ctx.userId,
      clientId: ctx.clientId,
      ip,
      metadata: { outcome, error, reason, authorizationId: ctx.authorizationId ?? null },
    });
  };
  const respond = (error: GrantError, extra?: HeadersInit) => {
    const headers = new Headers(NO_STORE);
    for (const [k, v] of new Headers(extra)) headers.set(k, v);
    return json(
      { error, error_description: DESCRIPTION[error] },
      { status: STATUS[error], headers }
    );
  };
  const refuse = (
    outcome: RunnerGrantOutcome,
    error: GrantError,
    reason: string,
    extra?: HeadersInit
  ) => {
    audit(outcome, reason, error);
    return respond(error, extra);
  };
  const limited = (bucket: OAuthRateLimitBucket, reason: string) => {
    audit('rate_limited', reason, 'rate_limited');
    return rateLimitedResponse(
      oauthRetryAfter(bucket),
      new Headers(NO_STORE),
      'Too many token requests',
      {
        limit: oauthRateLimitRef(bucket),
      }
    );
  };

  // Before client authentication: charged to the IP. Past the IP's limit the 429 is not audited, so a
  // flood cannot drive the audit log's volume.
  const basicAttempted = /^basic /i.test(request.headers.get('authorization') ?? '');
  const refuseUnauthenticated = async (
    outcome: RunnerGrantOutcome,
    error: GrantError,
    reason: string
  ) => {
    if (!(await chargeTokenExchangeFailure(input.clientIp))) {
      runnerGrantTotal.inc({ outcome: 'rate_limited' });
      return rateLimitedResponse(
        oauthRetryAfter('token-exchange-ip'),
        new Headers(NO_STORE),
        'Too many token requests',
        { limit: oauthRateLimitRef('token-exchange-ip') }
      );
    }
    return refuse(
      outcome,
      error,
      reason,
      error === 'invalid_client' && basicAttempted
        ? { 'WWW-Authenticate': 'Basic realm="Service"' }
        : undefined
    );
  };

  // The client whose miss slot this request holds (reserveRunnerGrantMiss), given back in `finally`
  // unless the request is a miss.
  let missSlot: string | undefined;
  // A miss: an authorization id and handle that do not belong together for this client. It keeps its
  // slot, so it counts against the client, and gets the one uniform refusal.
  const miss = (reason: string) => {
    missSlot = undefined;
    return refuse('miss', 'invalid_grant', reason);
  };
  // Any other refusal about the authorization, consent or user: the same answer, and not a miss.
  const notUsable = (reason: string) => refuse('not_usable', 'invalid_grant', reason);

  try {
    const authorizationId = body.authorization_id;
    const handle = body.authorization_handle;
    if (typeof authorizationId !== 'string' || !AUTHORIZATION_ID.test(authorizationId)) {
      return refuseUnauthenticated(
        'invalid_request',
        'invalid_request',
        'invalid authorization_id'
      );
    }
    ctx.authorizationId = authorizationId;
    if (typeof handle !== 'string' || !handle || handle.length > MAX_HANDLE_LENGTH) {
      return refuseUnauthenticated(
        'invalid_request',
        'invalid_request',
        'invalid authorization_handle'
      );
    }

    if (clientIdMismatch(basicCredentials(request)?.id, body)) {
      return refuseUnauthenticated('client_auth_failed', 'invalid_client', 'client_id mismatch');
    }
    const client = await authenticatedConfidentialClient(request, body);
    if (!client) {
      return refuseUnauthenticated(
        'client_auth_failed',
        'invalid_client',
        'client authentication failed'
      );
    }
    ctx.clientId = client.id;

    if (!(await isOfflineGrantOn())) {
      return refuse('not_enabled', 'unauthorized_client', 'offline grant flag off');
    }
    if (!client.grants.includes(RUNNER_GRANT)) {
      return refuse('not_enabled', 'unauthorized_client', 'grant not enabled for client');
    }
    if ((await readRunnerAdmission(client.id)) !== 'active') {
      return refuse('not_enabled', 'unauthorized_client', 'runner not active');
    }

    const misses = await reserveRunnerGrantMiss(client.id);
    if (misses === 'unavailable') {
      return refuse('unavailable', 'temporarily_unavailable', 'miss limit unavailable', {
        'Retry-After': '5',
      });
    }
    if (misses === 'full') return limited('runner-grant-miss', 'miss limit reached');
    missSlot = client.id;
    if (!(await checkOAuthRateLimit('runner-grant-client', client.id))) {
      return limited('runner-grant-client', 'client limit reached');
    }

    const now = new Date();
    const authorization = await readRunnerAuthorizationForGrant(
      db as unknown as Kysely<DB>,
      authorizationId
    );
    if (!authorization) return miss('authorization not found');
    if (authorization.runnerClientId !== client.id) return miss('authorization of another client');
    ctx.userId = authorization.userId;
    if (authorization.handleHash === null) return miss('authorization has no handle');
    if (!handleMatches(handle, authorization.handleHash)) return miss('handle does not match');

    if (authorization.revokedAt !== null) return notUsable('authorization revoked');
    if (!(authorization.expiresAt.getTime() > now.getTime())) {
      return notUsable('authorization expired');
    }
    const consent = await offlineDb()
      .selectFrom('OauthConsent')
      .select(['offlineBuzzLimit', 'offlineBuzzPeriod', offlineGrantedAtUtc.as('offlineGrantedAt')])
      .where('userId', '=', authorization.userId)
      .where('clientId', '=', client.id)
      .executeTakeFirst();
    if (!consent || consent.offlineGrantedAt == null) return notUsable('no offline grant');
    if (
      typeof consent.offlineBuzzLimit !== 'number' ||
      !(consent.offlineBuzzLimit > 0) ||
      !CAP_PERIODS.includes(consent.offlineBuzzPeriod)
    ) {
      return notUsable('no offline cap');
    }
    // Made under an earlier offline grant: a withdrawn and re-given grant starts clean.
    if (authorization.createdAt.getTime() < consent.offlineGrantedAt.getTime()) {
      return notUsable('authorization predates offline grant');
    }

    const app = await findExchangeClient(client.id);
    if (!app) return notUsable('client not found');
    const userProblem = await userRefusal(authorization.userId, RUNNER_TOKEN_SCOPE, app);
    if (userProblem) return notUsable(userProblem.reason);
    const user = await db
      .selectFrom('User')
      .select(['muted', 'meta'])
      .where('id', '=', authorization.userId)
      .executeTakeFirst();
    if (!user) return notUsable('user not found');
    if (user.muted) return notUsable('user muted');
    if (authorization.userId === SYSTEM_USER_ID || isSystemAccountMeta(user.meta)) {
      return notUsable('system account');
    }

    if (
      !(await checkOAuthRateLimit('runner-grant-authorization', `${client.id}:${authorization.id}`))
    ) {
      return limited('runner-grant-authorization', 'authorization limit reached');
    }
    if (!(await checkOAuthRateLimit('runner-grant-user', `${client.id}:${authorization.userId}`))) {
      return limited('runner-grant-user', 'user limit reached');
    }

    const minted = await db.transaction().execute(async (trx) => {
      const executor = trx as unknown as Kysely<DB>;
      // Held until the token row commits: a revoke that lands first is seen here, and one that lands
      // after waits, so whatever deletes the client's tokens after revoking also deletes this one.
      const live = await lockRunnerAuthorizationForMint(executor, authorization.id);
      if (!live || live.revokedAt !== null || !(live.expiresAt.getTime() > Date.now())) {
        throw new AuthorizationEndedError();
      }
      const token = await createAppAccessToken(
        authorization.userId,
        client.id,
        RUNNER_TOKEN_SCOPE,
        RUNNER_TOKEN_TTL,
        { mintOrigin: 'runner_authorization', executor }
      );
      await offlineDb(executor)
        .deleteFrom('ApiKey')
        .where('mintOrigin', '=', 'runner_authorization')
        .where('expiresAt', '<', now)
        .where('userId', '=', authorization.userId)
        .where('clientId', '=', client.id)
        .execute();
      return token;
    });

    runnerGrantTotal.inc({ outcome: 'issued' });
    logOAuthEvent({
      type: 'runner_grant.issued',
      userId: authorization.userId,
      clientId: client.id,
      scope: RUNNER_TOKEN_SCOPE,
      ip,
      metadata: { authorizationId: authorization.id, expiresIn: RUNNER_TOKEN_TTL },
    });
    return json(
      {
        access_token: minted.accessToken,
        token_type: 'Bearer',
        expires_in: RUNNER_TOKEN_TTL,
        scope: Number(RUNNER_TOKEN_SCOPE),
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    if (err instanceof AuthorizationEndedError) return notUsable('authorization ended at mint');
    // The mint's own account check (moderation account, memorialized) refused after userRefusal passed.
    if (err instanceof MemorializedAccountError || isHttpError(err)) {
      return notUsable('account refused at mint');
    }
    // The error's name only: a message can quote a request value.
    return refuse('unavailable', 'temporarily_unavailable', `lookup failed: ${errorName(err)}`, {
      'Retry-After': '5',
    });
  } finally {
    // A request that was not a miss gives its slot back. Failing to is left counted: it errs toward
    // refusing the client, never toward more misses.
    if (missSlot !== undefined) await releaseRunnerGrantMiss(missSlot).catch(() => undefined);
  }
}

/** The authorization was revoked or expired between the checks and the mint. */
class AuthorizationEndedError extends Error {
  constructor() {
    super('authorization ended');
    this.name = 'AuthorizationEndedError';
  }
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
