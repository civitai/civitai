// @civitai/auth — verify/receive SDK (Path C: asymmetric JWT + JWKS).
// See docs/auth-verification-strategy.md and docs/centralized-auth-app.md.
//
//  SPOKE (every app):   createAuthVerifier — local verify, no per-request hop.
//                       createAuthMiddleware — edge route guard.
//  HUB   (apps/auth):    createSessionSigner / maybeCreateSessionSigner — ES256 issuance,
//                       JWKS endpoint, swap-token + id_token minting.
//  SHARED CONTRACTS:    cookie naming, the returnUrl/sync redirect contract, constants, and the
//                       session-revocation marker protocol (createSessionRegistry).
export { loadAuthEnv } from './env';
export type { AuthEnv } from './env';
export { createAuthVerifier, createAccessTokenJwtVerifier, isAccessTokenJwt } from './verify';
export type { AuthVerifier, AuthVerifierConfig, AccessTokenJwtVerifierConfig } from './verify';
// Server-side consumer→hub clients (each file's header has the detail). All hub interaction goes through these,
// so app code never hand-rolls a hub fetch.
export {
  createSessionClient,
  sessionIdCheckEnforced,
  sessionOutage503Enabled,
} from './session-client'; // token→user + invalidate/refresh
export { refusesMemorializedSession } from './memorialized';
export type {
  SessionClient,
  SessionClientConfig,
  SessionIdMismatch,
  SessionResolution,
  SessionUserByIdResolution,
} from './session-client';
export { createDeviceAccountClient } from './device-client'; // multi-account switching (cookie-forwarded)
export type { DeviceAccountClient, DeviceAccount } from './device-client';
export { createSessionTokenClient } from './session-token-client'; // rolling refresh + revoke
export type { SessionTokenClient, RefreshFailure } from './session-token-client';
export { createImpersonationClient } from './impersonation-client'; // moderator impersonate / exit
export { probeInternalParity } from './hub'; // does the hub accept this app's service credential
export { hubBaseUrl, hubFetch } from './hub';
export type { ImpersonationClient, ImpersonationResult } from './impersonation-client';
export { createSpokeGuard, impersonatorOf } from './spoke-guard'; // framework-agnostic first-party app session+role gate
export { withoutModeratorPowers, KEPT_WHILE_IMPERSONATING } from './impersonated-view'; // an impersonation's user view
export { createSlotTally, type SlotCounts } from './slot-tally';
export {
  MODERATION_ACCOUNT_USERNAME,
  isModerationAccountUser,
  parseModerationAccountId,
} from './moderation-account';
export { isSessionUserFor } from './session-user-check';
export type {
  SpokeGuard,
  SpokeGuardCheckOptions,
  SpokeGuardConfig,
  SpokeGuardResult,
  SpokeSignInReason,
} from './spoke-guard';
export {
  spokeAuthorize,
  spokeCallback,
  spokeAuthorizeUrl,
  spokeSwitchAccountUrl,
  spokeReauthResponse,
  spokeUnavailableResponse,
  spokeFollowResponse,
  spokeSessionCookies,
  isNavigationRequest,
  withSetCookies,
  signInProblemHtml,
  POST_LOGIN_MARKER,
  LOGIN_RETRY_COOKIE,
  postLoginMarkerCookie,
  clearPostLoginMarker,
  loginRetryCookie,
  clearLoginRetryCookie,
  SESSION_REAUTH_HEADER,
} from './spoke-signin'; // a first-party app's own sign-in routes
export {
  isDocumentRequest,
  isFollowableRequest,
  spokeForbiddenResponse,
  wrongAccountHtml,
  type WrongAccountPageOptions,
} from './spoke-wrong-account';
export type { SpokeSignInEvent, SpokeSignInOptions, SpokeCallbackOptions } from './spoke-signin';
export { pickedCookie, spokeFollowEnabled } from './spoke-follow';
export {
  createRevocationCheck,
  DEFAULT_REVOCATION_READ_TIMEOUT_MS,
  REVOCATION_RETRY_COOLDOWN_MS,
  revocationReadTimeoutMs,
} from './revocation-check';
export type {
  ElevatedRevocationVerdict,
  RevocationCheck,
  RevocationCheckCallOptions,
  RevocationCheckConfig,
  RevocationDegradedVerdict,
  RevocationFailureReason,
  RevocationOutcome,
  RevocationWarmOutcome,
} from './revocation-check';
export {
  buildAuthorizeRedirect,
  completeFirstPartyCallback,
  clearBridgeCookie,
  generatePkce,
  randomState,
  safePath,
  OAUTH_BRIDGE_COOKIE,
} from './first-party-bridge'; // framework-agnostic first-party login bridge (spoke side)
export type { AuthorizeRedirect, FirstPartyCallbackResult } from './first-party-bridge';
export { createSessionSigner, maybeCreateSessionSigner } from './sign';
export {
  ACCESS_TOKEN_JWT_TYP,
  BLOCK_EXCHANGE_TOKEN_KIND,
  BUZZ_PAYMENT_AUTHORIZATION_TYPE,
} from './sign';
export type {
  SessionSigner,
  SessionSignerConfig,
  AccessTokenJwtClaims,
  BlockExchangeBinding,
  BuzzPaymentAuthorization,
} from './sign';
export { createAuthMiddleware } from './middleware';
export type { AuthMiddlewareConfig } from './middleware';
export {
  createSessionRegistry,
  type SessionRegistry,
  type SessionRegistryConfig,
  type SessionRegistryRedis,
  type SessionKeys,
  type InvalidateInfo,
  impersonatorCutKey,
} from './session-registry';
export { SESSION_REGISTRY_KEYS } from './session-registry-keys';
export {
  familyId,
  familyClaims,
  IMPERSONATION_MAX_AGE_MS,
  SESSION_LINEAGE_MAX_AGE_MS,
} from './family';
export type { FamilyClaims } from './family';
export {
  cookiePrefix,
  isSecureCookie,
  sessionCookieName,
  deviceCookieName,
  legacySessionCookieName,
  allCookieNames,
  sessionCookieMode,
  siteCookieMode,
  legacyCookieReadEnabled,
  hostOnlySite,
  otherSlotExpiries,
  siteCookieHeader,
  siteCookieJar,
  cookiePairName,
  expireCookie,
  hostSessionCookieName,
  hostDeviceCookieName,
  sessionCookieNameForSlot,
  deviceCookieNameForSlot,
  readSessionToken,
  readDeviceId,
  rollSlot,
  parseCookieHeader,
  registrableDomain,
  type CookieSlot,
  type CookieRead,
  type CookieReadOptions,
} from './cookies';
export {
  readReturnUrl,
  readSync,
  isSafeReturnTarget,
  isCivitaiOrigin,
  buildPostLoginRedirect,
  type ReturnTargetOptions,
} from './redirect';
export { safeReturnPath } from './return-path';
export {
  createTrustedDomainRegistry,
  type TrustedDomain,
  type TrustedDomainRegistry,
  type TrustedDomainRegistryConfig,
} from './trusted-domains';
export * from './constants';
export { firstPartyClientId, FIRST_PARTY_ID_PREFIX, SPOKE_CALLBACK_PATH } from './first-party'; // shared first-party client-id contract (hub + spoke; pure, browser-safe)
export { spokeLogout, spokeLogoutCookies } from './spoke-logout';
export type { SpokeLogoutOptions } from './spoke-logout';
export {
  hubLoginUrl,
  hubLogoutUrl,
  switchAccountUrl,
  type ProviderId,
  type HubLoginUrlOptions,
} from './providers';
export { appRole, appRoles, hasAppRole, APP_ROLE_SEPARATOR } from './roles'; // app-namespaced role helpers (read SessionUser.roles by prefix)
export type { SessionUser, SessionClaims } from './types';
export * from './app-token';
export * from './service-token';
export * from './session-exchange-client';
export * from './token-claims';
export {
  allowsModeratorWriteKeys,
  isSystemAccountMeta,
  parseMeta,
  SYSTEM_ACCOUNT_META,
} from './system-account'; // User.meta marker for API-key-only accounts (hub refuses sign-in, no onboarding bonus)
