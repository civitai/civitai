import { TRPCError } from '@trpc/server';
import {
  API_KEY_MANAGEMENT_PERSONAL_KEY_REFUSED,
  APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED,
  CONNECTED_APP_MANAGEMENT_PERSONAL_KEY_REFUSED,
  appBlocksAuthorAccount,
} from '~/server/auth/full-user-credential';
import { isAppBlocksAuthorEnabled } from '~/server/services/app-blocks-flag';
import { assertMayAuthorAppBlocks } from '~/server/services/oauth/enforce-token-scope';
import { middleware } from '~/server/trpc';

/**
 * A middleware refusing FORBIDDEN unless `appBlocksAuthorCredentialRefusal` allows the credential:
 * a session or the `civitai login` token, never a personal API key (refused with
 * `personalKeyRefusal`).
 */
const refusePersonalApiKeys = (personalKeyRefusal: string) =>
  middleware(({ ctx, next }) => {
    assertMayAuthorAppBlocks(ctx, personalKeyRefusal);
    return next();
  });

/**
 * For the App Blocks author actions that sit outside `appDeveloperProcedure` and
 * `enforceAppBlocksAuthorFlag` (both already run this check): requesting App Blocks access,
 * editing a manifest (which files a version), minting app repo push credentials and submitting a
 * user-written remix app for review.
 */
export const requireAppBlocksAuthorCredential = refusePersonalApiKeys(
  APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED
);

/**
 * For API key management (`apiKey.add`, `setBuzzLimit`, `delete`): a personal API key may not
 * create, change or delete keys. Those procedures also keep `requireFullUserCredential`, which
 * refuses every OAuth token, so together they leave a browser session only.
 */
export const refusePersonalApiKeysForKeyManagement = refusePersonalApiKeys(
  API_KEY_MANAGEMENT_PERSONAL_KEY_REFUSED
);

/**
 * For connected-app management (`oauthConsent.setBuzzLimit`, `revokeApp`): a personal API key may
 * not change a connected app's spend limit or revoke it. Those procedures also keep
 * `requireFullUserCredential`, which refuses every OAuth token, so together they leave a browser
 * session only.
 */
export const refusePersonalApiKeysForConnectedApps = refusePersonalApiKeys(
  CONNECTED_APP_MANAGEMENT_PERSONAL_KEY_REFUSED
);

/**
 * The App Blocks AUTHOR gate the routers attach to a `protectedProcedure` (`app-listings` and
 * `app-collaborators`), evaluated by `isAppBlocksAuthorEnabled`: the moderator floor plus the
 * `app-blocks-author` cohort. Fail-closed: with the flag absent or Flipt down, moderators only.
 *
 * Reads the account via `appBlocksAuthorAccount`, not `ctx.user` (see there).
 */
export const enforceAppBlocksAuthorFlag = middleware(async ({ ctx, next }) => {
  assertMayAuthorAppBlocks(ctx);
  // A bare middleware's ctx is not narrowed by `isAuthed`; this refusal keeps it safe on a
  // `publicProcedure`.
  const account = appBlocksAuthorAccount(ctx);
  if (!account) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps authoring is not enabled' });
  }
  if (await isAppBlocksAuthorEnabled({ user: account })) return next();
  throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps authoring is not enabled' });
});
