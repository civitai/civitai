import type { Kysely } from 'kysely';
import * as z from 'zod';
import type { DB } from '@civitai/db-schema/kysely';
import { unverifiedVirusScanCandidates } from '@civitai/db-queries/model-file-scan';
import { kyselyWrite } from '~/server/db/kyselyDb';
import {
  applyScanOutcome,
  storedScanClearedPastSizeLimit,
} from '~/server/services/model-file-scan.service';

export const MAX_SIZE_LIMITED_CLEAR_FILES = 50;

export const clearSizeLimitedVirusScansSchema = z
  .object({
    fileIds: z
      .array(z.number().int().positive())
      .min(1)
      .max(MAX_SIZE_LIMITED_CLEAR_FILES)
      .transform((ids) => [...new Set(ids)]),
    dryRun: z.boolean().default(true),
    maxCleared: z.number().int().min(1).max(MAX_SIZE_LIMITED_CLEAR_FILES).optional(),
  })
  .refine((input) => input.dryRun || input.maxCleared !== undefined, {
    message: 'maxCleared is required to write',
    path: ['maxCleared'],
  });
export type ClearSizeLimitedVirusScansInput = z.output<typeof clearSizeLimitedVirusScansSchema>;

type ClearableFile = { id: number; modelVersionId: number };

export type ClearSizeLimitedVirusScansResult = {
  dryRun: boolean;
  requested: number[];
  candidates: number[];
  clearable: ClearableFile[];
  notClearable: number[];
  cleared: number[];
  failed: { id: number; reason: string }[];
  notAttempted: number[];
  /** Set when a stop fired before the first write; nothing was written. */
  refused?: {
    stop: 'notClearable' | 'overCap';
    clearable: number;
    notClearable: number;
    maxCleared: number;
  };
};

const applySizeLimitedClear = ({ id, modelVersionId }: ClearableFile) =>
  applyScanOutcome({ fileId: id, modelVersionId, virusUnverified: true, virusSizeLimited: true });

/**
 * Re-derives the virus verdict of the named Pending model files from the scan result already stored,
 * no rescan: each file `storedScanClearedPastSizeLimit` clears goes through applyScanOutcome as the
 * scan webhook writes it. Every read is on the primary.
 *
 * Writes nothing unless every named file is clearable and there are at most `maxCleared` of them,
 * and stops at the first file that does not read back Success.
 */
export async function clearSizeLimitedVirusScans(
  { fileIds, dryRun, maxCleared }: ClearSizeLimitedVirusScansInput,
  {
    db = kyselyWrite,
    apply = applySizeLimitedClear,
  }: { db?: Kysely<DB>; apply?: typeof applySizeLimitedClear } = {}
): Promise<ClearSizeLimitedVirusScansResult> {
  // An empty list would select every candidate.
  if (!fileIds.length) throw new Error('fileIds is required');
  const candidates = await unverifiedVirusScanCandidates(db, { fileIds });
  const clearable = candidates
    .filter((row) => storedScanClearedPastSizeLimit(row.rawScanResult))
    .map(({ id, modelVersionId }) => ({ id, modelVersionId }));
  const clearableIds = new Set(clearable.map((file) => file.id));
  const result: ClearSizeLimitedVirusScansResult = {
    dryRun,
    requested: fileIds,
    candidates: candidates.map((row) => row.id),
    clearable,
    notClearable: fileIds.filter((id) => !clearableIds.has(id)),
    cleared: [],
    failed: [],
    notAttempted: [],
  };
  if (dryRun) return result;

  const cap = maxCleared ?? 0;
  const stop =
    result.notClearable.length > 0
      ? 'notClearable'
      : clearable.length > cap
      ? 'overCap'
      : undefined;
  if (stop) {
    result.refused = {
      stop,
      clearable: clearable.length,
      notClearable: result.notClearable.length,
      maxCleared: cap,
    };
    result.notAttempted = clearable.map((file) => file.id);
    return result;
  }

  for (const [index, file] of clearable.entries()) {
    const reason = await clearOne(db, file, apply);
    if (reason) {
      result.failed.push({ id: file.id, reason });
      result.notAttempted = clearable.slice(index + 1).map((rest) => rest.id);
      break;
    }
    result.cleared.push(file.id);
  }
  return result;
}

/** Clears one file; returns why it was not cleared, or undefined once it reads back Success. */
async function clearOne(
  db: Kysely<DB>,
  file: ClearableFile,
  apply: typeof applySizeLimitedClear
): Promise<string | undefined> {
  const verdict = async () =>
    (
      await db
        .selectFrom('ModelFile')
        .select('virusScanResult')
        .where('id', '=', file.id)
        .executeTakeFirst()
    )?.virusScanResult ?? 'missing';
  try {
    // Judged again: a reset or a rescan since the batch read stands.
    const [current] = await unverifiedVirusScanCandidates(db, { fileIds: [file.id] });
    if (!current || !storedScanClearedPastSizeLimit(current.rawScanResult))
      return `no longer clearable (virusScanResult is ${await verdict()})`;
    await apply(file);
    const after = await verdict();
    return after === 'Success' ? undefined : `virusScanResult is ${after} after the write`;
  } catch (e) {
    // applyScanOutcome refreshes caches after its write, so a throw can follow a landed verdict.
    const message = e instanceof Error ? e.message : String(e);
    return `${message} (virusScanResult is ${await verdict().catch(() => 'unread')})`;
  }
}
