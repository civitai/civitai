import type { Logger } from '@civitai/next-axiom';
import { AppDeveloperTermsNotAcceptedError } from '~/shared/constants/app-developer-terms.constants';
import { ReplaceDuringApproveError } from '~/shared/utils/publish-request-replaced';
import { withAxiom } from '@civitai/next-axiom';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { SessionUser } from '~/types/session';
import { authenticateRequestBearer } from '~/server/auth/api-key-auth-throttle';
import { recordPersonalApiKeyAuthentication } from '~/server/auth/api-key-client-signals';
import {
  ACTIONS_SUBMIT_KEY_SCOPE_REFUSED,
  isAppBlocksAuthorCredentialRefusal,
  isPersonalUserKey,
  personalKeyScopeMaySubmitApps,
} from '~/server/auth/full-user-credential';
import {
  submitVersionParseErrorMessage,
  submitVersionSchema,
} from '~/server/schema/blocks/publish-request.schema';
import { isAppBlocksAuthorEnabled, isAppBlocksEnabled } from '~/server/services/app-blocks-flag';
import { sendSubmitRateLimited, takeSubmitSlot } from '~/server/services/blocks/submit-rate-limit';
import { respondUnlessAppBlocksAuthorCredential } from '~/server/utils/require-full-scope-session';
import { APPS_RESTRICTED_MESSAGE } from '~/shared/constants/app-submit.constants';
import type { GithubActionsOidcRefusal } from '~/server/services/blocks/github-actions-oidc-refusal';

type AxiomAPIRequest = NextApiRequest & { log: Logger };

/**
 * TOKEN-AUTHENTICATED bundle-submit route for the `civitai` CLI's `app submit`.
 *
 * This is a SECOND auth front-door to the SAME publish flow as the session
 * route at `src/pages/api/blocks/submit-version.ts` (a signed-in browser's), for a
 * headless CLI, which sends no Origin and holds the `civitai login` OAuth token. It reads
 * `Authorization: Bearer <token>`, resolves the token → user via
 * the EXISTING API-key infrastructure (`getSessionFromBearerToken`, the same
 * helper that backs `/api/v1/*` REST auth and the retool bearer endpoint), then
 * applies the SAME gates the session route applies and calls the SAME
 * `submitVersion` service UNCHANGED. The publish logic is not forked.
 *
 * ## Gate posture
 *   - Auth: a bearer credential resolved by `getSessionFromBearerToken` (the
 *     `ApiKey` table — NO new key system).
 *   - Token type: ONLY the `civitai login` OAuth token — issued to the first-party
 *     `civitai-cli` client and carrying `TokenScope.AppBlocksSubmit` — passes
 *     (`appBlocksAuthorCredentialRefusal`). A personal API key of any scope, Full
 *     included, and any other OAuth client's token are refused 403.
 *   - The one exception, submits from GitHub Actions (`civitai/app-submit-action`): a personal
 *     API key that comes with a GitHub Actions OIDC token (`githubOidcToken`, flag
 *     `app-blocks-oidc-verified-submit`) is passed to `submitVersion` as
 *     `actionsSubmitCredential`, which decides it by the same rule once the bundle names its
 *     app: the verified token must be from the repository the app's owner linked. No other
 *     route takes this exception.
 *   - Feature flag: `isAppBlocksEnabled({ user })` evaluated WITH the resolved
 *     user's context (mirrors the session route + `enforceAppBlocksFlag`).
 *   - Author: the resolved user must not be banned and must hold the authoring
 *     capability (`isAppBlocksAuthorEnabled`: the `app-blocks-author` Flipt cohort,
 *     with moderators always in).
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

/** A GitHub Actions OIDC token refusal: its status, code and reason, never the token. */
function sendOidcRefusal(res: NextApiResponse, err: GithubActionsOidcRefusal): void {
  res.status(err.status).json({
    message: err.message,
    code: 'github_oidc_token_rejected',
    reason: err.reason,
  });
}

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
  const session = await authenticateRequestBearer(req, apiKey);
  recordPersonalApiKeyAuthentication(req, session, { token: apiKey, transport: 'header' });
  if (!session?.user) {
    res.status(401).json({ message: 'Invalid API key' });
    return;
  }
  const user = session.user as SessionUser;

  // 1b. Credential gate (`appBlocksAuthorCredentialRefusal`); a personal key with a GitHub Actions
  // token (flag on) is decided by `submitVersion` once the bundle names its app.
  // The verified-submit flag is read once, here: off, a sent token is ignored everywhere below.
  // (The verifier module is loaded only when a token was sent.)
  const rawOidcToken: unknown = req.body?.githubOidcToken;
  const oidc =
    typeof rawOidcToken === 'string' && rawOidcToken.length > 0
      ? {
          token: rawOidcToken,
          ...(await import('~/server/services/blocks/github-actions-oidc.service')),
        }
      : null;
  const oidcFlagOn = !!oidc && !!(await oidc.actionsOidcTokenForSubmit(user, oidc.token));
  const personalKeyFromActions = oidc !== null && oidcFlagOn && isPersonalUserKey(session);
  if (personalKeyFromActions && oidc) {
    if (!personalKeyScopeMaySubmitApps(session)) {
      res.status(403).json({ message: ACTIONS_SUBMIT_KEY_SCOPE_REFUSED });
      return;
    }
    // Check the token before the submit quota below is spent, so a key without a valid token
    // cannot use up its account's submits.
    try {
      await oidc.preverifyGithubActionsOidcToken(oidc.token);
    } catch (err) {
      if (oidc.isGithubActionsOidcRefusal(err)) return sendOidcRefusal(res, err);
      throw err;
    }
  } else if (!respondUnlessAppBlocksAuthorCredential(res, session)) return;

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
      // Never a moderator override: neither credential this route accepts carries one.
      submitterIsModerator: false,
      submitAuth: (
        await import('~/server/services/blocks/first-party-autoship.logic')
      ).submitAuthFromCredential({ apiKeyId: undefined, subject: undefined }, null, {
        bearer: true,
        oidc: oidc !== null,
      }),
      // A personal key from GitHub Actions: decided in the service (see step 1b).
      ...(personalKeyFromActions ? { actionsSubmitCredential: session } : {}),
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
      // GitHub Actions OIDC token: dropped unless the flag read in step 1b is on, so with the flag
      // off it is never verified or stored.
      githubOidcToken: oidcFlagOn ? parsed.data.githubOidcToken : undefined,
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
    // A personal API key's GitHub Actions submit the credential rule refused (no linked
    // repository, or a different one): 403, as the gate in step 1b answers.
    if (isAppBlocksAuthorCredentialRefusal(err)) {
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
    if (isGithubActionsOidcRefusal(err)) return sendOidcRefusal(res, err);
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
