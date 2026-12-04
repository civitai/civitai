import { logToAxiom } from '~/server/logging/client';
import {
  isUndefinedTableError,
  purgeExpiredIdempotencyKeys,
} from '~/server/services/idempotency-key.service';
import { purgeExpiredGeneratedImageSources } from '~/server/services/generated-image-source.service';
import { createJob } from './job';

/**
 * Deletes expired `IdempotencyKey` rows and `GeneratedImageSource` rows past their 30 days. Runs
 * whatever the `idempotency-keys-pg` flag says, so rows written while it was on are cleared after it is
 * turned off. Before a table's hand-applied migration it does not exist: that purge deletes nothing and
 * succeeds.
 */
export const idempotencyKeyPurge = createJob('idempotency-key-purge', '37 4 * * *', async () => {
  const [idempotencyKeys, generatedImageSources] = await Promise.allSettled([
    purgeOrSkipMissingTable('IdempotencyKey', purgeExpiredIdempotencyKeys),
    purgeOrSkipMissingTable('GeneratedImageSource', purgeExpiredGeneratedImageSources),
  ]);
  // Each purge runs even when the other fails; the job still fails if either did.
  if (idempotencyKeys.status === 'rejected') throw idempotencyKeys.reason;
  if (generatedImageSources.status === 'rejected') throw generatedImageSources.reason;
  return {
    ...idempotencyKeys.value,
    generatedImageSources: generatedImageSources.value,
  };
});

async function purgeOrSkipMissingTable(table: string, purge: () => Promise<number>) {
  try {
    return { deleted: await purge() };
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logToAxiom({
      name: 'idempotency-key-purge',
      type: 'info',
      message: `${table} table not applied yet`,
    });
    return { deleted: 0, tableMissing: true };
  }
}
