import type { Prisma, PrismaClient } from '@prisma/client';
import { restoreFingerprint, type SavedRow, utcIso } from './maintenance-rescan-restore.lib';

type Db = Pick<PrismaClient, '$queryRaw'>;
export type CurrentRow = SavedRow & { modelVersionId: number };

type RawRow = Omit<CurrentRow, 'scannedAt' | 'scanRequestedAt'> & {
  scannedAt: Date | null;
  scanRequestedAt: Date | null;
};

export async function readCurrent(db: Db, fileIds: number[]): Promise<CurrentRow[]> {
  const rows = await db.$queryRaw<RawRow[]>`
    SELECT f.id, f.url, f."modelVersionId",
      f."virusScanResult"::text AS "virusScanResult", f."virusScanMessage",
      f."pickleScanResult"::text AS "pickleScanResult", f."pickleScanMessage",
      f."scannedAt", f."scanRequestedAt", f."headerData", f."rawScanResult",
      COALESCE((SELECT json_agg(json_build_object('type', h.type, 'hash', h.hash))
                FROM "ModelFileHash" h WHERE h."fileId" = f.id), '[]'::json) AS hashes
    FROM "ModelFile" f WHERE f.id = ANY(${fileIds}::int[])`;
  return rows.map((row) => ({
    ...row,
    scannedAt: utcIso(row.scannedAt),
    scanRequestedAt: utcIso(row.scanRequestedAt),
  }));
}

const jsonb = (value: unknown) =>
  value === null || value === undefined ? null : JSON.stringify(value);
const timestamp = (value: string | null) => utcIso(value)?.replace('Z', '') ?? null;

/**
 * Puts a file's scan fields and hashes back to `saved`, in one transaction, only if its current
 * fields and `saved` still have the fingerprint the reviewed dry run printed. `keep` receives the
 * row it replaces before anything is written, so the undo line exists even if the process dies
 * after the commit; if `keep` throws, nothing is written. scanRequestedAt is left as is: it records
 * a request, not a result.
 */
export async function restoreFile(
  db: PrismaClient,
  saved: SavedRow,
  expectedFingerprint: string,
  keep: (replaced: CurrentRow) => void,
  noResultOk = false
): Promise<{ restored: CurrentRow } | { refused: string }> {
  return db.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT 1 FROM "ModelFile" WHERE id = ${saved.id} FOR UPDATE`;
    const [current] = await readCurrent(tx, [saved.id]);
    if (!current) return { refused: 'file not found' };
    if (current.url !== saved.url) return { refused: 'url changed since the snapshot' };
    if (restoreFingerprint(current, saved, noResultOk) !== expectedFingerprint)
      return { refused: 'the row or the saved line changed since the dry run' };

    keep(current);
    await tx.$executeRaw`
      UPDATE "ModelFile" SET
        "virusScanResult" = ${saved.virusScanResult}::"ScanResultCode",
        "virusScanMessage" = ${saved.virusScanMessage},
        "pickleScanResult" = ${saved.pickleScanResult}::"ScanResultCode",
        "pickleScanMessage" = ${saved.pickleScanMessage},
        "scannedAt" = ${timestamp(saved.scannedAt)}::timestamp(3),
        "headerData" = ${jsonb(saved.headerData)}::jsonb,
        "rawScanResult" = ${jsonb(saved.rawScanResult)}::jsonb
      WHERE id = ${saved.id}`;
    await tx.$executeRaw`DELETE FROM "ModelFileHash" WHERE "fileId" = ${saved.id}`;
    for (const { type, hash } of saved.hashes)
      await tx.$executeRaw`
        INSERT INTO "ModelFileHash" ("fileId", type, hash)
        VALUES (${saved.id}, ${type}::"ModelHashType", ${hash})`;
    return { restored: current };
  });
}
