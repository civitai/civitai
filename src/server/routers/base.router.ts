// A collection of utilities for routers

import {
  ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
  assertNotImpersonating,
} from '~/server/auth/refuse-while-impersonating';
import { middleware } from '~/server/trpc';
import { throwAuthorizationError } from '~/server/utils/errorHandling';

// Same rule as `moderatorProcedure`: an impersonated session never carries moderator powers.
export const isModerator = middleware(async ({ ctx, next, input = {} }) => {
  assertNotImpersonating(ctx, ACTION_UNAVAILABLE_WHILE_IMPERSONATING);
  if (!ctx.user?.isModerator) throw throwAuthorizationError();

  return next({
    ctx: {
      // infers the `user` as non-nullable
      user: ctx.user,
    },
  });
});
