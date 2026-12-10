import { TRPCError } from '@trpc/server';
import { assertNotImpersonating } from '~/server/auth/refuse-while-impersonating';
import { Prisma } from '@prisma/client';
import { protectedProcedure, router } from '~/server/trpc';
import { refusePersonalApiKeysForConnectedApps } from '~/server/trpc/app-blocks-author.middleware';
import { dbRead, dbWrite } from '~/server/db/client';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { revokeRunnerAuthorizations } from '@civitai/db-queries/recipe-runner';
import { markRunnerClientRevoked } from '~/server/services/blocks/runner-submit.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { logOAuthEvent } from '~/server/oauth/audit-log';
import { buzzLimitSchema, type BuzzLimit } from '~/server/schema/api-key.schema';
import { bustBuzzLimitCache, deleteAuthSubject } from '~/server/http/orchestrator/api-key-spend';
import { revokeCivitaiUserTokens } from '~/server/services/orchestrator/civitai';
import { logToAxiom, safeError } from '~/server/logging/client';
import * as z from 'zod';

export const oauthConsentRouter = router({
  // Get all apps the user has authorized (connected apps)
  getConnectedApps: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(async ({ ctx }) => {
      const consents = await dbRead.oauthConsent.findMany({
        where: { userId: ctx.user.id },
        include: {
          client: {
            select: {
              id: true,
              name: true,
              description: true,
              logoUrl: true,
              isVerified: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      return consents.map((consent) => ({
        clientId: consent.clientId,
        name: consent.client.name,
        description: consent.client.description,
        logoUrl: consent.client.logoUrl,
        isVerified: consent.client.isVerified,
        scope: Number(consent.scope),
        buzzLimit: consent.buzzLimit as BuzzLimit | null,
        authorizedAt: consent.createdAt,
      }));
    }),

  // Set or clear the buzz spend limit for a connected app. The limit lives on
  // the consent so it persists across access-token rotations — refresh-issued
  // tokens for the same consent inherit it automatically.
  // A browser session only: `requireFullUserCredential` refuses every OAuth token and
  // `refusePersonalApiKeysForConnectedApps` every personal API key, Full included.
  setBuzzLimit: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite, requireFullUserCredential: true })
    .use(refusePersonalApiKeysForConnectedApps)
    .input(
      z.object({
        clientId: z.string(),
        buzzLimit: buzzLimitSchema.nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "Spend limits can't be changed while impersonating");
      const consent = await dbWrite.oauthConsent.findUnique({
        where: { userId_clientId: { userId: ctx.user.id, clientId: input.clientId } },
        select: { id: true },
      });
      if (!consent) throw new TRPCError({ code: 'NOT_FOUND' });

      await dbWrite.oauthConsent.update({
        where: { userId_clientId: { userId: ctx.user.id, clientId: input.clientId } },
        data: { buzzLimit: input.buzzLimit ?? Prisma.DbNull },
      });

      // Best-effort bust-cache. The orchestrator caches limits by (type, id);
      // for OAuth grants the id is the clientId (stable across access-token
      // rotations). Failure is logged but doesn't fail the user mutation.
      try {
        await bustBuzzLimitCache({
          userId: ctx.user.id,
          subject: { type: 'oauth', id: input.clientId },
        });
      } catch (err) {
        logToAxiom({
          type: 'oauth.bust-cache.failed',
          message: `bust-cache failed for oauth client ${input.clientId} user ${ctx.user.id}`,
          error: safeError(err),
        });
      }

      // Audit trail in ClickHouse `actions`. Fire-and-forget.
      ctx.track
        .action({
          type: 'BuzzLimit_Set',
          details: {
            subjectType: 'oauth',
            subjectId: input.clientId,
            buzzLimit: input.buzzLimit,
            viaSubject: (ctx as unknown as { subject?: unknown }).subject ?? null,
          },
        })
        .catch(() => undefined);

      return { success: true, buzzLimit: input.buzzLimit };
    }),

  // Revoke access for a connected app (delete all tokens + consent)
  revokeApp: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite, requireFullUserCredential: true })
    .use(refusePersonalApiKeysForConnectedApps)
    .input(z.object({ clientId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const consent = await dbWrite.oauthConsent.findUnique({
        where: { userId_clientId: { userId: ctx.user.id, clientId: input.clientId } },
      });
      if (!consent) throw new TRPCError({ code: 'NOT_FOUND' });

      // A runner client loses the runs the user authorized. First, so a failure here changes
      // nothing and a retry runs every step.
      await revokeRunnerAuthorizations(kyselyWrite, {
        userId: ctx.user.id,
        clientId: input.clientId,
        reason: 'disconnected',
      });
      // Refuses runner submits with a token minted at or before now. Best-effort: a submit checks the
      // authorizations revoked above first.
      await markRunnerClientRevoked(ctx.user.id, input.clientId).catch((error) =>
        logToAxiom({ name: 'runner-revoke-marker', type: 'error', error: safeError(error) })
      );

      // Delete all tokens for this client+user
      await dbWrite.apiKey.deleteMany({
        where: {
          userId: ctx.user.id,
          clientId: input.clientId,
          type: { in: ['Access', 'Refresh'] },
        },
      });

      // Delete consent record
      await dbWrite.oauthConsent.delete({
        where: { userId_clientId: { userId: ctx.user.id, clientId: input.clientId } },
      });

      // Best-effort: tell the orchestrator the OAuth subject is gone so its
      // stored spend record doesn't linger after the user revokes the app.
      deleteAuthSubject({
        userId: ctx.user.id,
        subject: { type: 'oauth', id: input.clientId },
      }).catch((err) => {
        logToAxiom({
          type: 'oauth.delete-subject.failed',
          message: `delete-subject failed for oauth client ${input.clientId} user ${ctx.user.id}`,
          error: safeError(err),
        });
      });

      // Expire the revoked tokens in the orchestrator's auth cache.
      await revokeCivitaiUserTokens({ userId: ctx.user.id });

      // Last, after the tokens, consent and auth cache are gone, so neither a slow nor a failed
      // withdraw delays or blocks revoking access. `null` = it failed; the client tells the user
      // to withdraw the items from account settings instead.
      const catalogItemsWithdrawn = await import(
        '~/server/services/blocks/oauth-consent-sync.service'
      )
        .then(({ withdrawCatalogItemsOnConsentRevoke }) =>
          withdrawCatalogItemsOnConsentRevoke({ userId: ctx.user.id, clientId: input.clientId })
        )
        .catch(() => null);

      logOAuthEvent({
        type: 'authorization.denied',
        userId: ctx.user.id,
        clientId: input.clientId,
        metadata: { action: 'revoked_by_user' },
      });

      return { success: true, catalogItemsWithdrawn };
    }),

  // (the limit-set audit fire is added on `setBuzzLimit` below)
});
