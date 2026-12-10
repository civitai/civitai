import {
  addApiKeyHandler,
  deleteApiKeyHandler,
  getApiKeyHandler,
  getApiKeySpendHandler,
  getUserApiKeysHandler,
  setBuzzLimitHandler,
} from '~/server/controllers/api-key.controller';
import {
  addApiKeyInputSchema,
  getApiKeyInputSchema,
  deleteApiKeyInputSchema,
  getUserApiKeysInputSchema,
  setBuzzLimitInputSchema,
} from '~/server/schema/api-key.schema';
import { assertNotImpersonating } from '~/server/auth/refuse-while-impersonating';
import { protectedProcedure, router, verifiedProcedure } from '~/server/trpc';
import { refusePersonalApiKeysForKeyManagement } from '~/server/trpc/app-blocks-author.middleware';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const apiKeyRouter = router({
  verifyKey: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .input(getApiKeyInputSchema)
    .query(getApiKeyHandler),
  getAllUserKeys: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .input(getUserApiKeysInputSchema)
    .query(getUserApiKeysHandler),
  getSpend: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .query(getApiKeySpendHandler),
  // Managing keys needs a browser session: `requireFullUserCredential` refuses every OAuth token
  // and `refusePersonalApiKeysForKeyManagement` every personal API key, Full included.
  add: verifiedProcedure
    .meta({ requiredScope: TokenScope.Full, requireFullUserCredential: true })
    .use(refusePersonalApiKeysForKeyManagement)
    .input(addApiKeyInputSchema)
    .mutation((opts) => {
      assertNotImpersonating(opts.ctx, "API keys can't be created while impersonating");
      return addApiKeyHandler(opts);
    }),
  setBuzzLimit: protectedProcedure
    .meta({ requiredScope: TokenScope.Full, requireFullUserCredential: true })
    .use(refusePersonalApiKeysForKeyManagement)
    .input(setBuzzLimitInputSchema)
    .mutation((opts) => {
      assertNotImpersonating(opts.ctx, "Spend limits can't be changed while impersonating");
      return setBuzzLimitHandler(opts);
    }),
  delete: protectedProcedure
    .meta({ requiredScope: TokenScope.Full, requireFullUserCredential: true })
    .use(refusePersonalApiKeysForKeyManagement)
    .input(deleteApiKeyInputSchema)
    .mutation(deleteApiKeyHandler),
});
