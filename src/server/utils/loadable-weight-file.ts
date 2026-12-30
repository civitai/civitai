import { hasFailedScan } from '~/server/utils/failed-scan';
import type { ModelType, ScanResultCode } from '~/shared/utils/prisma/enums';
import { ScanResultCode as ScanResult } from '~/shared/utils/prisma/enums';

/**
 * File types the cluster can serve as weights. Types mirror the coverage view minus its
 * `trainingResults` disjunct — a training archive is not a weight.
 */
export const WEIGHT_FILE_TYPES = [
  'Model',
  'Pruned Model',
  'Diffusion Model',
  'UNet',
  'Negative',
  'VAE',
];

/** A file of a kind that can be weights, whatever its state: replaced, private or unscanned. */
export function isWeightFileType(file: { type: string }) {
  return WEIGHT_FILE_TYPES.includes(file.type);
}

export function versionWeightFiles<T extends { type: string }>(files: T[]) {
  return files.filter(isWeightFileType);
}

/**
 * Format is an allow-list because `format` is free text and frequently unset; a deny-list cannot
 * promise the loader only ever sees SafeTensor.
 */
const LOADABLE_FORMAT = 'SafeTensor';

type ScannedFile = {
  type: string;
  pickleScanResult?: ScanResultCode | null;
  virusScanResult?: ScanResultCode | null;
};

/**
 * GenerationCoverage's file test, stricter than hasFailedScan: a scanner Error on a file the generator
 * loads also uncovers the version. The migration that defines the view states the same rule in SQL.
 */
export function excludedFromCoverage(file: ScannedFile) {
  return (
    hasFailedScan(file) ||
    (isWeightFileType(file) &&
      (file.pickleScanResult === ScanResult.Error || file.virusScanResult === ScanResult.Error))
  );
}

type WeightFileCandidate = ScannedFile & {
  scannedAt?: Date | null;
  metadata?: { format?: string | null } | null;
};

/** A scanned weight file whose scan does not uncover the version, in any format. */
export function isServableWeightFile(file: WeightFileCandidate) {
  return !!file.scannedAt && isWeightFileType(file) && !excludedFromCoverage(file);
}

/**
 * A weight file the loader will serve for this model type. The format rule is scoped to
 * checkpoints to match the coverage view's checkpoint disjunct: applying it to every type would
 * refuse the PickleTensor embeddings and LoRAs the view deliberately keeps covered.
 */
export function isLoadableWeightFile(file: WeightFileCandidate, modelType: ModelType) {
  return (
    isServableWeightFile(file) &&
    !(modelType === 'Checkpoint' && file.metadata?.format !== LOADABLE_FORMAT)
  );
}
