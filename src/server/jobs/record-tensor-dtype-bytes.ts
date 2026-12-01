import type { Kysely } from 'kysely';
import { chunk } from 'lodash-es';
import type { DB } from '@civitai/db-schema/kysely';
import { dbKV } from '~/server/db/db-helpers';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { createJob } from '~/server/jobs/job';
import { logToAxiom, safeError } from '~/server/logging/client';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import { resolveDownloadUrl } from '~/utils/delivery-worker';
import { withRetries } from '~/utils/errorHandling';
import {
  CHECKPOINT_WEIGHT_FILE_TYPES,
  inferTensorMetadataFormat,
  parseModelTensorMetadata,
  type ModelTensorFormat,
} from '~/utils/model-tensor-metadata';

const JOB_NAME = 'record-tensor-dtype-bytes';
/** `KeyValue` row holding the id of the last `ModelFile` the job has passed. Delete it to sweep again. */
const CURSOR_KEY = `${JOB_NAME}:cursor`;

const BATCH_SIZE = 100;
const CONCURRENCY = 5;
const RUN_BUDGET_MS = 3 * 60 * 1000;
const READ_TIMEOUT_MS = 45 * 1000;
// A new upload can take minutes to become resolvable, and the cursor never returns to a file it
// has passed, so the newest rows wait. It also keeps the cursor behind any replica lag.
const SETTLE_MS = 15 * 60 * 1000;

type WeightFile = { id: number; url: string; name: string; sizeKB: number };

async function readHeaderDtypeBytes(file: WeightFile, format: ModelTensorFormat) {
  const { url } = await resolveDownloadUrl(file.id, file.url, undefined, {
    caller: 'other',
    actor: 'internal',
  });
  const { dtypeCounts } = await parseModelTensorMetadata({
    url,
    format,
    fileSizeBytes: file.sizeKB * 1024,
    estimateVram: false,
    fetchImpl: (input, init) => outboundFetch(input, { ...init, timeoutMs: READ_TIMEOUT_MS }),
  });
  return Object.fromEntries(dtypeCounts.map(({ dtype, bytes }) => [dtype, bytes]));
}

export type RecordTensorDtypeBytesDeps = {
  dbRead: Kysely<DB>;
  dbWrite: Kysely<DB>;
  loadCursor: () => Promise<number | undefined>;
  saveCursor: (fileId: number) => Promise<void>;
  readDtypeBytes: (file: WeightFile, format: ModelTensorFormat) => Promise<Record<string, number>>;
};

const defaultDeps: RecordTensorDtypeBytesDeps = {
  dbRead: kyselyRead,
  dbWrite: kyselyWrite,
  loadCursor: () => dbKV.get<number>(CURSOR_KEY),
  saveCursor: (fileId) => dbKV.set(CURSOR_KEY, fileId),
  readDtypeBytes: (file, format) => withRetries(() => readHeaderDtypeBytes(file, format), 1, 1000),
};

/**
 * Stores, for each checkpoint weight file, the bytes of tensor data per dtype as its header states
 * them. A file that cannot be read is logged and left empty.
 */
export async function recordTensorDtypeBytes(
  now: Date,
  {
    dbRead,
    dbWrite,
    loadCursor,
    saveCursor,
    readDtypeBytes,
  }: RecordTensorDtypeBytesDeps = defaultDeps
) {
  const startedAt = Date.now();
  const settled = await dbRead
    .selectFrom('ModelFile')
    .select('id')
    .where('createdAt', '<', new Date(now.getTime() - SETTLE_MS))
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

  let cursor = (await loadCursor()) ?? 0;
  let recorded = 0;
  let failed = 0;

  while (settled && cursor < settled.id && Date.now() - startedAt < RUN_BUDGET_MS) {
    const files = await dbRead
      .selectFrom('ModelFile as mf')
      .innerJoin('ModelVersion as mv', 'mv.id', 'mf.modelVersionId')
      .innerJoin('Model as m', 'm.id', 'mv.modelId')
      .select(['mf.id', 'mf.url', 'mf.name', 'mf.sizeKB', 'mf.metadata'])
      .where('mf.id', '>', cursor)
      .where('mf.id', '<=', settled.id)
      .where('m.type', '=', 'Checkpoint')
      .where('mf.type', 'in', [...CHECKPOINT_WEIGHT_FILE_TYPES])
      .where('mf.tensorDtypeBytes', 'is', null)
      .orderBy('mf.id')
      .limit(BATCH_SIZE)
      .execute();

    const record = async (file: (typeof files)[number]) => {
      const format = inferTensorMetadataFormat({
        name: file.name,
        metadata: file.metadata as BasicFileMetadata | null,
      });
      if (!format) return;

      try {
        const dtypeBytes = await readDtypeBytes(file, format);
        await dbWrite
          .updateTable('ModelFile')
          .set({ tensorDtypeBytes: JSON.stringify(dtypeBytes) })
          .where('id', '=', file.id)
          .execute();
        recorded++;
      } catch (error) {
        failed++;
        logToAxiom({
          type: 'warning',
          name: JOB_NAME,
          message: 'Could not record tensor dtypes',
          fileId: file.id,
          error: safeError(error),
        });
      }
    };

    let done = 0;
    for (const group of chunk(files, CONCURRENCY)) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break;
      await Promise.all(group.map(record));
      done += group.length;
      cursor = group[group.length - 1].id;
    }
    if (done === files.length && files.length < BATCH_SIZE) cursor = settled.id;
    await saveCursor(cursor);
  }

  return { recorded, failed, cursor };
}

export const recordTensorDtypeBytesJob = createJob(JOB_NAME, '*/5 * * * *', () =>
  recordTensorDtypeBytes(new Date())
);
