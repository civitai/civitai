import { TRPCError } from '@trpc/server';
import { ModeratorClientError } from '@civitai/moderation';

const REFUSAL_CODES = {
  400: 'BAD_REQUEST',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  503: 'SERVICE_UNAVAILABLE',
} as const satisfies Record<number, TRPCError['code']>;

/**
 * A refusal the moderator app worded for the moderator (a duplicate entry, the floor, a protected tag,
 * case data closed) keeps its status and message. Anything else, including an ingress 4xx such as a
 * refused credential, is a fault here, not something the caller can fix.
 */
export function asRefusal(e: unknown): never {
  if (e instanceof ModeratorClientError && e.isPublic && e.status && e.status in REFUSAL_CODES)
    throw new TRPCError({
      code: REFUSAL_CODES[e.status as keyof typeof REFUSAL_CODES],
      message: e.message,
      cause: e,
    });
  throw e;
}
