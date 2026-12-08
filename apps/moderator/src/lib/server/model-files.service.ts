import { dbRead } from './db';

export type ModelFile = {
  id: number;
  name: string;
  /** `Model`, `Training Data`, `Pruned Model`, `Config`, … — what the file is FOR. */
  type: string;
  sizeKB: number;
  /** `SafeTensor`, `PickleTensor`, `GGUF`, … from the file metadata, when the uploader gave one. */
  format: string | null;
  /** `Pending` / `Success` / `Danger` / `Error` — the two scanners, kept apart. */
  pickleScan: string;
  virusScan: string;
  visibility: string;
  /** Bytes deleted, row kept. */
  purged: boolean;
};

const metaString = (meta: unknown, key: string): string | null => {
  const v = meta && typeof meta === 'object' ? (meta as Record<string, unknown>)[key] : undefined;
  return typeof v === 'string' && v ? v : null;
};

/** A model's current files by version. A replaced file is history, and listing it beside its
 *  replacement reads as the version shipping both. Same filter as `getVersions`' counts. */
export async function getCurrentFiles(modelId: number): Promise<Map<number, ModelFile[]>> {
  const rows = await dbRead
    .selectFrom('ModelFile as mf')
    .innerJoin('ModelVersion as mv', 'mv.id', 'mf.modelVersionId')
    .select([
      'mf.id',
      'mf.modelVersionId',
      'mf.name',
      'mf.type',
      'mf.sizeKB',
      'mf.metadata',
      'mf.pickleScanResult',
      'mf.virusScanResult',
      'mf.visibility',
      'mf.dataPurged',
    ])
    .where('mv.modelId', '=', modelId)
    .where('mf.replacedAt', 'is', null)
    .orderBy('mf.id', 'asc')
    .execute();

  const byVersion = new Map<number, ModelFile[]>();
  for (const f of rows) {
    const list = byVersion.get(f.modelVersionId) ?? [];
    list.push({
      id: f.id,
      name: f.name,
      type: f.type,
      sizeKB: Number(f.sizeKB ?? 0),
      format: metaString(f.metadata, 'format'),
      pickleScan: f.pickleScanResult,
      virusScan: f.virusScanResult,
      visibility: f.visibility,
      purged: f.dataPurged,
    });
    byVersion.set(f.modelVersionId, list);
  }
  return byVersion;
}
