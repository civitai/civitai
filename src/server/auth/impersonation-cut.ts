import {
  createSessionRegistry,
  SESSION_REGISTRY_KEYS,
  type SessionRegistry,
  type SessionRegistryRedis,
} from '@civitai/auth';
import { sysRedis } from '~/server/redis/client';

let registry: SessionRegistry | undefined;

/**
 * Whether a credential minted under an impersonation has since been cut (the moderator ended it,
 * either account was cut, or the global cutoff). `iat` is in seconds; the markers are in ms.
 * A read error counts as cut.
 */
export async function isImpersonationCut(input: {
  moderatorId: number;
  userId: number;
  iat: number;
}): Promise<boolean> {
  registry ??= createSessionRegistry({
    redis: sysRedis as unknown as SessionRegistryRedis,
    keys: SESSION_REGISTRY_KEYS,
  });
  try {
    return await registry.isImpersonationCut({
      moderatorId: input.moderatorId,
      userId: input.userId,
      signedAtMs: input.iat * 1000,
    });
  } catch {
    return true;
  }
}
