import { json } from '@sveltejs/kit';
import { randomUUID } from 'crypto';
import { env } from '$env/dynamic/private';
import { familyId } from '@civitai/auth';
import { TokenScope } from '@civitai/auth/token-scope';
import { parseImageIdParam, USER_ID_SUB_RE } from '@civitai/auth/token-claims';
import { logToAxiom } from '$lib/server/axiom';
import { checkRevocation, verifier } from '$lib/server/auth/verifier';
import { authenticatedConfidentialClient, clientIdMismatch } from './client-auth';
import { ACCESS_TOKEN_TYPE } from './constants';
import { basicCredentials } from './http';
import {
  chargeTokenExchangeFailure,
  chargeTokenExchangeMiss,
  checkTokenExchangeRateLimit,
  oauthRateLimitRef,
  oauthRetryAfter,
  rateLimitedResponse,
  tokenExchangeExhausted,
  type OAuthRateLimitBucket,
} from './rate-limit';
import { parseScopeRequest } from './scope';
import { findSessionExchangeResource } from './session-exchange-resources';
import { findExchangeClient, mintExchangedJwt, scopeNames, userRefusal } from './token-exchange';
import { getSigner } from './user-exchange';

// RFC 8693 token exchange of a hub session token for a short-lived RFC 9068 JWT (`typ: at+jwt`) whose `aud`
// is one session resource (session-exchange-resources.ts). The caller is a confidential client the
// resource lists in `sessionApps`; the token names it as `client_id` and carries no `act`. Every refusal
// is a standard error body with Cache-Control: no-store; the reason is logged, not returned.

type ExchangeError =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_target'
  | 'unauthorized_client'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'rate_limited'
  | 'server_error'
  | 'temporarily_unavailable';

const STATUS: Record<Exclude<ExchangeError, 'rate_limited'>, number> = {
  invalid_request: 400,
  invalid_client: 401,
  invalid_target: 400,
  unauthorized_client: 400,
  invalid_grant: 400,
  invalid_scope: 400,
  server_error: 500,
  temporarily_unavailable: 503,
};

const DESCRIPTION: Record<ExchangeError, string> = {
  invalid_request: 'Invalid token exchange request',
  invalid_client: 'Client authentication failed',
  invalid_target: 'Unknown resource',
  unauthorized_client: 'This client may not exchange this token for this resource',
  invalid_grant: 'The subject token cannot be exchanged',
  invalid_scope: 'Invalid scope',
  rate_limited: 'Too many token requests',
  server_error: 'Internal error',
  temporarily_unavailable: 'Try again',
};

interface LogContext {
  caller?: string;
  resource?: string;
  userId?: number;
  jti?: string;
  scope?: string;
}

function log(result: 'issued' | 'refused', ctx: LogContext, error?: string, reason?: string) {
  void logToAxiom({ event: 'session_exchange', result, error, reason, ...ctx });
}

export interface SessionExchangeInput {
  request: Request;
  body: Record<string, string>;
  /** Every `resource` value the request carried (a form can repeat it). */
  resources: string[];
  /** Every `image_id` value the request carried. */
  imageIds: string[];
  clientIp: string | null;
  /** Whether the body was form-encoded, as RFC 8693 requires. */
  formEncoded: boolean;
}

/** Handle a token exchange whose `subject_token_type` is a hub session. */
export async function handleSessionTokenExchange(input: SessionExchangeInput): Promise<Response> {
  const { request, body } = input;
  const ctx: LogContext = {};

  const refuse = (
    error: ExchangeError,
    reason: string,
    extra?: HeadersInit,
    limit?: OAuthRateLimitBucket
  ) => {
    log('refused', ctx, error, reason);
    const headers = new Headers({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    for (const [k, v] of new Headers(extra)) headers.set(k, v);
    if (error === 'rate_limited') {
      return rateLimitedResponse(oauthRetryAfter('token-exchange'), headers, DESCRIPTION[error], {
        limit: limit && oauthRateLimitRef(limit),
      });
    }
    return json(
      { error, error_description: DESCRIPTION[error] },
      { status: STATUS[error], headers }
    );
  };

  try {
    if (!input.formEncoded) return refuse('invalid_request', 'not form-encoded');
    const subjectToken = body.subject_token;
    if (typeof subjectToken !== 'string' || !subjectToken) {
      return refuse('invalid_request', 'missing subject_token');
    }
    if (input.resources.length !== 1 || !input.resources[0]) {
      return refuse('invalid_request', 'exactly one resource is required');
    }
    // Every session resource acts on one image today (see session-exchange-resources.ts).
    const imageId = input.imageIds.length === 1 ? parseImageIdParam(input.imageIds[0]) : null;
    if (imageId === null)
      return refuse('invalid_request', 'exactly one valid image_id is required');
    if (
      body.requested_token_type !== undefined &&
      body.requested_token_type !== ACCESS_TOKEN_TYPE
    ) {
      return refuse('invalid_request', 'unsupported requested_token_type');
    }
    if (body.actor_token !== undefined || body.actor_token_type !== undefined) {
      return refuse('invalid_request', 'actor_token is not supported');
    }
    const resourceId = input.resources[0];
    ctx.resource = resourceId;

    // Only failed client checks are charged to the caller's IP.
    const basicAttempted = /^basic /i.test(request.headers.get('authorization') ?? '');
    const unauthenticated = async (reason: string) => {
      const withinLimit = await chargeTokenExchangeFailure(input.clientIp);
      if (!withinLimit) return refuse('rate_limited', reason, undefined, 'token-exchange-ip');
      return refuse(
        'invalid_client',
        reason,
        basicAttempted ? { 'WWW-Authenticate': 'Basic realm="Service"' } : undefined
      );
    };
    if (clientIdMismatch(basicCredentials(request)?.id, body)) {
      return unauthenticated('client_id mismatch');
    }
    const authenticated = await authenticatedConfidentialClient(request, body);
    if (!authenticated) return unauthenticated('client authentication failed');
    ctx.caller = authenticated.id;
    if (await tokenExchangeExhausted(authenticated.id, authenticated.tokenRateLimit)) {
      return refuse('rate_limited', 'client limit', undefined, 'token-exchange');
    }
    // authenticatedConfidentialClient does not refuse a disabled client; every exchange does.
    if (authenticated.accessMode === 'disabled') {
      return refuse('unauthorized_client', 'caller disabled');
    }

    const resource = await findSessionExchangeResource(resourceId);
    if (!resource) return refuse('invalid_target', 'resource not registered');

    // An unlisted caller is answered as for an unregistered resource, so a caller cannot list the
    // session resources by probing; only the log tells the two apart.
    if (!resource.sessionApps.includes(authenticated.id)) {
      return refuse('invalid_target', 'caller not listed for resource');
    }

    // A subject session that does not verify, or that is refused below, is a miss:
    // charged to the (client, caller IP), and past that key's limit answered 429 instead.
    const miss = async (reason: string) => {
      if (!(await chargeTokenExchangeMiss(authenticated.id, input.clientIp))) {
        return refuse('rate_limited', 'subject miss limit', undefined, 'token-exchange-miss');
      }
      return refuse('invalid_grant', reason);
    };
    // Signature, expiry, lineage limits, `purpose: 'swap'` and the revocation read.
    const claims = await verifier.verifyToken(subjectToken);
    if (!claims) return await miss('session not valid');
    if (claims.impersonatedBy != null) return await miss('impersonation session');
    const sessionJti = claims.jti;
    const sid = familyId(claims);
    if (typeof sessionJti !== 'string' || !sessionJti || !sid) {
      return await miss('session without jti');
    }
    if (typeof claims.sub !== 'string' || !USER_ID_SUB_RE.test(claims.sub)) {
      return await miss('session subject not a user');
    }
    if (typeof claims.exp !== 'number') return await miss('session without exp');
    // The same claims object the revocation read was given: `ok` only when that read answered. A read
    // that failed, or no store to read, would otherwise have allowed the session as unknown.
    if ((await checkRevocation.confirmElevated(claims)) !== 'ok') {
      return refuse('temporarily_unavailable', 'revocation unconfirmed', { 'Retry-After': '5' });
    }
    const userId = Number(claims.sub);
    ctx.userId = userId;

    // Only an exchange the resource allows spends the client's budget.
    if (!(await checkTokenExchangeRateLimit(authenticated.id, authenticated.tokenRateLimit))) {
      return refuse('rate_limited', 'client limit', undefined, 'token-exchange');
    }

    // The scope is the resource's within the caller's; the session's own scope is not used.
    const caller = await findExchangeClient(authenticated.id);
    if (!caller) return refuse('invalid_client', 'caller not found');
    const ceiling = resource.scopes & caller.allowedScopes & ~TokenScope.UserRead;
    let scope = ceiling;
    if (body.scope !== undefined) {
      const requested = parseScopeRequest(body.scope);
      if (!requested || requested.openid) return refuse('invalid_scope', 'unparseable scope');
      if ((requested.scope & ~ceiling) !== 0n) {
        return refuse('invalid_scope', 'scope outside grant');
      }
      scope = requested.scope;
    }
    if (scope === 0n) return refuse('invalid_scope', 'empty scope');
    ctx.scope = scopeNames(scope);

    const userProblem = await userRefusal(userId, scope, caller, { requireModerator: true });
    if (userProblem) return refuse(userProblem.refusal, userProblem.reason);

    const issuer = env.AUTH_JWT_ISSUER;
    const tokenSigner = getSigner();
    if (!issuer || !tokenSigner) {
      void logToAxiom({ type: 'error', name: 'session-exchange-not-configured' });
      return refuse('server_error', 'issuer or signing key not configured');
    }
    const iat = Math.floor(Date.now() / 1000);
    const exp = Math.min(claims.exp, iat + resource.maxTtl);
    if (exp <= iat) return refuse('invalid_grant', 'session expiring');
    const jti = randomUUID();
    ctx.jti = jti;

    // No `act` and no block claims.
    const minted = await mintExchangedJwt(
      tokenSigner,
      {
        iss: issuer,
        sub: String(userId),
        aud: resource.resource,
        client_id: caller.id,
        scope: ctx.scope,
        jti,
        iat,
        exp,
        image_id: imageId,
      },
      {
        kind: 'session-exchange',
        sid,
        sessionJti,
        userId,
        clientId: caller.id,
        resource: resource.resource,
        scopeBits: scope,
        exp,
      },
      'session-exchange'
    );
    if (!minted.ok) return refuse('server_error', minted.reason);

    log('issued', ctx);
    return json(
      {
        access_token: minted.accessToken,
        issued_token_type: ACCESS_TOKEN_TYPE,
        token_type: 'Bearer',
        expires_in: exp - iat,
        scope: ctx.scope,
      },
      { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } }
    );
  } catch (err) {
    void logToAxiom({ type: 'error', name: 'session-exchange-error', message: String(err) });
    return refuse('temporarily_unavailable', 'lookup failed', { 'Retry-After': '5' });
  }
}
