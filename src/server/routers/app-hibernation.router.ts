import { TRPCError } from '@trpc/server';
import { rateLimit } from '~/server/middleware.trpc';
import { deleteSleepingAppSchema, sleepingAppSchema } from '~/server/schema/app-hibernation.schema';
import { isAppHibernateEnabled } from '~/server/services/app-blocks-flag';
import { protectedProcedure, rejectImpersonation, router } from '~/server/trpc';
import { usageLimits } from '~/shared/constants/usage-limits';

/**
 * The signed-in user's OWN sleeping apps (app hibernate): list them, get the seed a wake restores
 * from, delete one. Behind the `app-hibernate` flag. Browser session callers only
 * (`blockApiKeys`), and every procedure acts on `ctx.user.id`, never on a user named in the input.
 */
const sleepingAppsProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  if (await isAppHibernateEnabled({ user: ctx.user })) return next();
  throw new TRPCError({ code: 'FORBIDDEN', message: 'Sleeping apps are not enabled' });
});

async function service() {
  const [svc, { defaultHibernationDeps }] = await Promise.all([
    import('~/server/services/app-hibernation/sleeping-apps.service'),
    import('~/server/services/app-hibernation/hibernation-deps'),
  ]);
  return { svc, deps: await defaultHibernationDeps() };
}

const NO_SUCH_APP = 'No sleeping app by that name';
const WAKE_REFUSED = "Sleeping apps can't be woken while impersonating";
const DELETE_REFUSED = "Sleeping apps can't be deleted while impersonating";

export const appHibernationRouter = router({
  listMine: sleepingAppsProcedure.meta({ blockApiKeys: true }).query(async ({ ctx }) => {
    const { svc, deps } = await service();
    return svc.listSleepingApps(ctx.user.id, deps);
  }),

  /**
   * The seed a wake restores from: a short-lived presigned GET of the archive, its sha256 and
   * size, and the ONE-TIME wake ticket the sandbox service redeems for the app's `.env*` files.
   * The ticket is minted only here (and by the server runner's route, for its run's own user):
   * from the signed-in user's own request.
   */
  getWakeSeed: sleepingAppsProcedure
    .meta({ blockApiKeys: true })
    .use(rejectImpersonation(WAKE_REFUSED))
    .input(sleepingAppSchema)
    .use(rateLimit(usageLimits('apps.sleeping-reads')))
    .mutation(async ({ ctx, input }) => {
      const { svc, deps } = await service();
      const result = await svc.getWakeSeed(ctx.user.id, input.app, deps);
      switch (result.kind) {
        case 'ok':
          return result.seed;
        case 'not-found':
          throw new TRPCError({ code: 'NOT_FOUND', message: NO_SUCH_APP });
        case 'changed':
          throw new TRPCError({ code: 'CONFLICT', message: 'The app was changing; try again' });
        case 'disabled':
        case 'account-closed':
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Sleeping apps are not enabled' });
        case 'not-configured':
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Sleeping apps are unavailable',
          });
      }
    }),

  /**
   * Delete one sleeping app for good: its record and its stored files. Only ever called on the
   * user's own confirmation (a row's Delete app, or the offer to delete the oldest sleeping app at
   * the limit, `why: 'limit'`, which is only recorded).
   */
  deleteMine: sleepingAppsProcedure
    .meta({ blockApiKeys: true })
    .use(rejectImpersonation(DELETE_REFUSED))
    .input(deleteSleepingAppSchema)
    .use(rateLimit(usageLimits('apps.sleeping-deletes')))
    .mutation(async ({ ctx, input }) => {
      const { svc, deps } = await service();
      const result = await svc.deleteSleepingApp(
        ctx.user.id,
        input.app,
        deps,
        input.why ?? 'user',
        input.sha256
      );
      if (result.kind === 'not-found')
        throw new TRPCError({ code: 'NOT_FOUND', message: NO_SUCH_APP });
      return { deleted: result.app };
    }),
});
