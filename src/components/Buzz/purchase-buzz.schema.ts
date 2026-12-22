import * as z from 'zod';

/** Query of /purchase/buzz. `amount` is the Buzz to preselect; a repeated one is ignored. */
export const purchaseBuzzQuerySchema = z.object({
  returnUrl: z.string().optional(),
  minBuzzAmount: z.coerce.number().optional(),
  // A repeated ?amount= arrives as an array; ignore it rather than failing the page.
  amount: z.string().optional().catch(undefined),
  buzzType: z.enum(['yellow', 'green', 'red']).optional(),
  success: z.string().optional(),
});
