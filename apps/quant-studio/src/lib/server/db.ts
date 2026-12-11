import { createKyselyClients } from '@civitai/db/kysely';
import { env } from '$env/dynamic/private';
import type { DB } from '@civitai/db-schema/kysely';

function required(name: 'DATABASE_URL'): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

// Single client, no replica: the only DB use is minting the orchestrator token, which writes ApiKey and
// reads User back within one mint. `sslNoVerify`: the cnpg pooler's cert is self-signed.
export const { db } = createKyselyClients<DB>({
  connectionString: required('DATABASE_URL'),
  sslNoVerify: true,
  singleClient: true,
});
