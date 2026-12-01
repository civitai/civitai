import { TRPCError } from '@trpc/server';
import { isSystemAccountMeta } from '@civitai/auth';
import { moderatorProcedure, protectedProcedure, publicProcedure, router } from '~/server/trpc';
import { assertNotImpersonating } from '~/server/auth/refuse-while-impersonating';
import { constants } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { generateKey, generateSecretHash } from '~/server/utils/key-generator';
import { logOAuthEvent } from '~/server/oauth/audit-log';
import { logToAxiom } from '~/server/logging/client';
import { revokeCivitaiUserTokens } from '~/server/services/orchestrator/civitai';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { findCatalogParentIdsForClient } from '~/server/services/blocks/app-sub-listing.service';
import { withdrawCatalogItemsOnClientDelete } from '~/server/services/blocks/oauth-consent-sync.service';
import {
  createOauthClientSchema,
  deleteOauthClientSchema,
  deriveAllowedOriginsFromRedirectUris,
  isSkipConsentRedirectUri,
  getOauthClientByIdSchema,
  rotateOauthClientSecretSchema,
  searchOauthClientsForModeratorSchema,
  updateOauthClientSchema,
} from '~/server/schema/oauth-client.schema';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { isAppAssistantClientId } from '@civitai/auth/app-assistant-client';
import { isSelfOnlyClientId } from '@civitai/auth/self-only-client';
import {
  APP_BLOCK_OAUTH_CLIENT_ID_PREFIX,
  isAppBlockOauthClientId,
} from '~/shared/constants/block-scope.constants';
import type { Prisma } from '@prisma/client';
import {
  isAllowlistedMinter,
  revokeLinksOfRevokedCredentials,
} from '~/server/services/download-link/download-link.store';
import { expireClientTokens } from '~/server/services/api-key.service';

/**
 * SECURITY (audit A1/A2): App-Blocks-provisioned OauthClients (`appblk-<slug>`)
 * are managed exclusively by the App-Blocks publish-request flow. The generic
 * OAuth-client router must NEVER mutate them — most importantly `update` must
 * not be able to add a `redirectUri` (which would convert the otherwise-inert
 * `redirectUris:[]` app-block client into a working interactive phishing
 * client) or widen `allowedScopes`. This guard is scoped to `appblk-` ids
 * ONLY; the legitimate OAuth-apps feature (uuid-id clients) is unaffected.
 */
function rejectAppBlockClient(clientId: string): void {
  if (isAppBlockOauthClientId(clientId)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'App clients are managed by the Civitai Apps platform and cannot be modified here',
    });
  }
}

/**
 * App Assistant's per-user client (`appassist-<userId>`, see `@civitai/auth/app-assistant-client`)
 * is created and kept in shape by `enableAppAssistant` alone. Its owner may not edit it here: a
 * rename would put any name on the consent screen, a redirect URI would make the client usable in
 * an interactive authorization, and wider scopes would let it ask for more than App Assistant
 * needs. Deleting an OPEN one stays allowed (it turns App Assistant off; re-enabling recreates it);
 * a disabled one is refused, see rejectDeletingDisabledSelfOnlyClient.
 */
function rejectAppAssistantClient(clientId: string): void {
  if (isAppAssistantClientId(clientId)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'The App Assistant app is managed by Civitai and cannot be modified here',
    });
  }
}

/**
 * A disabled self-only client (App Assistant, dev tunnel) cannot be deleted by its owner: deleting
 * would let the next App Assistant enable or dev-tunnel mint recreate it open, undoing the disable.
 * An open one deletes as before.
 */
function rejectDeletingDisabledSelfOnlyClient(client: { id: string; accessMode: string }): void {
  if (isSelfOnlyClientId(client.id) && client.accessMode === 'disabled') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This app is disabled and cannot be removed here',
    });
  }
}

/**
 * System accounts own no OAuth apps here: User -1's system apps are managed from the hub admin page, and
 * an account marked as a system account in its meta is API-key only.
 */
async function isSystemAccount(userId: number): Promise<boolean> {
  if (userId === constants.system.user.id) return true;
  const user = await dbRead.user.findUnique({ where: { id: userId }, select: { meta: true } });
  return isSystemAccountMeta(user?.meta);
}

async function rejectSystemAccount(userId: number): Promise<void> {
  if (await isSystemAccount(userId)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'System accounts cannot register OAuth apps',
    });
  }
}

/** The caller's own client, or NOT_FOUND. A system account owns none here, so it gets the same answer. */
async function findOwnedClient(
  userId: number,
  where: Pick<Prisma.OauthClientWhereInput, 'id' | 'isConfidential'>
) {
  if (await isSystemAccount(userId)) throw new TRPCError({ code: 'NOT_FOUND' });
  const client = await dbWrite.oauthClient.findFirst({ where: { ...where, userId } });
  if (!client) throw new TRPCError({ code: 'NOT_FOUND' });
  return client;
}

export const oauthClientRouter = router({
  // Public: get client info by ID (used by consent page)
  getById: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getOauthClientByIdSchema)
    .query(async ({ input }) => {
      const client = await dbRead.oauthClient.findUnique({
        where: { id: input.id },
        select: {
          id: true,
          name: true,
          description: true,
          logoUrl: true,
          isVerified: true,
          redirectUris: true,
          allowedOrigins: true,
          allowedScopes: true,
        },
      });
      if (!client) throw new TRPCError({ code: 'NOT_FOUND', message: 'OAuth client not found' });
      return { ...client, allowedScopes: Number(client.allowedScopes) };
    }),

  // Get all clients owned by the current user
  getAll: protectedProcedure.meta({ requiredScope: TokenScope.UserRead }).query(async ({ ctx }) => {
    if (ctx.user.id === constants.system.user.id) return [];
    const clients = await dbRead.oauthClient.findMany({
      where: { userId: ctx.user.id },
      select: {
        id: true,
        name: true,
        description: true,
        logoUrl: true,
        redirectUris: true,
        allowedOrigins: true,
        grants: true,
        allowedScopes: true,
        isConfidential: true,
        isVerified: true,
        createdAt: true,
        _count: { select: { tokens: true, consents: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return clients.map((client) => ({ ...client, allowedScopes: Number(client.allowedScopes) }));
  }),

  // MODERATOR-ONLY global OAuth-client search (App-Blocks external-submit mod picker).
  // An empty/absent query returns the CALLER's own clients (mirrors the non-mod
  // `getAll` default); a non-empty query searches ALL clients by app name / author
  // username / (numeric) author id. App-Block (`appblk-*`) clients are ALWAYS excluded
  // at the DB level (never a hand-authored external-app target, and post-filtering
  // would corrupt keyset pagination). The projection is SECRET-FREE — the client
  // secret / hashed secret is NEVER selected.
  searchForModerator: moderatorProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(searchOauthClientsForModeratorSchema)
    .query(async ({ ctx, input }) => {
      const query = input.query?.trim() ?? '';
      const limit = input.limit;

      // Always exclude App-Block-provisioned clients (clean `appblk-` prefix →
      // `startsWith`; mirrors `isAppBlockOauthClientId`).
      const excludeAppBlocks: Prisma.OauthClientWhereInput = {
        NOT: { id: { startsWith: APP_BLOCK_OAUTH_CLIENT_ID_PREFIX } },
      };

      let where: Prisma.OauthClientWhereInput;
      if (query.length === 0) {
        // Default (empty search): the mod's OWN clients, same as the non-mod picker.
        if (ctx.user.id === constants.system.user.id) return { items: [], nextCursor: undefined };
        where = { AND: [{ userId: ctx.user.id }, excludeAppBlocks] };
      } else {
        // Global search: app name OR author username (both case-insensitive ILIKE) OR,
        // when the query is an integer, the author's exact user id.
        const numeric = Number(query);
        // Only treat the query as an author id when it's a valid positive
        // Postgres int4 — an all-digits query beyond int32 (e.g. a pasted long
        // number) passes Number.isInteger but would 500 on int4 overflow.
        const numericIsUserId = Number.isInteger(numeric) && numeric >= 1 && numeric <= 2147483647;
        const or: Prisma.OauthClientWhereInput[] = [
          { name: { contains: query, mode: 'insensitive' } },
          { user: { username: { contains: query, mode: 'insensitive' } } },
          ...(numericIsUserId ? [{ userId: numeric }] : []),
        ];
        where = { AND: [{ OR: or }, excludeAppBlocks] };
      }

      const rows = await dbRead.oauthClient.findMany({
        where,
        select: {
          id: true,
          name: true,
          allowedScopes: true,
          logoUrl: true,
          isConfidential: true,
          isVerified: true,
          createdAt: true,
          user: { select: { id: true, username: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        // Fetch one extra to detect a further page (Prisma cursor is INCLUSIVE, so the
        // popped extra becomes the first row of the next page — no overlap, no skip).
        take: limit + 1,
        ...(input.cursor ? { cursor: { id: input.cursor } } : {}),
      });

      let nextCursor: string | undefined;
      if (rows.length > limit) {
        const nextItem = rows.pop();
        nextCursor = nextItem?.id;
      }

      const items = rows.map((row) => ({ ...row, allowedScopes: Number(row.allowedScopes) }));
      return { items, nextCursor };
    }),

  // Register a new OAuth client
  create: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(createOauthClientSchema)
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "OAuth apps can't be changed while impersonating");
      await rejectSystemAccount(ctx.user.id);
      // Shown to other users on the consent screen.
      await throwOnBlockedUserContent([input.name, input.description], {
        isModerator: ctx.user.isModerator,
        surface: 'oauth-client',
      });
      const clientId = crypto.randomUUID();
      const clientSecret = input.isConfidential ? generateKey(48) : null;
      const hashedSecret = clientSecret ? generateSecretHash(clientSecret) : null;

      // Public clients depend on Origin pinning for token-endpoint identity;
      // if the caller didn't supply explicit origins, fall back to the origin
      // part of their redirect URIs so registration still produces a working
      // client without forcing the user to type the same hosts twice.
      const allowedOrigins =
        input.allowedOrigins.length > 0
          ? input.allowedOrigins
          : deriveAllowedOriginsFromRedirectUris(input.redirectUris);

      await dbWrite.oauthClient.create({
        data: {
          id: clientId,
          secret: hashedSecret,
          name: input.name,
          description: input.description,
          redirectUris: input.redirectUris,
          allowedOrigins,
          isConfidential: input.isConfidential,
          allowedScopes: input.allowedScopes,
          userId: ctx.user.id,
        },
      });

      logOAuthEvent({ type: 'client.created', userId: ctx.user.id, clientId });

      return {
        clientId,
        clientSecret, // Only returned once — shown to the developer
      };
    }),

  // Update client details
  update: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(updateOauthClientSchema)
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "OAuth apps can't be changed while impersonating");
      rejectAppBlockClient(input.id);
      rejectAppAssistantClient(input.id);
      const client = await findOwnedClient(ctx.user.id, { id: input.id });
      // An app that skips the consent screen keeps only https, non-loopback redirects.
      const refused =
        client.skipConsent && input.redirectUris?.find((uri) => !isSkipConsentRedirectUri(uri));
      if (refused) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `This app skips the consent screen, so every redirect URI must be https and not localhost: ${refused}`,
        });
      }
      await throwOnBlockedUserContent([input.name, input.description], {
        isModerator: ctx.user.isModerator,
        surface: 'oauth-client',
      });

      const { id, allowedScopes, ...rest } = input;
      // The owner edits only the bits within `Full`; opt-in bits above it are set by hand and
      // survive an edit unchanged.
      const data =
        allowedScopes === undefined
          ? rest
          : {
              ...rest,
              allowedScopes:
                (allowedScopes & TokenScope.Full) | (client.allowedScopes & ~TokenScope.Full),
            };
      const result = await dbWrite.oauthClient.update({ where: { id }, data });
      logOAuthEvent({ type: 'client.updated', userId: ctx.user.id, clientId: id });
      return result && { ...result, allowedScopes: Number(result.allowedScopes) };
    }),

  // Rotate client secret
  rotateSecret: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(rotateOauthClientSecretSchema)
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "OAuth apps can't be changed while impersonating");
      rejectAppBlockClient(input.id);
      rejectAppAssistantClient(input.id);
      await findOwnedClient(ctx.user.id, { id: input.id, isConfidential: true });

      const newSecret = generateKey(48);
      const hashedSecret = generateSecretHash(newSecret);

      // A download-link minter's tokens die with its old secret, so they cannot mint new links;
      // other clients keep theirs. Expired before the secret changes: the minter re-checks its
      // token after reading the secret, so a link carrying the new secret's epoch was minted by a
      // token still live after this. The second pass catches a token issued while rotating.
      const credential = { kind: 'client' as const, id: input.id };
      const minter = isAllowlistedMinter(credential);
      if (minter) await expireClientTokens(input.id);

      await dbWrite.oauthClient.update({
        where: { id: input.id },
        data: { secret: hashedSecret },
      });

      logOAuthEvent({ type: 'client.secret_rotated', userId: ctx.user.id, clientId: input.id });
      if (minter)
        await expireClientTokens(input.id).catch((error: Error) =>
          logToAxiom({
            name: 'download-link',
            type: 'error',
            message: 'rotate-token-expiry-failed',
            clientId: input.id,
            error: error.message,
          })
        );
      await revokeLinksOfRevokedCredentials([credential]);

      return { clientSecret: newSecret };
    }),

  // Delete a client and all associated tokens/consents
  delete: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(deleteOauthClientSchema)
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "OAuth apps can't be changed while impersonating");
      rejectAppBlockClient(input.id);
      const owned = await findOwnedClient(ctx.user.id, { id: input.id });
      rejectDeletingDisabledSelfOnlyClient(owned);

      // Collect every user who holds a token under this client BEFORE the
      // cascade wipes the rows — we need their ids to expire the orchestrator's
      // auth cache below. A client can be authorized by many users, not just
      // the owner.
      const tokenHolders = await dbWrite.apiKey.findMany({
        where: { clientId: input.id },
        select: { userId: true },
        distinct: ['userId'],
      });

      // Read before the delete: it unlinks the client's store catalog parents (SetNull), after
      // which nothing can find them by client. A failed read fails the delete rather than
      // stranding the items; nothing irreversible has happened yet, so a retry is safe.
      const catalogParentIds = await findCatalogParentIdsForClient(input.id);

      // Cascade delete handles tokens and consents
      await dbWrite.oauthClient.delete({ where: { id: input.id } });

      logOAuthEvent({ type: 'client.deleted', userId: ctx.user.id, clientId: input.id });
      await revokeLinksOfRevokedCredentials([{ kind: 'client', id: input.id }]);

      // The DB cascade revokes the tokens, but the orchestrator caches them for auth.
      // Best-effort: revokeCivitaiUserTokens swallows its own errors.
      await Promise.all(tokenHolders.map(({ userId }) => revokeCivitaiUserTokens({ userId })));

      // The platform is gone, so the items it listed in the store go with it. Never throws.
      await withdrawCatalogItemsOnClientDelete({
        clientId: input.id,
        parentListingIds: catalogParentIds,
      });

      return { success: true };
    }),
});
