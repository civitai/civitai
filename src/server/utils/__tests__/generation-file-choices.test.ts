import { beforeEach, describe, expect, it } from 'vitest';
import { Air } from '@civitai/orchestration-client';
import {
  getGenerationFileChoices,
  modelVersionToAir,
  resolveGenerationFile,
} from '~/server/utils/resource-air';
import { ScanResultCode } from '~/shared/utils/prisma/enums';

/**
 * Which of a version's files a user may pick for the generator, and the AIR each pick sends
 * (docs/features/paid-model-loading.md, "The user's pick").
 */

/** The global `@civitai/orchestration-client` stub returns `''` from `Air.stringify`; the AIR is the assertion. */
beforeEach(() => {
  (Air as unknown as Record<string, unknown>).stringify = ({
    ecosystem,
    type,
    source,
    id,
    version,
    modelFileId,
  }: Record<string, string>) =>
    `urn:air:${ecosystem}:${type}:${source}:${id}@${version}${
      modelFileId ? `+${modelFileId}` : ''
    }`;
});

const weights = (id: number, fp: string, overrides: Record<string, unknown> = {}) => ({
  id,
  type: 'Diffusion Model',
  visibility: 'Public',
  replacedAt: null,
  scannedAt: new Date(),
  pickleScanResult: ScanResultCode.Success,
  virusScanResult: ScanResultCode.Success,
  metadata: { format: 'SafeTensor', fp } as BasicFileMetadata,
  ...overrides,
});

const multiPrecision = [weights(1, 'fp8'), weights(2, 'int4'), weights(3, 'bf16')];

const ids = (files: { id: number }[]) => files.map((f) => f.id).sort();

describe('getGenerationFileChoices', () => {
  it('offers every loadable Public file of the default file type on a checkpoint', () => {
    expect(ids(getGenerationFileChoices(multiPrecision, 'Checkpoint'))).toEqual([1, 2, 3]);
  });

  it('offers nothing on a LoRA, whose smaller file would drop its additional resource charge', () => {
    expect(getGenerationFileChoices(multiPrecision, 'LORA')).toEqual([]);
  });

  it('leaves out files the orchestrator could not be served, the loader would refuse, or of another type', () => {
    const files = [
      weights(1, 'bf16'),
      weights(2, 'int8', { visibility: 'Sensitive' }),
      weights(3, 'fp8', { replacedAt: new Date() }),
      weights(4, 'int4', { scannedAt: null }),
      weights(5, 'nf4', { virusScanResult: ScanResultCode.Danger }),
      weights(6, 'nvfp4', { pickleScanResult: ScanResultCode.Error }),
      weights(7, 'fp16', { metadata: { format: 'GGUF', fp: 'fp16' } }),
      weights(8, 'mxfp8', { type: 'Model' }),
      weights(9, 'fp32'),
    ];
    expect(ids(getGenerationFileChoices(files, 'Checkpoint'))).toEqual([1, 9]);
  });

  it('keeps an unscanned default among the choices, since it is what loads without a pick', () => {
    const files = [weights(1, 'fp8', { scannedAt: null }), weights(2, 'bf16')];
    expect(ids(getGenerationFileChoices(files, 'Checkpoint'))).toEqual([1, 2]);
  });

  it('offers nothing when only one file qualifies', () => {
    const files = [weights(1, 'fp8'), weights(2, 'bf16', { scannedAt: null })];
    expect(getGenerationFileChoices(files, 'Checkpoint')).toEqual([]);
  });

  it('offers nothing when the default is not Public, which the orchestrator is never served', () => {
    const files = [
      weights(1, 'bf16', { visibility: 'Sensitive' }),
      weights(2, 'int8', { visibility: 'Sensitive' }),
    ];
    expect(getGenerationFileChoices(files, 'Checkpoint')).toEqual([]);
  });
});

describe('modelVersionToAir with a picked file', () => {
  const version = {
    id: 3373630,
    baseModel: 'Krea 2',
    model: { id: 2735032, type: 'Checkpoint' as const },
    files: multiPrecision,
  };

  it('pins a file other than the default', () => {
    expect(modelVersionToAir(version, 3)).toMatch(/:diffusionmodel:civitai:2735032@3373630\+3$/);
  });

  it('leaves a pick of the default unpinned, the AIR generation has always sent', () => {
    // fp8 (1) is the default under the serving order.
    expect(modelVersionToAir(version, 1)).toBe(modelVersionToAir(version));
    expect(modelVersionToAir(version, 1)).toMatch(/@3373630$/);
  });
});

describe('resolveGenerationFile', () => {
  const files = multiPrecision.map((f) => ({ ...f, name: `m_${f.id}.safetensors`, sizeKB: 1 }));
  const resolve = (requestedFileId?: number, canPick = true) =>
    resolveGenerationFile({ files, modelType: 'Checkpoint', canPick, requestedFileId });

  it('loads and pins a non-default pick', () => {
    const r = resolve(3);
    expect(r.generationFile?.id).toBe(3);
    expect(r.pinnedFileId).toBe(3);
    expect(r.file?.label).toBe('bf16');
    expect(r.refused).toBe(false);
  });

  it('keeps a pick of the default unpinned', () => {
    const r = resolve(1);
    expect(r.generationFile?.id).toBe(1);
    expect(r.pinnedFileId).toBeUndefined();
    expect(r.fileId).toBe(1);
  });

  it('refuses a pick that is not a choice rather than loading the default in its place', () => {
    expect(resolve(99)).toMatchObject({ refused: true, pinnedFileId: undefined });
  });

  it('refuses every pick, and offers none, when the user may not pick', () => {
    expect(resolve(3, false)).toMatchObject({ refused: true, fileChoices: undefined });
    expect(resolve(undefined, false)).toMatchObject({ refused: false, fileChoices: undefined });
  });
});
