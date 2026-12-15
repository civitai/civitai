import { constants } from '~/server/common/constants';
import {
  hasScope,
  parseTokenScope,
  TokenScope,
  TokenScopePresets,
} from '~/shared/constants/token-scope.constants';
import { ApiKeyType } from '~/shared/utils/prisma/enums';
import {
  isIssuedActionsSubmitGrant,
  sameActionsRepository,
  type ActionsSubmitGrant,
} from '~/server/auth/actions-submit-grant';

export type BearerCredential = {
  apiKeyType?: ApiKeyType | null;
  subject?: { type: 'apiKey' | 'oauth'; id: number | string } | null;
  tokenScope?: bigint | null;
};

/**
 * The one bearer credential accepted where a full user credential is required: a full-scope
 * personal (`User`) key not issued to an OAuth client.
 *
 * Callers decide first whether a bearer credential was presented at all; a browser session has
 * none and is allowed without calling this.
 */
export function isFullScopeUserKey(credential: BearerCredential | null | undefined): boolean {
  return (
    credential?.apiKeyType === ApiKeyType.User &&
    credential.subject?.type === 'apiKey' &&
    credential.tokenScope === TokenScope.Full
  );
}

/**
 * Whether a resolved credential (tRPC ctx or `getRequestCredential`) came from a bearer key or token
 * rather than a browser session. `tokenScope` is not a marker: createContext defaults it to Full for
 * sessions.
 */
export function presentsBearerCredential(
  ctx: BearerCredential & { apiKeyId?: number | null }
): boolean {
  return ctx.apiKeyId != null || ctx.subject != null || ctx.apiKeyType != null;
}

/** Whether the request came from a session or carries a bearer credential `isFullScopeUserKey` accepts. */
export function isSessionOrFullUserKey(ctx: BearerCredential & { apiKeyId?: number | null }) {
  return !presentsBearerCredential(ctx) || isFullScopeUserKey(ctx);
}

/**
 * The OAuth clients whose access tokens may act as an App Blocks author: the first-party `civitai`
 * CLI's (`civitai login`). Another client's token is refused even when it carries
 * `AppBlocksSubmit`.
 */
export const APP_BLOCKS_AUTHOR_OAUTH_CLIENT_IDS: ReadonlySet<string> = new Set(['civitai-cli']);

/** The refusal for a personal API key (any scope, Full included) on an App Blocks author action. */
export const APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED =
  "Personal API keys can't submit or manage apps or request App Blocks access. Run `civitai login` (or use the website) and try again.";

/** The refusal for a personal API key (any scope, Full included) creating, changing or deleting keys. */
export const API_KEY_MANAGEMENT_PERSONAL_KEY_REFUSED =
  "Personal API keys can't create, change or delete API keys. Sign in on the website to manage your keys.";

/** The refusal for a personal API key changing a connected app's spend limit or revoking it. */
export const CONNECTED_APP_MANAGEMENT_PERSONAL_KEY_REFUSED =
  "Personal API keys can't change or revoke connected apps. Sign in on the website to manage them.";

/**
 * The refusal for a personal API key submitting from GitHub Actions to an app whose owner has
 * linked no repository (`authorizeActionsRunSubmit` records the run's repository for the owner to
 * confirm).
 */
export const ACTIONS_SUBMIT_REPOSITORY_NOT_LINKED =
  "This app isn't linked to a GitHub repository, so a personal API key can't submit it from GitHub Actions. The app's owner can link this workflow's repository on the app's edit page, then re-run the workflow.";

/**
 * The refusal for a personal API key submitting from GitHub Actions to an app that does not exist
 * yet (its first version): there is no app to link a repository to, so nothing is recorded.
 */
export const ACTIONS_SUBMIT_APP_NOT_CREATED =
  "This app doesn't exist yet. Submit its first version with `civitai login` or on the website, then link this repository on the app's edit page to submit from GitHub Actions.";

/** The refusal for a personal API key submitting from a GitHub repository other than the linked one. */
export const ACTIONS_SUBMIT_REPOSITORY_MISMATCH =
  "This workflow's GitHub repository isn't the one linked to this app, so a personal API key can't submit it from here. Submit from the linked repository, or have the app's owner change the link on the app's edit page.";

/** The refusal for a personal API key too narrow to submit apps, even from GitHub Actions. */
export const ACTIONS_SUBMIT_KEY_SCOPE_REFUSED =
  "This API key can't submit apps from GitHub Actions. Use a Full Access key, or one with the Apps submit permission.";

/** The refusal for any other bearer credential (another app's token, a system key). */
export const APP_BLOCKS_AUTHOR_CREDENTIAL_REFUSED =
  'App Blocks author actions need a signed-in session or a `civitai login` token. Run `civitai login` (or use the website) and try again.';

/**
 * The credential `appBlocksAuthorCredentialRefusal` judges. `actionsSubmitGrant` is set by ONE
 * caller only, `authorizeActionsRunSubmit` on `POST /api/v1/blocks/submit-version`, after it
 * verified a GitHub Actions OIDC token; no other route or procedure sets it, so for them the
 * exception below cannot apply.
 */
export type AppBlocksAuthorCredential = BearerCredential & {
  apiKeyId?: number | null;
  actionsSubmitGrant?: ActionsSubmitGrant;
};

/**
 * The ONE rule for which credentials may perform App Blocks author actions: `null` when allowed,
 * else the refusal message. Allowed: a browser session, or a `civitai login` token
 * (`isAppBlocksAuthorOauthToken`). Everything else is refused, with one exception: a personal API
 * key whose scope may submit apps (`personalKeyScopeMaySubmitApps`), carrying an
 * `actionsSubmitGrant` whose verified GitHub Actions run is from the app's linked repository
 * (repository id AND owner id). Only the bundle-submit route attaches a grant.
 */
export function appBlocksAuthorCredentialRefusal(
  ctx: AppBlocksAuthorCredential,
  personalKeyRefusal: string = APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED
): string | null {
  if (!presentsBearerCredential(ctx) || isAppBlocksAuthorOauthToken(ctx)) return null;
  const personalKey = isPersonalUserKey(ctx);
  if (personalKey && ctx.actionsSubmitGrant !== undefined) {
    if (!personalKeyScopeMaySubmitApps(ctx)) return ACTIONS_SUBMIT_KEY_SCOPE_REFUSED;
    return actionsSubmitGrantRefusal(ctx.actionsSubmitGrant);
  }
  return personalKey ? personalKeyRefusal : APP_BLOCKS_AUTHOR_CREDENTIAL_REFUSED;
}

/** The exception's own test: `null` when the grant's verified run is from the linked repository. */
function actionsSubmitGrantRefusal(grant: ActionsSubmitGrant): string | null {
  if (!isIssuedActionsSubmitGrant(grant)) return APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED;
  if (!grant.linked) return ACTIONS_SUBMIT_REPOSITORY_NOT_LINKED;
  return sameActionsRepository(grant.run, grant.linked) ? null : ACTIONS_SUBMIT_REPOSITORY_MISMATCH;
}

/**
 * A refusal by `appBlocksAuthorCredentialRefusal` thrown from inside a service (the GitHub Actions
 * submit is decided after the bundle names its app): the routes answer it 403 with `message`.
 */
export class AppBlocksAuthorCredentialRefusal extends Error {
  readonly status = 403 as const;
  constructor(message: string) {
    super(message);
    this.name = 'AppBlocksAuthorCredentialRefusal';
  }
}

export function isAppBlocksAuthorCredentialRefusal(
  err: unknown
): err is AppBlocksAuthorCredentialRefusal {
  return err instanceof AppBlocksAuthorCredentialRefusal;
}

/**
 * Whether a key's scope may submit apps at all: Full Access, or a scope carrying `AppBlocksSubmit`
 * (which `Full` excludes). The GitHub Actions exception requires it on top of the linked repository.
 */
export function personalKeyScopeMaySubmitApps(credential: BearerCredential): boolean {
  const scope = credential.tokenScope ?? null;
  return (
    scope === TokenScope.Full || (scope !== null && hasScope(scope, TokenScope.AppBlocksSubmit))
  );
}

/** Whether the credential is a personal (`User`) API key not issued to an OAuth client. */
export function isPersonalUserKey(credential: BearerCredential | null | undefined): boolean {
  return credential?.apiKeyType === ApiKeyType.User && credential.subject?.type !== 'oauth';
}

/**
 * The one bearer credential `appBlocksAuthorCredentialRefusal` accepts: an OAuth access token issued
 * to a client in `APP_BLOCKS_AUTHOR_OAUTH_CLIENT_IDS` that carries `AppBlocksSubmit`.
 */
export function isAppBlocksAuthorOauthToken(credential: BearerCredential): boolean {
  return (
    credential.apiKeyType === ApiKeyType.Access &&
    credential.subject?.type === 'oauth' &&
    APP_BLOCKS_AUTHOR_OAUTH_CLIENT_IDS.has(String(credential.subject.id)) &&
    hasScope(credential.tokenScope ?? 0n, TokenScope.AppBlocksSubmit)
  );
}

/** Whether `appBlocksAuthorCredentialRefusal` allows the credential. */
export function mayAuthorAppBlocks(ctx: BearerCredential & { apiKeyId?: number | null }) {
  return appBlocksAuthorCredentialRefusal(ctx) === null;
}

export type CredentialViews = ReturnType<typeof credentialViews>;

/**
 * The views a request may read content with: a moderator's only for a moderator, and the owner's
 * only on a session or a full-access key. A scoped key or an app token gets neither. The image,
 * post and collection feeds default to neither, so a caller passes these to get either.
 */
export function credentialViews(
  ctx: BearerCredential & { apiKeyId?: number | null; user?: { isModerator?: boolean } | null }
) {
  const full = isSessionOrFullUserKey(ctx);
  return { asModerator: !!ctx.user?.isModerator && full, asOwner: full };
}

/** The moderator a moderator-only editor read is for, with the owner view `credentialViews` gives. */
export function editorViewer(
  ctx: BearerCredential & { apiKeyId?: number | null; user: { id: number } }
) {
  return { userId: ctx.user.id, asOwner: isSessionOrFullUserKey(ctx) };
}

/**
 * The viewer an owner-or-moderator check reads: the request's user on a session or a full-access
 * key, or a moderator whose rights the credential kept (`withTrpcModeratorView` or
 * `withModeratorRightsFor` already ran on the user). Anyone else on any other key reads as no one.
 */
export function ownerOrModeratorViewer<T extends { isModerator?: boolean | null }>(
  ctx: BearerCredential & { apiKeyId?: number | null; user?: T | null }
): T | undefined {
  return ownerViewOrModerator(ctx.user, isSessionOrFullUserKey(ctx));
}

/**
 * `ownerOrModeratorViewer` for a caller holding the user and an owner-view flag (a credential
 * gate's `ownerView`, or `credentialViews(ctx).asOwner`) rather than the request.
 */
export function ownerViewOrModerator<T extends { isModerator?: boolean | null }>(
  user: T | null | undefined,
  ownerView: boolean
): T | undefined {
  return user && (ownerView || user.isModerator) ? user : undefined;
}

/**
 * The owner id an ownership check reads, for a caller holding the user and the request's
 * `credentialViews(ctx).asOwner` rather than the request itself: without the owner's view the
 * user is no owner. Callers with the request use `ownerOrModeratorViewer(ctx)?.id`.
 */
export function ownerViewerId(userId: number | undefined, ownerView: boolean) {
  return ownerView ? userId : undefined;
}

/**
 * Whether a moderator presenting this bearer credential loses moderator rights: they come only
 * through a full-scope personal key. The internal system account keeps its rights by id on its own
 * keys only while their scope is a non-empty part of `TokenScopePresets.ReadOnly`: any bit outside
 * it, or no bit at all, takes them away.
 */
export function withholdsModerator(
  user: { id: number; isModerator?: boolean | null },
  credential: BearerCredential | null | undefined
): boolean {
  if (!user.isModerator || isFullScopeUserKey(credential)) return false;
  const scope = parseTokenScope(credential?.tokenScope);
  return !(
    user.id === constants.system.user.id &&
    credential?.subject?.type === 'apiKey' &&
    scope != null &&
    scope !== TokenScope.None &&
    hasScope(TokenScopePresets.ReadOnly, scope)
  );
}

/**
 * The viewer a REST request reads as: moderator rights come only with a browser session, a full-scope
 * personal key, or where `withholdsModerator` keeps them. tRPC uses `withTrpcModeratorView`.
 */
export function withModeratorRightsFor<T extends { id: number; isModerator?: boolean | null }>(
  user: T | undefined,
  credential: BearerCredential & { apiKeyId?: number | null }
): T | undefined {
  if (!user?.isModerator || isSessionOrFullUserKey(credential)) return user;
  return withholdsModerator(user, credential) ? { ...user, isModerator: false } : user;
}

/**
 * The viewer a tRPC ctx, caller or flag read sees: moderator rights come only with a browser session
 * or a full-scope personal key. REST viewers use `withModeratorRightsFor`.
 */
export function withTrpcModeratorView<T extends { isModerator?: boolean | null }>(
  user: T | undefined,
  credential: BearerCredential & { apiKeyId?: number | null }
): T | undefined {
  if (!user?.isModerator || isSessionOrFullUserKey(credential)) return user;
  return { ...user, isModerator: false };
}

/**
 * The account the App Blocks author capability and the blocks router's App Blocks flag reads are
 * evaluated for: the request's user as the session resolved it, before `withTrpcModeratorView`
 * withheld moderator rights.
 *
 * Read it ONLY for the author capability and the blocks router's flag reads. It is no moderator
 * check: `ctx.user.isModerator` is.
 *
 * A banned session reads as no one (`trpcViewer` moves it to `bannedUser`), except behind
 * `isAuthedAllowRestricted`, which restores it to `ctx.user`: put no author gate on such a
 * procedure without refusing banned accounts first.
 *
 * Its readers are a ledger (`no-unledgered-app-author-subject-read`): add one only for those.
 */
export function appBlocksAuthorAccount<T extends { id: number }>(ctx: {
  user?: T | null;
  appBlocksAuthorSubject?: T | null;
}): T | undefined {
  const user = ctx.user;
  if (!user) return undefined;
  const subject = ctx.appBlocksAuthorSubject;
  return subject && subject.id === user.id ? subject : user;
}
