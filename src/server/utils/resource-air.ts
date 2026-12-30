import { isLoadableWeightFile, versionWeightFiles } from '~/server/utils/loadable-weight-file';
import { getPrimaryFile, sortByQuality } from '~/server/utils/model-helpers';
import { stringifyAIR } from '~/shared/utils/air';
import { modelFileScanAir } from '~/shared/utils/model-file-scan-air';
import type { ModelType, ScanResultCode } from '~/shared/utils/prisma/enums';
import { ModelFileVisibility } from '~/shared/utils/prisma/enums';
import { getFileLabel } from '~/utils/file-display-helpers';

export type GenerationFileCandidate = {
  id: number;
  type: string;
  metadata: BasicFileMetadata;
  visibility: string;
  /** Absent when the caller's query already excluded replaced files. */
  replacedAt?: Date | null;
  scannedAt?: Date | null;
  pickleScanResult?: ScanResultCode | null;
  virusScanResult?: ScanResultCode | null;
};

export const generationFileSelect = {
  id: true,
  type: true,
  metadata: true,
  visibility: true,
  replacedAt: true,
  scannedAt: true,
  pickleScanResult: true,
  virusScanResult: true,
} as const;

/**
 * The file the orchestrator loads for a version, and so the one its AIR describes. Every surface
 * that builds, submits or invalidates a generation AIR must choose through here — pinned by
 * `no-divergent-generation-file.test.ts`.
 *
 * Public files only when there are any, because the orchestrator reads the mini endpoint with no
 * user and is served nothing else. Ties go to the oldest file rather than to query row order.
 */
export function getGenerationFile<T extends GenerationFileCandidate>(
  files: T[],
  preferences?: Parameters<typeof getPrimaryFile>[1]
): T | null {
  const current = files.filter((file) => file.replacedAt == null);
  const publicFiles = current.filter((file) => file.visibility === ModelFileVisibility.Public);
  const pool = (publicFiles.length ? publicFiles : current).sort((a, b) => a.id - b.id);
  return getPrimaryFile(pool, preferences) ?? null;
}

/**
 * The default file plus every other current Public file of the same `ModelFile.type` the loader
 * will serve; empty unless there are two or more.
 *
 * Checkpoints only: a smaller file of a LoRA would drop its `additionalResourceCharge`. Public
 * only, with no fallback, because the orchestrator reads the mini endpoint with no user and is
 * served nothing else. Same type only, so a pin never changes the AIR's type segment.
 */
export function getGenerationFileChoices<T extends GenerationFileCandidate>(
  files: T[],
  modelType: ModelType
): T[] {
  if (modelType !== 'Checkpoint') return [];
  const generationFile = getGenerationFile(files);
  if (generationFile?.visibility !== ModelFileVisibility.Public) return [];
  const choices = files.filter(
    (file) =>
      file === generationFile ||
      (file.replacedAt == null &&
        file.visibility === ModelFileVisibility.Public &&
        file.type === generationFile.type &&
        isLoadableWeightFile(file, modelType))
  );
  return choices.length > 1 ? sortByQuality(choices) : [];
}

type GenerationFileWithName = GenerationFileCandidate & { name: string; sizeKB: number };

/**
 * The file the generator loads for one resource, given the user's pick. A pick that is not a
 * choice comes back `refused` (generationFile is still the default) and the caller must reject
 * it: the quote the user saw named the file they picked. `pinnedFileId` is set only for a
 * non-default pick, because the default's AIR stays unpinned (`modelVersionToAir`).
 */
export function resolveGenerationFile<T extends GenerationFileWithName>({
  files,
  modelType,
  canPick,
  requestedFileId,
}: {
  files: T[];
  modelType: ModelType;
  canPick: boolean;
  requestedFileId?: number;
}) {
  const defaultFile = getGenerationFile(files);
  const choices = canPick ? getGenerationFileChoices(files, modelType) : [];
  const pickedFile =
    requestedFileId != null ? choices.find((file) => file.id === requestedFileId) : undefined;
  const generationFile = pickedFile ?? defaultFile;
  const fileChoices = choices.length
    ? choices.map((file) => ({
        id: file.id,
        label: getFileLabel(file) ?? undefined,
        name: file.name,
        sizeKB: Math.round(file.sizeKB),
        isDefault: file.id === defaultFile?.id,
      }))
    : undefined;
  return {
    generationFile,
    pinnedFileId: pickedFile && pickedFile.id !== defaultFile?.id ? pickedFile.id : undefined,
    fileId: pickedFile?.id,
    fileChoices,
    file: fileChoices?.find((choice) => choice.id === generationFile?.id),
    refused: requestedFileId != null && !pickedFile,
  };
}

export type ModelVersionAirInput = {
  id: number;
  baseModel: string;
  model: { id: number; type: ModelType };
  files?: GenerationFileCandidate[] | null;
};

export const modelVersionAirSelect = {
  id: true,
  baseModel: true,
  model: { select: { id: true, type: true } },
  files: { select: generationFileSelect },
} as const;

/** Passing `files` can change the AIR (a Checkpoint whose generation file is a diffusion model /
 *  UNET advertises that kind — see `fileTypeUrnMap`), so a caller with files and one without are
 *  asking about different resources.
 *
 *  `fileId` (needs `files`, to know the default) pins a file other than the default
 *  (`+<fileId>`); the default's AIR stays unpinned, matching what generation sends. */
export function modelVersionToAir(
  { id, baseModel, model, files }: ModelVersionAirInput,
  fileId?: number
) {
  const generationFile = files?.length ? getGenerationFile(files) : undefined;
  return stringifyAIR({
    baseModel,
    type: model.type,
    modelId: model.id,
    id,
    fileType: generationFile?.type,
    fileId: fileId != null && fileId !== generationFile?.id ? fileId : undefined,
  });
}

/**
 * A superset of the AIRs the site builds for a version (generation, the mini endpoint, file scans),
 * since the orchestrator caches per exact AIR string. Weight files count in any state (replaced,
 * private, unscanned) so a file that just changed state is still evicted. The plain AIR and the
 * file-kind AIR are both kept: a Checkpoint whose file is a diffusion model or UNet is reachable
 * under either.
 */
export function modelVersionAirVariants({ id, baseModel, model, files }: ModelVersionAirInput) {
  const air = (fileType?: string, fileId?: number) =>
    stringifyAIR({ baseModel, type: model.type, modelId: model.id, id, fileType, fileId });
  const weightFiles = versionWeightFiles(files ?? []);
  return [
    air(),
    ...weightFiles.flatMap((file) => [
      air(file.type),
      air(file.type, file.id),
      modelFileScanAir({
        fileId: file.id,
        modelVersionId: id,
        modelId: model.id,
        modelType: model.type,
        baseModel,
      }),
    ]),
  ];
}
