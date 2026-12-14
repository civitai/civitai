import { TRPCError } from '@trpc/server';
import { profaneSearchCheck } from '~/server/services/profanity-list.service';
import { middleware } from '~/server/trpc';
import { SEARCH_REFUSED_CODE } from '~/shared/constants/search-refusal.constants';

/**
 * Refuses a profane semantic search on civitai.com before it runs: UNPROCESSABLE_CONTENT whose
 * message is `SEARCH_REFUSED_CODE`, a verdict only, never which word matched. Reads every searched
 * text: `query` and the "More like this" steer texts.
 */
export const refuseProfaneSearch = middleware(async ({ ctx, input, next }) => {
  const asked = input as
    | { query?: unknown; steerText?: unknown; steerNotText?: unknown }
    | undefined;
  const texts = [asked?.query, asked?.steerText, asked?.steerNotText].filter(
    (x): x is string => typeof x === 'string'
  );
  if (!ctx.features.isGreen || !texts.length) return next();
  if ((await profaneSearchCheck(texts)) === 'profane')
    throw new TRPCError({ code: 'UNPROCESSABLE_CONTENT', message: SEARCH_REFUSED_CODE });
  return next();
});
