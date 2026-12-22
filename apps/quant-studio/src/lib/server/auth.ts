import {
  createRevocationCheck,
  createSlotTally,
  createSpokeGuard,
  type SessionRegistryRedis,
} from '@civitai/auth';
import { isEnvSwitchOn } from '@civitai/shared/env-switch';
import { logToAxiom, safeError } from './axiom';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import { getSysRedis } from './redis';

// Same event shape as the main app's logSysRedisFailOpen, so its sysredis-fail-open alerts see this app.
export const isRevoked = createRevocationCheck({
  redis: () => getSysRedis() as unknown as SessionRegistryRedis,
  markerCache: isEnvSwitchOn(process.env.SESSION_REVOCATION_CACHE),
  onError: (err, _reason, _claims, verdict) =>
    void logToAxiom({
      ...safeError(err),
      name: 'sysredis-fail-open',
      type: 'warning',
      subtype: 'read-degraded',
      fn: 'spoke isRevoked',
      verdict,
    }),
});

// Any signed-in user passes the guard; who may use the Studio is the `quantStudio` flag (flipt.ts).
export const guard = createSpokeGuard({
  readDevicePointer: (deviceId) =>
    getSysRedis().get<string>(`${REDIS_SYS_KEYS.DEVICE.ACTIVE}:${deviceId}`),
  require: (user) => !!user,
  isRevoked,
  onSessionSlot: createSlotTally((counts) => {
    void logToAxiom({ name: 'session-cookie-slot', type: 'info', payload: counts });
  }),
});
