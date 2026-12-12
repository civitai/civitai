import {
  createBuzzOrderHandler,
  processBuzzOrderHandler,
} from './../controllers/paypal.controller';
import { router, protectedProcedure, refuseImpersonatedMoney } from '~/server/trpc';
import { paypalOrderSchema, paypalPurchaseBuzzSchema } from '../schema/paypal.schema';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const paypalRouter = router({
  createBuzzOrder: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(paypalPurchaseBuzzSchema)
    .mutation(createBuzzOrderHandler),
  processBuzzOrder: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full, blockApiKeys: true })
    .input(paypalOrderSchema)
    .mutation(processBuzzOrderHandler),
});
