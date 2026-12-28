import { env } from '$env/dynamic/private';
import {
  createRevocationCheck,
  createSlotTally,
  createSpokeGuard,
  isModerationAccountUser,
  type SessionRegistryRedis,
} from '@civitai/auth';
import { logToAxiom, safeError } from './axiom';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import { getSysRedis } from './redis';
import { isEnvSwitchOn } from '@civitai/shared/env-switch';

// Same event shape as the main app's logSysRedisFailOpen, so its sysredis-fail-open alerts also see this app.
// `verdict` is what the shared check answered from the markers it had already read (deny_cached|allow_unknown).
export const isRevoked = createRevocationCheck({
  redis: () => getSysRedis() as unknown as SessionRegistryRedis,
  // SESSION_REVOCATION_CACHE=off|0|false turns off the record of seen revocations (plain fail-open).
  markerCache: isEnvSwitchOn(process.env.SESSION_REVOCATION_CACHE),
  onError: (err, _reason, _claims, verdict) => {
    logToAxiom({
      ...safeError(err),
      name: 'sysredis-fail-open',
      type: 'warning',
      subtype: 'read-degraded',
      fn: 'spoke isRevoked',
      verdict,
    });
  },
});

/**
 * The shared Civitai Moderation account is a moderator that never signs in. An impersonated session
 * acts as the user, never as a moderator: its `user` is the impersonated account. `session` is required
 * so no caller can skip the impersonation check by leaving it out.
 */
export function admitsModerator(
  user: {
    id: number;
    username?: string | null;
    isModerator?: boolean;
  },
  session: { impersonatedBy?: number }
): boolean {
  if (session.impersonatedBy != null) return false;
  if (user.isModerator !== true) return false;
  if (isModerationAccountUser(user, env.CIVITAI_MODERATION_USER_ID)) {
    logToAxiom({
      name: 'moderation-account-session-refused',
      type: 'error',
      source: 'moderator-app',
      userId: user.id,
    });
    return false;
  }
  return true;
}

export const guard = createSpokeGuard({
  readDevicePointer: (deviceId) =>
    getSysRedis().get<string>(`${REDIS_SYS_KEYS.DEVICE.ACTIVE}:${deviceId}`),
  require: admitsModerator,
  isRevoked,
  onSessionSlot: createSlotTally((counts) => {
    void logToAxiom({ name: 'session-cookie-slot', type: 'info', payload: counts });
  }),
});
