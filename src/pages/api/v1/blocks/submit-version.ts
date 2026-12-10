import type { Logger } from '@civitai/next-axiom';
import { AppDeveloperTermsNotAcceptedError } from '~/shared/constants/app-developer-terms.constants';
import { ReplaceDuringApproveError } from '~/shared/utils/publish-request-replaced';
import { withAxiom } from '@civitai/next-axiom';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { SessionUser } from '~/types/session';
import { getSessionFromBearerToken } from '~/server/auth/bearer-token';
import { recordPersonalApiKeyAuthentication } from '~/server/auth/api-key-client-signals';
import { withModeratorRightsFor } from '~/server/auth/full-user-credential';
import {
  submitVersionParseErrorMessage,
  submitVersionSchema,
} from '~/server/schema/blocks/publish-request.schema';
import { isAppBlocksAuthorEnabled, isAppBlocksEnabled } from '~/server/services/app-blocks-flag';
import { sendSubmitRateLimited, takeSubmitSlot } from '~/server/services/blocks/submit-rate-limit';
import {
  APP_BLOCKS_CLI_KEY_REFUSED,
  checkAppBlocksCliCredential,
} from '~/server/auth/bearer-scope-tighten';
import { APPS_RESTRICTED_MESSAGE } from '~/shared/constants/app-submit.constants';

type AxiomAPIRequest = NextApiRequest & { log: Logger };

/**
 * TOKEN-AUTHENTICATED bundle-submit route for the `civitai` CLI's `app submit`.
 *
 * This is a SECOND auth front-door to the SAME publish flow as the session
 * route at `src/pages/api/blocks/submit-version.ts` (a signed-in browser's), for a
 * headless CLI, which sends no Origin and may hold a scoped OAuth token. It accepts
 * `Authorization: Bearer <civitai API key>`, resolves the key → user via
 * the EXISTING API-key infrastructure (`getSessionFromBearerToken`, the same
 * helper that backs `/api/v1/*` REST auth and the retool bearer endpoint), then
 * applies the SAME gates the session route applies and calls the SAME
 * `submitVersion` service UNCHANGED. The publish logic is not forked.
 *
 * ## Gate posture
 *   - Auth: a valid civitai API key OR OAuth-issued token (both resolved by
 *     `getSessionFromBearerToken`, which hashes the credential with the same
 *     `generateSecretHash` the public REST API uses and looks it up in the
 *     `ApiKey` table — NO new key system).
 *   - Token type: a Full Access personal key passes; any other personal key passes
 *     unless the `bearer-scope-tighten` flag enforces (`checkAppBlocksCliCredential`). An
 *     OAuth-client-issued token passes ONLY if it carries the dedicated
 *     `TokenScope.AppBlocksSubmit` bit. That scope is opt-in, off-by-default, and
 *     EXCLUDED from `TokenScope.Full`, so only a client that explicitly lists it
 *     in `allowedScopes` and a user who explicitly consented can mint such a
 *     token (the first-party `civitai-cli` client is provisioned with it). An
 *     un-scoped OAuth token is rejected 403.
 *   - Feature flag: `isAppBlocksEnabled({ user })` evaluated WITH the resolved
 *     user's context (mirrors the session route + `enforceAppBlocksFlag`).
 *   - Author: the resolved user must not be banned and must hold the authoring
 *     capability (`isAppBlocksAuthorEnabled`: the `app-blocks-author` Flipt cohort,
 *     with moderators always in), on BOTH the personal-key and OAuth-token paths.
 *
 * ## Why no CSRF / Origin check here (unlike the session route)
 * The session route guards Origin because it takes the session COOKIE: a logged-in
 * author's browser would attach it to a cross-site form POST (CSRF).
 * THIS route is BEARER-authed — the credential travels in an `Authorization`
 * header that a cross-site HTML form cannot set and the browser never attaches
 * automatically, so there is no ambient-authority/CSRF surface. The Origin guard
 * is therefore intentionally OMITTED (it would also break the headless CLI, which
 * sends no Origin).
 *
 * Body `{ bundleBase64: "<base64 zip>" }`, same ~72 MiB body ceiling +
 * MAX_BUNDLE_SIZE_BYTES schema cap as the session route. Returns
 * `{ publishRequestId, slug, version, status, listing }`, where `listing` is the store
 * listing's readiness (`SubmitListingReadiness`: `approvalBlocked`, `missing`, `nextStep`,
 * `problems`) or `null`.
 */
export const config = {
  api: {
    bodyParser: {
      // Match the session route: a 50 MiB ZIP base64-encodes to ~67 MiB JSON.
      // The schema-level cap (MAX_BUNDLE_SIZE_BYTES) is enforced below and the
      // service re-checks the decoded buffer size.
      sizeLimit: '72mb',
    },
  },
};

function clientIp(req: NextApiRequest): string {
  const xff = req.headers['x-forwarded-for'];
  const first = Array.isArray(xff) ? xff[0] : xff?.split(',')[0];
  return (first ?? req.socket?.remoteAddress ?? 'unknown').trim();
}

export default withAxiom(async (req: AxiomAPIRequest, res: NextApiResponse) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ message: 'Method not allowed' });
    return;
  }

  // 1. Auth — Bearer API key resolves to a Civitai user via the existing
  // API-key infrastructure (same helper as the public REST API / retool route).
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
    res.status(401).json({ message: 'Missing or malformed Bearer token' });
    return;
  }
  const apiKey = authHeader.slice('bearer '.length).trim();
  if (!apiKey) {
    res.status(401).json({ message: 'Missing or malformed Bearer token' });
    return;
  }
  const session = await getSessionFromBearerToken(apiKey);
  recordPersonalApiKeyAuthentication(req, session);
  if (!session?.user) {
    res.status(401).json({ message: 'Invalid API key' });
    return;
  }
  const user = session.user as SessionUser;

  // 1b. Token-type gate — accept EITHER a personal API key OR a scoped OAuth
  // token. `getSessionFromBearerToken` (src/server/auth/bearer-token.ts)
  // sets `subject = { type: 'oauth', id: clientId }` IFF the resolved `ApiKey`
  // row has a non-null `clientId` (minted for an OAuth client a user
  // authorized), and `{ type: 'apiKey', id }` for a user-type personal-access
  // key.
  //
  //  - PERSONAL key (`subject.type !== 'oauth'`, i.e. clientId == null): a Full Access key
  //    passes; a narrower one passes unless `bearer-scope-tighten` enforces. The downstream
  //    author + flag gates still apply.
  //
  //  - OAUTH token (`subject.type === 'oauth'`): pass ONLY if the token carries
  //    the dedicated `TokenScope.AppBlocksSubmit` bit. `oauthClient.create` is an
  //    open `protectedProcedure` (any logged-in user can register a client), so
  //    we must NOT accept arbitrary OAuth tokens: a third-party app a mod
  //    authorizes for some unrelated scope would otherwise be able to publish App
  //    Blocks attributed to that mod (a consent escalation). `AppBlocksSubmit` is
  //    opt-in, off-by-default, and EXCLUDED from `TokenScope.Full` (see
  //    token-scope.constants.ts), so only a client that explicitly lists it in
  //    `allowedScopes` AND a user who explicitly consented to it can mint a token
  //    that reaches here. The first-party `civitai-cli` client is provisioned
  //    with exactly `UserRead | AppBlocksSubmit`.
  //
  // The moderator + not-banned gate (step 2) applies to BOTH paths — a scoped
  // OAuth token from a NON-moderator is still rejected there. Ordered after auth
  // (401) and before the mod gate so an un-scoped OAuth key gets 403, never a leak.
  const credentialCheck = await checkAppBlocksCliCredential(
    '/api/v1/blocks/submit-version',
    session
  );
  if (credentialCheck !== 'ok') {
    res.status(403).json({
      message:
        credentialCheck === 'oauth-refused'
          ? 'Submitting an App requires a personal API key or an OAuth token with the Apps submit scope'
          : APP_BLOCKS_CLI_KEY_REFUSED,
    });
    return;
  }

  // 2. Author gate — App Blocks authoring is capability-gated on the dedicated
  // `app-blocks-author` flag (static fallback mod-only), so a curated non-mod
  // cohort can submit. A BANNED account is always rejected regardless of the
  // capability. Resolve before touching the heavy body so a non-author key never
  // costs a decode. (This is AUTHZ; the `isAppBlocksEnabled` kill-switch below
  // is a separate gate.)
  if (user.bannedAt) {
    res.status(403).json({ message: APPS_RESTRICTED_MESSAGE });
    return;
  }
  if (!(await isAppBlocksAuthorEnabled({ user }))) {
    res.status(403).json({ message: APPS_RESTRICTED_MESSAGE });
    return;
  }

  // 3. Feature flag — evaluated WITH the authenticated user's context so the
  // `moderators`-segmented flag resolves ON for them (mirrors the session route
  // + enforceAppBlocksFlag). 503 when off.
  if (!(await isAppBlocksEnabled({ user }))) {
    res.status(503).json({ message: 'Apps are not enabled' });
    return;
  }

  // 4. Bundle storage must be configured (parity with the session route).
  const { env } = await import('~/env/server');
  if (!env.BUNDLE_S3_ENDPOINT || !env.BUNDLE_S3_BUCKET) {
    res.status(412).json({ message: 'Bundle storage not configured in this environment' });
    return;
  }

  // 5. Rate limit — per USER (shared with the session route's `user:<id>` bucket, so minting or
  // rotating keys cannot widen the window) AND per API key (client-IP fallback). Each is
  // `SET NX EX` + `INCR` in one MULTI: the key is always created with its TTL, so a crash between
  // INCR and EXPIRE can't strand a TTL-less counter.
  // F3 + #28: the limiter fails CLOSED (a Redis throw, a hang past the sys read deadline, or a
  // malformed counter is a 503, never a silent bypass). See `takeSubmitSlot`.
  const keySubject = session.apiKeyId ? `key:${session.apiKeyId}` : `ip:${clientIp(req)}`;
  for (const rateSubject of [`user:${user.id}`, keySubject]) {
    const slot = await takeSubmitSlot(rateSubject, user);
    if (!slot.ok && slot.reason !== 'limited') {
      req.log?.warn(
        slot.reason === 'unavailable'
          ? 'blocks/submit-version: rate limiter threw; failing closed'
          : 'blocks/submit-version: rate-limit counter malformed; failing closed',
        { rateSubject }
      );
      res.status(503).json({ message: 'Rate limiter unavailable; please retry' });
      return;
    }
    if (!slot.ok) {
      sendSubmitRateLimited(res, slot);
      return;
    }
  }

  // 6. Validate the JSON body (same schema as the session route: bundleBase64
  // with the MAX_BUNDLE_SIZE_BYTES pre-decode cap).
  const parsed = submitVersionSchema.safeParse(req.body);
  if (!parsed.success) {
    // Names the offending field when the failure is confined to the #4059
    // provenance fields; still exactly 'Invalid bundle payload' for a bundle
    // problem. This is the route the CLI actually posts to, so an unnamed
    // rejection here is the one that costs an author a debugging session.
    res.status(400).json({ message: submitVersionParseErrorMessage(parsed.error) });
    return;
  }

  // 7. Decode the bundle bytes (cheap pre-decode cap already applied; the
  // service re-checks the real post-decode buffer size).
  let bundleBuffer: Buffer;
  try {
    bundleBuffer = Buffer.from(parsed.data.bundleBase64, 'base64');
  } catch (err) {
    res
      .status(400)
      .json({ message: `bundleBase64 is not valid base64: ${(err as Error).message}` });
    return;
  }

  // 8. Hand off to the SAME submitVersion service the session route uses — the
  // publish logic is not forked; this route is only a second auth front-door.
  try {
    const { submitVersion } = await import('~/server/services/blocks/publish-request.service');
    const result = await submitVersion({
      bundleBuffer,
      submittedByUserId: user.id,
      // Moderator overrides (another owner's app) only through a key withModeratorRightsFor spares.
      submitterIsModerator: !!withModeratorRightsFor(user, session)?.isModerator,
      // #4059 — pass the client's provenance CLAIM through untouched. Absent
      // stays absent; the service must not invent a value.
      sourceCommit: parsed.data.sourceCommit,
      sourceDirty: parsed.data.sourceDirty,
      // `--allow-outdated-sdk`: the client's claim, recorded for the moderator (never a gate).
      sdkFloorOverride: parsed.data.sdkFloorOverride,
      // `--allow-unmerged-platform-update`: queue a bundle that lacks an unshipped staff platform
      // update (recorded for the moderator); absent, such a bundle is refused 409.
      allowUnmergedPlatformUpdate: parsed.data.allowUnmergedPlatformUpdate,
      // The developer's "What's new"; optional, screened and stored by the service.
      changelog: parsed.data.changelog,
      // GitHub Actions OIDC token: dropped here unless `app-blocks-oidc-verified-submit` is on
      // for this submitter, so with the flag off it is never verified or stored.
      // (The verifier module is loaded only when a token was sent.)
      githubOidcToken: parsed.data.githubOidcToken
        ? await (
            await import('~/server/services/blocks/github-actions-oidc.service')
          ).actionsOidcTokenForSubmit(user, parsed.data.githubOidcToken)
        : undefined,
    });
    // The service returns a richer object; the CLI contract is the stable subset (plus the
    // listing readiness, so `civitai app submit` can say what a moderator will need).
    // `status` is always 'pending' for a fresh submission (mod review queue).
    res.status(200).json({
      publishRequestId: result.publishRequestId,
      slug: result.slug,
      version: result.version,
      status: 'pending',
      listing: result.listing ?? null,
      storageMigrationWarnings: result.storageMigrationWarnings ?? [],
      // Never refuses: notes the developer may act on (`submitAdvisories`), `[]` when none.
      advisories: result.advisories ?? [],
      // Only when a GitHub Actions token was verified: whether its run was stored.
      ...(result.actionsRunSourceRecorded === undefined
        ? {}
        : { actionsRunSourceRecorded: result.actionsRunSourceRecorded }),
      // The author's own version in review that this submission replaced, when there was one.
      ...(result.replaced ? { replaced: result.replaced } : {}),
    });
  } catch (err) {
    // The service throws plain Errors with human-readable messages (bundle too
    // large, missing manifest, invalid blockId/version/name, etc). Surface as
    // 400 so the CLI can print them — parity with the session route.
    // The version this would replace is being approved right now: nothing changed; submit again.
    if (err instanceof ReplaceDuringApproveError) {
      res.status(409).json({ message: err.message, code: err.code });
      return;
    }
    if (err instanceof AppDeveloperTermsNotAcceptedError) {
      res.status(403).json({ message: err.message });
      return;
    }
    // A bundle that lacks a staff platform update no approved version has shipped, sent without
    // the override: 409, with each update (id, reason, by, paths) for the client to show.
    const { isPlatformUpdateMissingRefusal } = await import(
      '~/server/services/blocks/platform-update-bundle-check'
    );
    if (isPlatformUpdateMissingRefusal(err)) {
      res.status(err.status).json({ message: err.message, code: err.code, details: err.details });
      return;
    }
    // A GitHub Actions OIDC token that failed verification: 400 (fix the pipeline) or 503 (GitHub's
    // keys or the replay store did not answer; re-run). The message never contains the token.
    const { isGithubActionsOidcRefusal } = await import(
      '~/server/services/blocks/github-actions-oidc-refusal'
    );
    if (isGithubActionsOidcRefusal(err)) {
      res.status(err.status).json({
        message: err.message,
        code: 'github_oidc_token_rejected',
        reason: err.reason,
      });
      return;
    }
    const [
      { isStorageMigrationRefusal },
      { isStorageHookRefusal },
      { isManifestValidationRefusal },
      { isModuleGraphRefusal },
      { storageExtendsErrorsOf },
    ] = await Promise.all([
      import('~/server/services/apps/storage-schema-migrations'),
      import('~/server/services/apps/storage-hooks'),
      import('~/server/services/blocks/manifest-submit-validation'),
      import('~/server/services/blocks/bundle-module-graph'),
      import('~/server/services/apps/storage-extends'),
    ]);
    // A schema-migration refusal also carries the structured list (collection, pointer,
    // keyword, old → new) so a client can show each breaking change.
    const storageExtendsErrors = storageExtendsErrorsOf(err);
    res.status(400).json({
      message: (err as Error).message,
      ...(isStorageMigrationRefusal(err) ? { storageBreakingChanges: err.breaking } : {}),
      // A permission-hook refusal carries one entry per refused hook (collection, file, reason).
      ...(isStorageHookRefusal(err) ? { storageHookErrors: err.problems } : {}),
      // A manifest the approve-time validator refuses carries every validator error.
      ...(isManifestValidationRefusal(err) ? { manifestErrors: err.errors } : {}),
      // A module-graph refusal carries every import that would not load (importer, specifier).
      ...(isModuleGraphRefusal(err) ? { moduleGraphErrors: err.problems } : {}),
      // An extension refusal carries one entry per refused `extends` (collection, reason), whether
      // the manifest validator or the stored-manifest check refused it.
      ...(storageExtendsErrors ? { storageExtendsErrors } : {}),
    });
  }
});
