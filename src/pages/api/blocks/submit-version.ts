import { createHash } from 'crypto';
import { TRPCError } from '@trpc/server';
import type { NextApiResponse } from 'next';
import { AppDeveloperTermsNotAcceptedError } from '~/shared/constants/app-developer-terms.constants';
import { ReplaceDuringApproveError } from '~/shared/utils/publish-request-replaced';
import { isProd } from '~/env/other';
import {
  submitVersionParseErrorMessage,
  submitVersionSchema,
} from '~/server/schema/blocks/publish-request.schema';
import { refuseWhileImpersonating } from '~/server/auth/refuse-while-impersonating';
import type { StaffActAsSubject } from '~/server/services/blocks/staff-act-as.service';
import { isAppBlocksAuthorEnabled, isAppBlocksEnabled } from '~/server/services/app-blocks-flag';
import { sendSubmitRateLimited, takeSubmitSlot } from '~/server/services/blocks/submit-rate-limit';
import { AuthedEndpoint } from '~/server/utils/endpoint-helpers';
import { isAllowedOriginRequest } from '~/server/utils/origin-helpers';
import { getRequestCredential } from '~/server/auth/request-credential';
import { withModeratorRightsFor } from '~/server/auth/full-user-credential';
import { respondUnlessAppBlocksAuthorCredential } from '~/server/utils/require-full-scope-session';
import { APPS_RESTRICTED_MESSAGE } from '~/shared/constants/app-submit.constants';

const SUBMIT_REFUSED = "App versions can't be submitted while impersonating";

/**
 * Dedicated upload route for the App Blocks W1 publish-request flow, for a SIGNED-IN BROWSER
 * (session cookie): App Assistant's Submit for review button posts here.
 *
 * The bundle is a base64-encoded ZIP (50 MiB max → ~67 MiB encoded), which
 * exceeds the shared tRPC body limit. Rather than raise the limit on the
 * single `/api/trpc/[trpc]` route — which would lift the cap for EVERY tRPC
 * call app-wide — the upload lives here so the 72 MiB body limit is isolated
 * to the one endpoint that needs it. The shared tRPC route stays at 17 MiB.
 *
 * It is the session front door to the SAME flow as the CLI's token route
 * (`src/pages/api/v1/blocks/submit-version.ts`), with the SAME gates, and it hands the bundle
 * to the SAME `submitVersion` service — nothing is published: every submission lands in the
 * moderator review queue as `pending`.
 *   - auth: a signed-in session, or the `civitai login` token (`respondUnlessAppBlocksAuthorCredential`);
 *     a personal API key of any scope, Full included, and any other app's token are refused,
 *   - not banned, and the authoring capability (`isAppBlocksAuthorEnabled`, mod floor) — the
 *     CLI route's step 2, verbatim,
 *   - gated on the appBlocks flag (503 when off, mirroring enforceAppBlocksFlag),
 *   - requires bundle storage to be configured,
 *   - the same per-subject rate limit (`takeSubmitSlot`), keyed on the user,
 *   - decodes + hands the buffer to the same `submitVersion` service.
 */
export const config = {
  api: {
    bodyParser: {
      // 50 MiB ZIP base64-encodes to ~67 MiB JSON, plus envelope overhead.
      // The schema-level cap (MAX_BUNDLE_SIZE_BYTES = 50 MiB) is enforced
      // below and re-checked in the service against the decoded buffer.
      sizeLimit: '72mb',
    },
  },
};

export default AuthedEndpoint(
  async (req, res: NextApiResponse, user, session) => {
    // CSRF guard. This raw route takes the session cookie (or the `civitai login`
    // token) and bypasses the tRPC pipeline, so it never gets
    // createContext's same-origin check; in prod a bearer caller without an
    // allowed Origin is refused too (no exemption, unlike createContext). With the
    // prod session cookie set to sameSite:'none', a cross-site HTML form POST
    // in a logged-in author's browser would otherwise submit a bundle with
    // their cookie. Mirror createContext's posture: in prod, require the
    // request to originate from an allowed host. The !isProd exemption keeps
    // local dev and tests (which send no Origin) working, identical to
    // createContext.
    if (isProd && !isAllowedOriginRequest(req)) {
      res.status(403).json({ message: 'Cross-origin request blocked' });
      return;
    }

    // The App Blocks author credential rule (`appBlocksAuthorCredentialRefusal`): a session, or
    // the `civitai login` token. A personal API key of any scope, Full included, and any other app's
    // token (App Assistant's included) are refused 403.
    if (!respondUnlessAppBlocksAuthorCredential(res, getRequestCredential(req), req)) return;
    let staffSubject: StaffActAsSubject | undefined;
    if (session?.impersonatedBy != null) {
      const { admitStaffSubmitVersion } = await import(
        '~/server/services/blocks/staff-act-as.service'
      );
      try {
        staffSubject = await admitStaffSubmitVersion({ ...session, user }, SUBMIT_REFUSED);
      } catch (e) {
        const unavailable = e instanceof TRPCError && e.code === 'SERVICE_UNAVAILABLE';
        if (unavailable) res.status(503).json({ message: e.message });
        else refuseWhileImpersonating(session, res, SUBMIT_REFUSED);
        return;
      }
    }

    // Author gate — identical to the CLI route: a banned account never, else the
    // `app-blocks-author` capability (static fallback mod-only). Before the flag and the body,
    // so a non-author never costs a decode.
    if (user.bannedAt || !(await isAppBlocksAuthorEnabled({ user }))) {
      res.status(403).json({ message: APPS_RESTRICTED_MESSAGE });
      return;
    }

    // H2: evaluate with the authenticated user's context so the
    // `moderators`-segmented flag resolves for them. Mirrors enforceAppBlocksFlag.
    if (!(await isAppBlocksEnabled({ user }))) {
      res.status(503).json({ message: 'Apps are not enabled' });
      return;
    }

    const { env } = await import('~/env/server');
    if (!env.BUNDLE_S3_ENDPOINT || !env.BUNDLE_S3_BUCKET) {
      res.status(412).json({ message: 'Bundle storage not configured in this environment' });
      return;
    }

    // Per user, as the CLI route's is per key; fails closed (`takeSubmitSlot`).
    const slot = await takeSubmitSlot(`user:${user.id}`, user);
    if (!slot.ok && slot.reason !== 'limited') {
      res.status(503).json({ message: 'Rate limiter unavailable; please retry' });
      return;
    }
    if (!slot.ok) {
      sendSubmitRateLimited(res, slot);
      return;
    }

    const parsed = submitVersionSchema.safeParse(req.body);
    if (!parsed.success) {
      // Names the offending field when the failure is confined to the #4059
      // provenance fields; still exactly 'Invalid bundle payload' for a bundle
      // problem. See submitVersionParseErrorMessage.
      res.status(400).json({ message: submitVersionParseErrorMessage(parsed.error) });
      return;
    }

    // Decode + validate the bundle bytes. The schema's pre-decode cap is a
    // cheap sanity check; the service re-checks against the real post-decode
    // buffer size.
    let bundleBuffer: Buffer;
    try {
      bundleBuffer = Buffer.from(parsed.data.bundleBase64, 'base64');
    } catch (err) {
      res
        .status(400)
        .json({ message: `bundleBase64 is not valid base64: ${(err as Error).message}` });
      return;
    }

    if (staffSubject) {
      const { recordStaffSubmitVersion } = await import(
        '~/server/services/blocks/staff-act-as.service'
      );
      try {
        const bundleSha256 = createHash('sha256').update(bundleBuffer).digest('hex');
        await recordStaffSubmitVersion(staffSubject, bundleSha256);
      } catch (e) {
        res.status(503).json({ message: e instanceof Error ? e.message : 'Audit unavailable' });
        return;
      }
    }

    try {
      const { submitVersion } = await import('~/server/services/blocks/publish-request.service');
      const result = await submitVersion({
        bundleBuffer,
        submittedByUserId: user.id,
        // Moderator overrides (another owner's app) only on a session: the `civitai login` token
        // carries no moderator rights here either (`withModeratorRightsFor`), as on the CLI route.
        // A view-as session never carries them, whoever is viewed.
        submitterIsModerator:
          session?.impersonatedBy == null &&
          !!withModeratorRightsFor(user, getRequestCredential(req))?.isModerator,
        ownerOnly: session?.impersonatedBy != null,
        submitAuth: (
          await import('~/server/services/blocks/first-party-autoship.logic')
        ).submitAuthFromCredential(getRequestCredential(req), session),
        // #4059 — pass the client's provenance CLAIM through untouched. Absent
        // stays absent; the service must not invent a value.
        sourceCommit: parsed.data.sourceCommit,
        sourceDirty: parsed.data.sourceDirty,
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
      // The stable subset, as the CLI route answers: never the file or manifest diff against the
      // previous approved version, which is moderator review material.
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
      // Service throws plain Errors with human-readable messages (bundle too
      // large, missing manifest, invalid blockId / version / name, etc).
      // Surface as 400 so the form can render them inline.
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
  },
  ['POST']
);
