import { createKyselyClients, poolMaxFromEnv } from '@civitai/db/kysely';
import { env } from '$env/dynamic/private';
import type { DB } from '@civitai/db-schema/kysely';

function required(name: 'DATABASE_URL' | 'DATABASE_REPLICA_URL'): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

export const { dbRead, dbWrite } = createKyselyClients<DB>({
  connectionString: required('DATABASE_URL'),
  replicaConnectionString: required('DATABASE_REPLICA_URL'),
  max: poolMaxFromEnv(env.DATABASE_POOL_MAX),
  sslNoVerify: true,
});
