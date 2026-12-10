import { TRPCError } from '@trpc/server';
import { appBlocksAuthorAccount } from '~/server/auth/full-user-credential';
import { isAppBlocksAuthorEnabled } from '~/server/services/app-blocks-flag';
import { assertMayAuthorAppBlocks } from '~/server/services/oauth/enforce-token-scope';
import { middleware } from '~/server/trpc';

/**
 * Refuses FORBIDDEN unless the credential may act as an App Blocks author
 * (`appBlocksAuthorCredentialRefusal`: a session or the `civitai login` token; never a personal
 * API key). For the author actions that sit outside `appDeveloperProcedure` and
 * `enforceAppBlocksAuthorFlag` (both already run this check): requesting App Blocks access,
 * editing a manifest (which files a version) and minting app repo push credentials.
 */
export const requireAppBlocksAuthorCredential = middleware(({ ctx, next }) => {
  assertMayAuthorAppBlocks(ctx);
  return next();
});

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
