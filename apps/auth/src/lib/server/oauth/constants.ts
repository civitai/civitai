// Ported verbatim from the main app's src/server/oauth/constants.ts — the OAuth provider's TTLs and
// token prefix MUST be identical across both apps (a hub-issued token's lifetime/prefix has to match
// what the main app's bearer validation expects).
export const OAUTH_TOKEN_PREFIX = 'civitai_';
export const ACCESS_TOKEN_TTL = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60; // 30 days
export const AUTH_CODE_TTL = 10 * 60; // 10 minutes
export const DEVICE_CODE_TTL = 15 * 60; // 15 minutes
export const DEVICE_POLL_INTERVAL = 5; // seconds
export const APP_TOKEN_DEFAULT_TTL = 15 * 60; // 15 minutes
export const APP_TOKEN_MAX_TTL = ACCESS_TOKEN_TTL;

/** The Flipt flag that makes offline access a separate grant (offline-grant.ts). Off: today's tokens. */
export const OFFLINE_GRANT_FLAG = 'oauth-offline-grant';
/** An app with no Buzz limit on its consent is held to a default daily limit (same key as the main app). */
export const DEFAULT_CAP_FLAG = 'oauth-default-cap';
/**
 * How long a rotated refresh token's tombstone lasts, at most (it never outlives the token's own
 * expiry). Long enough for a client that sleeps for days to come back with its old token after a
 * thief rotated it; short enough that one tombstone per rotation stays bounded. See offline-grant.ts.
 */
export const REFRESH_TOMBSTONE_TTL = 7 * 24 * 60 * 60; // 7 days
/**
 * How long after a rotation presenting the rotated refresh token is plain invalid_grant rather than
 * reuse: a client that retried a refresh, or two tabs refreshing at once, is not a thief.
 */
export const REFRESH_REUSE_GRACE = 60; // seconds

// Worker identity: a workload client's worker trades a device credential for a short-lived `Worker` token
// through the token-exchange grant (RFC 8693). No refresh token; the worker exchanges again before expiry.
export const WORKER_TOKEN_TTL = 15 * 60; // 15 minutes
export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
export const DEVICE_ID_TOKEN_TYPE = 'urn:civitai:token-type:device-id';
/** An App Block token (the site's RS256 block JWT) as `subject_token`, for the block token exchange. */
export const BLOCK_TOKEN_TYPE = 'urn:civitai:token-type:block-token';
export const JWT_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:jwt';
/** A hub session token as `subject_token`, for the session token exchange (session-exchange.ts). */
export const SESSION_TOKEN_TYPE = 'urn:civitai:token-type:session';
/** The only grant a service client holds: it gets resource tokens from the token route, nothing else. */
export const SERVICE_GRANT = 'urn:civitai:grant:service';
/** A worker device id, as sent in `subject_token` or read from a Salad token's machine id. */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** The civitai system account (User id -1): owner of system OAuth apps, the first-party convention. */
export const SYSTEM_USER_ID = -1;
/** Held by the account that owns workload clients. The hub produces no session for a holder. */
export const SYSTEM_WORKLOAD_ROLE = 'system:workload';
