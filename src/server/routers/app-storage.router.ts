import { TRPCError } from '@trpc/server';
import { env } from '~/env/server';
import { rateLimit } from '~/server/middleware.trpc';
import {
  appStorageForAppSchema,
  emptyMyAppStorageSchema,
  exportMyAppRecordsSchema,
} from '~/server/schema/app-storage.schema';
import { appRecordConfig } from '~/server/services/apps/app-record';
import { isAppBlocksEnabled } from '~/server/services/app-blocks-flag';
import { protectedProcedure, rejectImpersonation, router } from '~/server/trpc';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import { usageLimits } from '~/shared/constants/usage-limits';

/**
 * The signed-in user's OWN App Blocks document-store data (`doc-store-viewer-usage.service.ts`):
 * the account-settings "App storage" card and the running app's near-limit notice. Browser
 * session callers only: every procedure carries `blockApiKeys`, so any API key or OAuth token is
 * refused, a full-scope personal key included (an un-annotated procedure would admit one, and
 * bearer auth skips the origin check). Every procedure acts on `ctx.user.id`, never on a user
 * named in the input.
 */
const appStorageUserProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  if (await isAppBlocksEnabled({ user: ctx.user })) return next();
  throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
});

export const appStorageRouter = router({
  /** Every app the user holds production documents in, with their usage against the ceiling. */
  listMine: appStorageUserProcedure.meta({ blockApiKeys: true }).query(async ({ ctx }) => {
    const { getMyAppStorage } = await import(
      '~/server/services/apps/doc-store-viewer-usage.service'
    );
    return getMyAppStorage(ctx.user.id);
  }),

  /** The user's usage in one app: read once when they open it, for the near-limit notice. */
  getMineForApp: appStorageUserProcedure
    .meta({ blockApiKeys: true })
    .input(appStorageForAppSchema)
    .query(async ({ ctx, input }) => {
      const { getMyAppStorageForApp } = await import(
        '~/server/services/apps/doc-store-viewer-usage.service'
      );
      return getMyAppStorageForApp(ctx.user.id, input.appBlockId);
    }),

  /** Empty the user's data in one app (private documents; shared ones only when asked). */
  emptyMine: appStorageUserProcedure
    .use(rejectImpersonation(ACTION_UNAVAILABLE_WHILE_IMPERSONATING))
    .meta({ blockApiKeys: true })
    .input(emptyMyAppStorageSchema)
    .use(rateLimit(usageLimits('apps.storage-empties')))
    .mutation(async ({ ctx, input }) => {
      const { emptyMyAppStorage } = await import(
        '~/server/services/apps/doc-store-viewer-usage.service'
      );
      return emptyMyAppStorage(ctx.user.id, input.appBlockId, {
        includeShared: input.includeShared,
      });
    }),

  /**
   * One page of every record the user owns, across apps, as record-core objects
   * (`exportMyAppRecords`). NOT_FOUND while the record core is switched off.
   */
  exportMine: appStorageUserProcedure
    .meta({ blockApiKeys: true })
    .input(exportMyAppRecordsSchema)
    .use(rateLimit(usageLimits('apps.storage-exports')))
    .query(async ({ ctx, input }) => {
      const config = appRecordConfig(env);
      if (!config) throw new TRPCError({ code: 'NOT_FOUND' });
      const { exportMyAppRecords } = await import(
        '~/server/services/apps/doc-store-viewer-usage.service'
      );
      return exportMyAppRecords(config, ctx.user.id, {
        cursor: input.cursor ?? null,
        limit: input.limit,
      });
    }),
});
