import { createSysRedis, type RedisSysClient } from '@civitai/redis';

// Lazy: the builder connects eagerly, so a missing REDIS_SYS_URL fails on first use, not at boot.
// Callers treat a redis failure as fail-open.
let sysClient: RedisSysClient | undefined;

// The shared system Redis the main app reads: session revocations and the orchestrator token cache.
export function getSysRedis(): RedisSysClient {
  if (!sysClient) sysClient = createSysRedis();
  return sysClient;
}
