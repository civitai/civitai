import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as OrchestratorModels from '~/server/services/orchestrator/models';
import type * as ResourceData from '~/server/redis/resource-data.redis';

// One local served both clients. Everything this file drives is dbWrite —
// modelFile.findUnique/update (model-file-scan.service:132, :161, :203), modelFileHash.*
// (:171, :213, :214), modelVersion.findUnique (:339, :686), modelFile.updateMany (:670) —
// EXCEPT rescanModel's modelFile.findMany at :616, which is dbRead. One line decides it.
const mockDbWrite = dbMock.dbWrite;
const mockDbRead = dbMock.dbRead;
const mockLogToAxiom = loggingMock.logToAxiom;
const mockSetNxKeepTtlWithEx = redisMock.sysRedis.setNxKeepTtlWithEx;
// The failed-scan bust throttle is a cache: it lives on the cluster client.
const mockBustSetNx = redisMock.redis.setNxKeepTtlWithEx;

const {
  mockGetWorkflow,
  mockHeadBlob,
  mockDeleteFilesForModelVersionCache,
  mockCreateNotification,
  mockModelsSearchIndexQueueUpdate,
  mockDataForModelsCacheRefresh,
  mockCreateModelFileScanRequest,
  mockModelFileScanSubmissionError,
  mockLimitConcurrency,
  mockUnpublishModelById,
  mockCheckMinorHashOnScan,
  mockCheckPoiHashOnScan,
  mockCheckDuplicateHashOnScan,
  mockIsFlipt,
  mockBustOrchestratorModelCache,
  mockBustOrchestratorScannedFileCache,
  mockResourceDataBust,
  mockUnpublishModelVersionById,
} = vi.hoisted(() => {
  // Test-local copy of the real error class so rescanModel's instanceof
  // check resolves without importing the real orchestrator module.
  class MockModelFileScanSubmissionError extends Error {
    constructor(
      message: string,
      public readonly code: 'not-found' | 'transient',
      public readonly status?: number,
      public readonly orchestratorMessages?: string[]
    ) {
      super(message);
      this.name = 'ModelFileScanSubmissionError';
    }
  }
  return {
    mockGetWorkflow: vi.fn(),
    mockHeadBlob: vi.fn(),
    mockDeleteFilesForModelVersionCache: vi.fn().mockResolvedValue(undefined),
    mockCreateNotification: vi.fn().mockResolvedValue(undefined),
    mockModelsSearchIndexQueueUpdate: vi.fn().mockResolvedValue(undefined),
    mockDataForModelsCacheRefresh: vi.fn().mockResolvedValue(undefined),
    mockCreateModelFileScanRequest: vi.fn(),
    mockModelFileScanSubmissionError: MockModelFileScanSubmissionError,
    // sequential runner so per-file effects assert deterministically
    mockLimitConcurrency: vi.fn(async (tasks: Array<() => Promise<unknown>>) => {
      for (const t of tasks) await t();
    }),
    mockUnpublishModelById: vi.fn().mockResolvedValue({}),
    mockCheckMinorHashOnScan: vi.fn().mockResolvedValue('skipped'),
    mockCheckPoiHashOnScan: vi.fn().mockResolvedValue('skipped'),
    mockCheckDuplicateHashOnScan: vi.fn().mockResolvedValue('none'),
    mockIsFlipt: vi.fn().mockResolvedValue(true),
    mockBustOrchestratorModelCache: vi.fn().mockResolvedValue(undefined),
    mockBustOrchestratorScannedFileCache: vi.fn().mockResolvedValue(undefined),
    mockResourceDataBust: vi.fn().mockResolvedValue(undefined),
    mockUnpublishModelVersionById: vi.fn().mockResolvedValue({}),
  };
});

vi.mock('@civitai/orchestration-client', async () => ({
  ...(await import('../orchestrator/__tests__/civitai-client.stub')).civitaiClientStub(),
  getWorkflow: mockGetWorkflow,
  headBlob: mockHeadBlob,
  submitWorkflow: vi.fn(),
  createCivitaiClient: vi.fn(),
  WorkflowStatus: { Pending: 'Pending', Running: 'Running', Completed: 'Completed' },
  TimeSpan: { fromDays: vi.fn(), fromHours: vi.fn() },
}));

vi.mock('~/server/services/orchestrator/client', () => ({
  internalOrchestratorClient: {},
}));

vi.mock('~/server/redis/caches', () => ({
  dataForModelsCache: { refresh: mockDataForModelsCacheRefresh },
}));

vi.mock('~/server/search-index', () => ({
  modelsSearchIndex: { queueUpdate: mockModelsSearchIndexQueueUpdate },
}));

vi.mock('~/server/services/model-file.service', () => ({
  deleteFilesForModelVersionCache: mockDeleteFilesForModelVersionCache,
  findOfficialFileByHash: vi.fn(),
}));

vi.mock('~/server/services/notification.service', () => ({
  createNotification: mockCreateNotification,
}));

vi.mock('~/server/services/orchestrator/models', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestratorModels>()),
  bustOrchestratorModelCache: mockBustOrchestratorModelCache,
  bustOrchestratorScannedFileCache: mockBustOrchestratorScannedFileCache,
}));

vi.mock('~/server/redis/resource-data.redis', async (importOriginal) => ({
  ...(await importOriginal<typeof ResourceData>()),
  resourceDataCache: { bust: mockResourceDataBust },
}));

vi.mock('~/server/services/orchestrator/orchestrator.service', () => ({
  createModelFileScanRequest: mockCreateModelFileScanRequest,
  ModelFileScanSubmissionError: mockModelFileScanSubmissionError,
}));

vi.mock('~/server/utils/concurrency-helpers', () => ({
  limitConcurrency: mockLimitConcurrency,
}));

const {
  mockSubmitTrainingDataScanSafe,
  mockTrainingDataObjectUnchanged,
  mockUncount,
  mockExtractionFailedTooOften,
} = vi.hoisted(() => ({
  mockSubmitTrainingDataScanSafe: vi.fn(),
  mockTrainingDataObjectUnchanged: vi.fn(),
  mockUncount: vi.fn(),
  mockExtractionFailedTooOften: vi.fn(),
}));
vi.mock('~/server/services/training-data-scan.service', () => ({
  TRAINING_DATA_BLOB_SCAN: 'training-data-blob',
  TRAINING_DATA_EXTRACTION_GAVE_UP: 'The archive could not be listed after 2 scans.',
  TRAINING_DATA_REFUSED: "This zip can't be published.",
  submitTrainingDataScanSafe: mockSubmitTrainingDataScanSafe,
  trainingDataObjectUnchanged: mockTrainingDataObjectUnchanged,
  uncountUnconfirmedResubmit: mockUncount,
  extractionFailedTooOften: mockExtractionFailedTooOften,
}));

// model.service.ts has a heavy import surface (clickhouse, redis, search-index,
// etc) but we only need its `unpublishModelById` for unpublishBlockedModel.
// Stub the whole module to avoid loading its dep tree.
vi.mock('~/server/services/model.service', () => ({
  unpublishModelById: mockUnpublishModelById,
}));

vi.mock('~/server/services/model-version.service', () => ({
  addLinkedComponent: vi.fn(),
  unpublishModelVersionById: mockUnpublishModelVersionById,
}));

vi.mock('~/server/services/duplicate-model-hash.service', () => ({
  checkDuplicateHashOnScan: mockCheckDuplicateHashOnScan,
}));

vi.mock('~/server/services/minor-hash.service', () => ({
  checkMinorHashOnScan: mockCheckMinorHashOnScan,
  MINOR_HASH_FILE_TYPE: 'Model',
}));
vi.mock('~/server/services/poi-hash.service', () => ({
  checkPoiHashOnScan: mockCheckPoiHashOnScan,
}));

// Default ON so the existing wiring tests exercise the real path; the gate's
// off-state is asserted explicitly below.
vi.mock('~/server/flipt/client', () => ({
  isFlipt: mockIsFlipt,
  FLIPT_FEATURE_FLAGS: {
    MINOR_HASH_AUTO_FLAG: 'minor-hash-auto-flag',
    POI_HASH_AUTO_FLAG: 'poi-hash-auto-flag',
  },
}));

import {
  applyScanOutcome,
  deriveSshsHash,
  examinePickleImports,
  normalizeScanHashes,
  processModelFileScanResult,
  rescanModel,
  storedScanClearedPastSizeLimit,
  unpublishBlockedModel,
} from '~/server/services/model-file-scan.service';
import { ModelHashType, ScanResultCode } from '~/shared/utils/prisma/enums';
import { findOfficialFileByHash } from '~/server/services/model-file.service';
import { addLinkedComponent } from '~/server/services/model-version.service';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import { constants } from '~/server/common/constants';
import { hasFailedScan } from '~/server/utils/failed-scan';
import { TRAINING_DATA_MAX_RATED_ENTRIES } from '~/server/services/training-data-rating';

// Every hash writer runs through normalizeScanHashes, which DERIVES rows (SHA256_12 from SHA256,
// a truncated AutoV3) on top of what the orchestrator sent. So these assertions name the exact
// set of type=hash pairs written: a new derivation shows up as an unexpected member rather than
// as arithmetic that needs re-doing, and a wrong derivation shows up as a wrong value.
const hashRowsWritten = (callIndex = 0) => {
  const { data } = mockDbWrite.modelFileHash.createMany.mock.calls[callIndex][0] as {
    data: { fileId: number; type: ModelHashType; hash: string }[];
  };
  return data.map(({ fileId, type, hash }) => `${fileId}:${type}=${hash}`).sort();
};

const expectHashRows = (expected: string[], callIndex = 0) =>
  expect(hashRowsWritten(callIndex)).toEqual([...expected].sort());

// Long enough that a slice is observable — 'sha' would make SHA256_12 identical to SHA256.
const SHA256_FIXTURE = 'a'.repeat(60) + 'beef';
const AUTOV3_FIXTURE = 'c'.repeat(60) + 'dead';

describe('model-file-scan.service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsFlipt.mockResolvedValue(true);
  });

  // ==========================================================================
  // examinePickleImports — pure function, payload normalization
  // ==========================================================================
  describe('examinePickleImports', () => {
    it('returns no danger and null message when exitCode is null (scan did not run)', () => {
      const result = examinePickleImports({ exitCode: null });
      expect(result).toEqual({ pickleScanMessage: null, hasDanger: false });
    });

    it('returns no danger and null message when exitCode is undefined', () => {
      const result = examinePickleImports({});
      expect(result).toEqual({ pickleScanMessage: null, hasDanger: false });
    });

    it('returns no danger and null message when exitCode is -1 (scan skipped)', () => {
      const result = examinePickleImports({ exitCode: -1 });
      expect(result).toEqual({ pickleScanMessage: null, hasDanger: false });
    });

    it('returns "No Pickle imports" when exitCode is 0 and no imports present', () => {
      const result = examinePickleImports({
        exitCode: 0,
        dangerousImports: [],
        globalImports: [],
      });
      expect(result).toEqual({ pickleScanMessage: 'No Pickle imports', hasDanger: false });
    });

    it('handles null dangerousImports and globalImports as empty', () => {
      const result = examinePickleImports({
        exitCode: 0,
        dangerousImports: null,
        globalImports: null,
      });
      expect(result).toEqual({ pickleScanMessage: 'No Pickle imports', hasDanger: false });
    });

    it('reports no danger for safe global imports only', () => {
      const result = examinePickleImports({
        exitCode: 0,
        dangerousImports: [],
        globalImports: ['torch,nn'],
      });
      expect(result.hasDanger).toBe(false);
      expect(result.pickleScanMessage).toContain('Detected Pickle imports (1)');
      expect(result.pickleScanMessage).not.toContain('Dangerous import detected');
      expect(result.pickleScanMessage).toContain('torch.nn');
    });

    it('reports danger when dangerousImports are present', () => {
      const result = examinePickleImports({
        exitCode: 1,
        dangerousImports: ['os,system'],
        globalImports: [],
      });
      expect(result.hasDanger).toBe(true);
      expect(result.pickleScanMessage).toContain('Dangerous import detected');
      expect(result.pickleScanMessage).toContain('*os.system*');
    });

    it('lists a pytorch_lightning ModelCheckpoint global without reporting danger', () => {
      const result = examinePickleImports({
        exitCode: 0,
        dangerousImports: [],
        globalImports: ['pytorch_lightning.callbacks.model_checkpoint,ModelCheckpoint'],
      });
      expect(result.hasDanger).toBe(false);
      expect(result.pickleScanMessage).not.toContain('Dangerous import detected');
      expect(result.pickleScanMessage).toContain(
        'pytorch_lightning.callbacks.model_checkpoint.ModelCheckpoint'
      );
    });

    it('still reports danger when a dangerous import comes with a ModelCheckpoint global', () => {
      const result = examinePickleImports({
        exitCode: 0,
        dangerousImports: ['os,system'],
        globalImports: ['pytorch_lightning.callbacks.model_checkpoint,ModelCheckpoint'],
      });
      expect(result.hasDanger).toBe(true);
      expect(result.pickleScanMessage).toContain('*os.system*');
      expect(result.pickleScanMessage).not.toContain(
        '*pytorch_lightning.callbacks.model_checkpoint.ModelCheckpoint*'
      );
    });

    it('decodes URL-encoded import names', () => {
      const result = examinePickleImports({
        exitCode: 0,
        dangerousImports: ['os%2Csystem'],
        globalImports: [],
      });
      expect(result.pickleScanMessage).toContain('*os.system*');
    });

    it('counts both dangerous and global imports in the header', () => {
      const result = examinePickleImports({
        exitCode: 0,
        dangerousImports: ['os,system'],
        globalImports: ['torch,nn', 'numpy,array'],
      });
      expect(result.pickleScanMessage).toContain('Detected Pickle imports (3)');
    });
  });

  // ==========================================================================
  // applyScanOutcome — DB writes are the contract; cover every branch.
  // ==========================================================================
  describe('applyScanOutcome', () => {
    const baseFile = {
      id: 1,
      type: 'Model',
      modelVersionId: 100,
      modelVersion: { modelId: 200, baseModel: 'SDXL 1.0', model: { type: 'Checkpoint' } },
    };

    function setupFileFound(file: typeof baseFile | null = baseFile) {
      mockDbWrite.modelFile.findUnique.mockResolvedValue(file);
      mockDbWrite.modelFile.update.mockResolvedValue({});
      mockDbWrite.$transaction.mockResolvedValue([]);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);
    }

    it('returns without writes when the file is not found', async () => {
      setupFileFound(null);

      await applyScanOutcome({ fileId: 999, modelVersionId: 42 });

      expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
      expect(mockDeleteFilesForModelVersionCache).not.toHaveBeenCalled();
    });

    it('on failed=true, bumps scanRequestedAt and skips all other writes', async () => {
      setupFileFound();

      await applyScanOutcome({ fileId: 1, failed: true });

      expect(mockDbWrite.modelFile.update).toHaveBeenCalledTimes(1);
      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { scanRequestedAt: expect.any(Date) },
      });
      expect(mockDeleteFilesForModelVersionCache).not.toHaveBeenCalled();
      expect(mockModelsSearchIndexQueueUpdate).not.toHaveBeenCalled();
      expect(mockDataForModelsCacheRefresh).not.toHaveBeenCalled();
    });

    // A cached failing answer must not outlive the scan that hit it.
    describe('busting the orchestrator after a failed scan', () => {
      beforeEach(() => {
        const held = new Set<string>();
        mockBustSetNx.mockImplementation(async (key: string) => {
          if (held.has(key)) return false;
          held.add(key);
          return true;
        });
      });

      afterEach(() => mockBustSetNx.mockReset());

      it('keeps its once-per-window markers on the cache cluster, not in system Redis', async () => {
        setupFileFound();
        mockSetNxKeepTtlWithEx.mockClear();

        await applyScanOutcome({ fileId: 1, failed: true });

        expect(mockBustSetNx.mock.calls.map(([key]) => key)).toEqual([
          'webhooks:model-file-scan:failure-bust:100',
          'webhooks:model-file-scan:failure-bust:file:1',
        ]);
        expect(mockSetNxKeepTtlWithEx).not.toHaveBeenCalled();
      });

      it('busts the version once per window, however many of its files fail', async () => {
        setupFileFound();

        await applyScanOutcome({ fileId: 1, failed: true });
        await applyScanOutcome({ fileId: 2, modelVersionId: 100, failed: true });

        expect(mockBustOrchestratorModelCache).toHaveBeenCalledTimes(1);
        expect(mockBustOrchestratorModelCache).toHaveBeenCalledWith(100);
        expect(mockDbWrite.modelFile.update).toHaveBeenCalledTimes(2);
      });

      it("busts each failing file's own scanned AIR, even when its version was just busted", async () => {
        setupFileFound();
        await applyScanOutcome({ fileId: 1, failed: true });
        setupFileFound({ ...baseFile, id: 2 });
        await applyScanOutcome({ fileId: 2, failed: true });

        expect(mockBustOrchestratorScannedFileCache.mock.calls).toEqual([
          [
            {
              fileId: 1,
              modelVersionId: 100,
              modelId: 200,
              modelType: 'Checkpoint',
              baseModel: 'SDXL 1.0',
            },
          ],
          [expect.objectContaining({ fileId: 2, modelVersionId: 100 })],
        ]);
      });

      it("busts a file's scanned AIR once per window", async () => {
        setupFileFound();

        await applyScanOutcome({ fileId: 1, failed: true });
        await applyScanOutcome({ fileId: 1, failed: true });

        expect(mockBustOrchestratorScannedFileCache).toHaveBeenCalledTimes(1);
      });

      it('busts each failing version', async () => {
        setupFileFound();

        await applyScanOutcome({ fileId: 1, modelVersionId: 100, failed: true });
        await applyScanOutcome({ fileId: 3, modelVersionId: 101, failed: true });

        expect(mockBustOrchestratorModelCache.mock.calls).toEqual([[100], [101]]);
      });

      it('keeps the retry bump when the bust throws', async () => {
        setupFileFound();
        mockBustOrchestratorModelCache.mockRejectedValueOnce(new Error('orchestrator down'));

        await expect(applyScanOutcome({ fileId: 1, failed: true })).resolves.toBeUndefined();

        expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
          where: { id: 1 },
          data: { scanRequestedAt: expect.any(Date) },
        });
      });
    });

    it('advances scannedAt only when a scan actually ran (virusScan present)', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.scannedAt).toBeInstanceOf(Date);
      expect(updateCall.data.virusScanResult).toBe(ScanResultCode.Success);
      expect(updateCall.data.virusScanMessage).toBeNull();
    });

    it('does not advance scannedAt when the virus verdict comes back Pending', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        virusScan: { result: ScanResultCode.Pending, message: null },
      });

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.virusScanResult).toBe(ScanResultCode.Pending);
      expect(updateCall.data.scannedAt).toBeUndefined();
    });

    it.each([
      [ScanResultCode.Pending, false],
      [ScanResultCode.Success, true],
    ])(
      'with no virus result and a pickle result, a file whose virus verdict is %s is marked scanned: %s',
      async (virusScanResult, stamped) => {
        setupFileFound({ ...baseFile, virusScanResult } as typeof baseFile);

        await applyScanOutcome({
          fileId: 1,
          pickleScan: { result: ScanResultCode.Success, message: null },
        });

        const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
        expect(updateCall.data.pickleScanResult).toBe(ScanResultCode.Success);
        expect(updateCall.data.scannedAt instanceof Date).toBe(stamped);
      }
    );

    it('fills the tensor summary of a file pricing reads once its scan has run', async () => {
      // Purged bytes, so the fill stores its marker without reading from storage.
      setupFileFound({
        ...baseFile,
        name: 'a.safetensors',
        metadata: { format: 'SafeTensor' },
        dataPurged: true,
        replacedAt: null,
      } as typeof baseFile);
      const scannedAt = new Date();
      mockDbWrite.modelFile.update.mockResolvedValue({
        scannedAt,
        pickleScanResult: ScanResultCode.Success,
        virusScanResult: ScanResultCode.Success,
      });
      mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 1 });

      await applyScanOutcome({
        fileId: 1,
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      await vi.waitFor(() =>
        expect(mockDbWrite.modelFile.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ id: 1, scannedAt }),
            data: { tensorSummary: { error: 'file no longer stored', version: 1 } },
          })
        )
      );
    });

    it('reads no tensor summary for a file whose scan found danger', async () => {
      setupFileFound({
        ...baseFile,
        name: 'a.safetensors',
        metadata: { format: 'SafeTensor' },
        dataPurged: true,
        replacedAt: null,
      } as typeof baseFile);
      mockDbWrite.modelFile.update.mockResolvedValue({
        scannedAt: new Date(),
        pickleScanResult: ScanResultCode.Success,
        virusScanResult: ScanResultCode.Danger,
      });
      mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 1 });

      await applyScanOutcome({
        fileId: 1,
        virusScan: { result: ScanResultCode.Danger, message: 'found' },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      const summaryWrites = mockDbWrite.modelFile.updateMany.mock.calls.filter(
        ([args]) => args?.data && 'tensorSummary' in args.data
      );
      expect(summaryWrites).toEqual([]);
    });

    it('does NOT advance scannedAt for hash-only or metadata-only updates', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        hashes: { [ModelHashType.SHA256]: 'abc' },
        headerData: { foo: 'bar' },
      });

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.scannedAt).toBeUndefined();
      expect(updateCall.data.headerData).toEqual({ foo: 'bar' });
    });

    it('invalidates the orchestrator cache entry when a scan ran', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockBustOrchestratorModelCache).toHaveBeenCalledWith(100);
      expect(mockResourceDataBust).toHaveBeenCalledWith([100]);
    });

    it('does NOT invalidate for a file that cannot move coverage', async () => {
      setupFileFound({ ...baseFile, type: 'Training Data' });

      await applyScanOutcome({
        fileId: 1,
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockBustOrchestratorModelCache).not.toHaveBeenCalled();
      expect(mockResourceDataBust).not.toHaveBeenCalled();
    });

    it('invalidates for a pickle-only scan too', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        pickleScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockBustOrchestratorModelCache).toHaveBeenCalledWith(100);
    });

    it('does not fail the outcome on a failed invalidation, after the index update', async () => {
      setupFileFound();
      mockBustOrchestratorModelCache.mockRejectedValueOnce(new Error('db timeout'));

      await expect(
        applyScanOutcome({
          fileId: 1,
          virusScan: { result: ScanResultCode.Success, message: null },
        })
      ).resolves.toBeUndefined();

      expect(mockModelsSearchIndexQueueUpdate).toHaveBeenCalled();
      expect(mockModelsSearchIndexQueueUpdate.mock.invocationCallOrder[0]).toBeLessThan(
        mockBustOrchestratorModelCache.mock.invocationCallOrder[0]
      );
    });

    describe('a failed scan result', () => {
      const versionMeta = { notes: 'kept' };
      function setupScanWrite(
        written: { pickleScanResult: ScanResultCode; virusScanResult?: ScanResultCode },
        { status = 'Published', liveSiblings = 1 } = {}
      ) {
        setupFileFound();
        mockDbWrite.modelFile.update.mockResolvedValue({
          virusScanResult: ScanResultCode.Success,
          ...written,
        });
        mockDbWrite.modelVersion.findUnique.mockResolvedValue({
          status,
          meta: versionMeta,
          modelId: 200,
        });
        mockDbWrite.modelVersion.count.mockResolvedValue(liveSiblings);
      }
      const danger = { pickleScanResult: ScanResultCode.Danger };
      const pickle = (result: ScanResultCode) => ({ result, message: null });

      it('unpublishes a published version that has other live versions', async () => {
        setupScanWrite(danger);

        await applyScanOutcome({ fileId: 1, pickleScan: pickle(ScanResultCode.Danger) });

        expect(mockUnpublishModelVersionById).toHaveBeenCalledWith({
          id: 100,
          reason: 'failed-scan',
          meta: versionMeta,
          user: { id: -1, isModerator: true },
        });
        expect(mockUnpublishModelById).not.toHaveBeenCalled();
      });

      it.each(['Published', 'Scheduled'])(
        'unpublishes the model when a %s version is its last live one',
        async (status) => {
          setupScanWrite(danger, { status, liveSiblings: 0 });

          await applyScanOutcome({ fileId: 1, pickleScan: pickle(ScanResultCode.Danger) });

          expect(mockUnpublishModelById).toHaveBeenCalledWith({
            id: 200,
            reason: 'failed-scan',
            userId: -1,
            isModerator: true,
          });
          expect(mockUnpublishModelVersionById).not.toHaveBeenCalled();
        }
      );

      it('acts on the stored result: a clean virus rescan of a pickle-Danger file still unpublishes', async () => {
        setupScanWrite(danger, { liveSiblings: 0 });

        await applyScanOutcome({
          fileId: 1,
          virusScan: { result: ScanResultCode.Success, message: null },
        });

        expect(mockUnpublishModelById).toHaveBeenCalledTimes(1);
      });

      it('leaves a published version alone when the scan is clean or only errored', async () => {
        for (const result of [ScanResultCode.Success, ScanResultCode.Error]) {
          setupScanWrite({ pickleScanResult: result }, { liveSiblings: 0 });

          await applyScanOutcome({ fileId: 1, pickleScan: pickle(result) });
        }

        expect(mockUnpublishModelById).not.toHaveBeenCalled();
        expect(mockUnpublishModelVersionById).not.toHaveBeenCalled();
      });

      it('busts coverage when a clean rescan recovers a failed file of a type that is never loaded', async () => {
        setupScanWrite({ pickleScanResult: ScanResultCode.Success }, { status: 'Draft' });
        mockDbWrite.modelFile.findUnique.mockResolvedValue({
          ...baseFile,
          type: 'Config',
          pickleScanResult: ScanResultCode.Danger,
          virusScanResult: ScanResultCode.Success,
        });
        mockDbWrite.modelFile.findMany.mockResolvedValue([{ id: 1 }]);

        await applyScanOutcome({ fileId: 1, pickleScan: pickle(ScanResultCode.Success) });

        expect(mockResourceDataBust).toHaveBeenCalledWith([100]);
        expect(mockBustOrchestratorScannedFileCache).toHaveBeenCalledTimes(1);
      });

      it('logs a failed unpublish instead of failing the webhook, and still busts coverage', async () => {
        setupScanWrite(danger, { liveSiblings: 0 });
        mockUnpublishModelById.mockRejectedValueOnce(new Error('db timeout'));

        await expect(
          applyScanOutcome({ fileId: 1, pickleScan: pickle(ScanResultCode.Danger) })
        ).resolves.toBeUndefined();

        expect(mockLogToAxiom).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'error', message: expect.stringContaining('unpublish') }),
          'webhooks'
        );
        expect(mockResourceDataBust).toHaveBeenCalledWith([100]);
      });

      it('busts every file-pinned AIR of the version for an errored weight file', async () => {
        setupScanWrite({ pickleScanResult: ScanResultCode.Error }, { status: 'Draft' });
        mockDbWrite.modelFile.findUnique.mockResolvedValue({ ...baseFile, type: 'Model' });
        mockDbWrite.modelFile.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);

        await applyScanOutcome({ fileId: 1, pickleScan: pickle(ScanResultCode.Error) });

        expect(
          mockBustOrchestratorScannedFileCache.mock.calls.map(([f]) => f.fileId).sort()
        ).toEqual([1, 2]);
      });

      it('leaves coverage alone for an errored file of a type that is never loaded', async () => {
        setupScanWrite({ pickleScanResult: ScanResultCode.Error }, { status: 'Draft' });
        mockDbWrite.modelFile.findUnique.mockResolvedValue({ ...baseFile, type: 'Config' });

        await applyScanOutcome({ fileId: 1, pickleScan: pickle(ScanResultCode.Error) });

        expect(mockResourceDataBust).not.toHaveBeenCalled();
        expect(mockBustOrchestratorScannedFileCache).not.toHaveBeenCalled();
      });

      it('busts coverage, file-pinned AIRs included, for a failed file of a type that is never loaded', async () => {
        setupScanWrite(danger, { status: 'Draft' });
        mockDbWrite.modelFile.findUnique.mockResolvedValue({
          ...baseFile,
          type: 'Training Data',
        });
        mockDbWrite.modelFile.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);

        await applyScanOutcome({ fileId: 1, pickleScan: pickle(ScanResultCode.Danger) });

        expect(mockResourceDataBust).toHaveBeenCalledWith([100]);
        expect(mockBustOrchestratorModelCache).toHaveBeenCalledWith(100);
        // Version busts do not reach the file-pinned AIRs, of this file or its siblings.
        expect(
          mockBustOrchestratorScannedFileCache.mock.calls.map(([f]) => f.fileId).sort()
        ).toEqual([1, 2]);
        // A draft has nothing public to take down.
        expect(mockUnpublishModelVersionById).not.toHaveBeenCalled();
        expect(mockUnpublishModelById).not.toHaveBeenCalled();
      });
    });

    it('does NOT invalidate the orchestrator for a hash-only rescan', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        hashes: { [ModelHashType.SHA256]: 'abc' },
      });

      expect(mockBustOrchestratorModelCache).not.toHaveBeenCalled();
      expect(mockResourceDataBust).not.toHaveBeenCalled();
    });

    it('writes pickleScan result and message when present', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        pickleScan: { result: ScanResultCode.Danger, message: 'bad imports' },
      });

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.pickleScanResult).toBe(ScanResultCode.Danger);
      expect(updateCall.data.pickleScanMessage).toBe('bad imports');
      expect(updateCall.data.scannedAt).toBeInstanceOf(Date);
    });

    it('persists rawScanResult when supplied', async () => {
      setupFileFound();
      const envelope = { source: 'orchestrator', workflowId: 'wf-1' };

      await applyScanOutcome({ fileId: 1, rawScanResult: envelope });

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.rawScanResult).toEqual(envelope);
    });

    it('upserts hashes via deleteMany + createMany inside a transaction', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        hashes: {
          [ModelHashType.SHA256]: SHA256_FIXTURE,
          [ModelHashType.AutoV2]: 'auto-1',
        },
      });

      expect(mockDbWrite.$transaction).toHaveBeenCalledTimes(1);
      expect(mockDbWrite.modelFileHash.deleteMany).toHaveBeenCalledWith({
        where: { fileId: 1 },
      });
      expectHashRows([
        `1:${ModelHashType.SHA256}=${SHA256_FIXTURE}`,
        `1:${ModelHashType.SHA256_12}=${SHA256_FIXTURE.slice(0, 12)}`,
        `1:${ModelHashType.AutoV2}=auto-1`,
      ]);
    });

    it('skips the hash transaction when all hash values are empty/falsy', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        hashes: { [ModelHashType.SHA256]: '' as unknown as string },
      });

      expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
      expect(mockDbWrite.modelFileHash.createMany).not.toHaveBeenCalled();
    });

    it('fires hash-fix notification when AutoV2 changes from a previous value', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue(baseFile);
      mockDbWrite.modelFile.update.mockResolvedValue({});
      mockDbWrite.$transaction.mockResolvedValue([]);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([
        { type: ModelHashType.AutoV2, hash: 'old-auto-v2' },
      ]);
      mockDbWrite.modelVersion.findUnique.mockResolvedValue({
        id: 100,
        name: 'v1',
        model: { id: 200, name: 'My Model', userId: 42 },
      });

      await applyScanOutcome({
        fileId: 1,
        hashes: { [ModelHashType.AutoV2]: 'new-auto-v2' },
      });

      expect(mockCreateNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'model-hash-fix',
          userId: 42,
          key: 'model-hash-fix:200:1',
          details: expect.objectContaining({
            modelId: 200,
            versionId: 100,
            modelName: 'My Model',
            versionName: 'v1',
          }),
        })
      );
    });

    it('does NOT fire hash-fix notification when there is no pre-existing AutoV2', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue(baseFile);
      mockDbWrite.modelFile.update.mockResolvedValue({});
      mockDbWrite.$transaction.mockResolvedValue([]);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);

      await applyScanOutcome({
        fileId: 1,
        hashes: { [ModelHashType.AutoV2]: 'new-auto-v2' },
      });

      expect(mockCreateNotification).not.toHaveBeenCalled();
    });

    it('does NOT fire hash-fix notification when AutoV2 is unchanged', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue(baseFile);
      mockDbWrite.modelFile.update.mockResolvedValue({});
      mockDbWrite.$transaction.mockResolvedValue([]);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([
        { type: ModelHashType.AutoV2, hash: 'same-auto-v2' },
      ]);

      await applyScanOutcome({
        fileId: 1,
        hashes: { [ModelHashType.AutoV2]: 'same-auto-v2' },
      });

      expect(mockCreateNotification).not.toHaveBeenCalled();
    });

    it('queues a search index update and refreshes the model cache when modelId is known', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockDeleteFilesForModelVersionCache).toHaveBeenCalledWith(100);
      expect(mockModelsSearchIndexQueueUpdate).toHaveBeenCalledWith([
        { id: 200, action: expect.any(String) },
      ]);
      expect(mockDataForModelsCacheRefresh).toHaveBeenCalledWith(200);
    });

    it('skips search index + cache refresh when the modelVersion has no modelId', async () => {
      setupFileFound({ id: 1, modelVersionId: 100, modelVersion: null } as any);

      await applyScanOutcome({
        fileId: 1,
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockDeleteFilesForModelVersionCache).toHaveBeenCalledWith(100);
      expect(mockModelsSearchIndexQueueUpdate).not.toHaveBeenCalled();
      expect(mockDataForModelsCacheRefresh).not.toHaveBeenCalled();
    });

    it('prefers outcome.modelVersionId over the file lookup for cache invalidation', async () => {
      setupFileFound();

      await applyScanOutcome({
        fileId: 1,
        modelVersionId: 555,
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockDeleteFilesForModelVersionCache).toHaveBeenCalledWith(555);
    });
  });

  // ==========================================================================
  // processModelFileScanResult — orchestrator adapter normalization
  // ==========================================================================
  describe('processModelFileScanResult', () => {
    function makeReq(body: unknown) {
      return { body } as unknown as Parameters<typeof processModelFileScanResult>[0];
    }

    beforeEach(() => {
      // Default: file exists so applyScanOutcome can complete without warnings
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 1,
        modelVersionId: 100,
        modelVersion: { modelId: 200 },
      });
      mockDbWrite.modelFile.update.mockResolvedValue({});
      mockDbWrite.$transaction.mockResolvedValue([]);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);
      // Default: dedupe key acquired (first delivery for this workflow).
      mockSetNxKeepTtlWithEx.mockResolvedValue(true);
    });

    it('suppresses duplicate callbacks for the same workflowId without side-effects', async () => {
      // Second delivery: dedupe lock already held by first delivery.
      mockSetNxKeepTtlWithEx.mockResolvedValueOnce(false);

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-dup', type: 'workflow', status: 'succeeded' })
      );

      expect(mockSetNxKeepTtlWithEx).toHaveBeenCalledWith(
        'webhooks:model-file-scan:processed:wf-dup',
        '1',
        expect.any(Number)
      );
      // No orchestrator round-trip, no DB writes, no cache busts on duplicate.
      expect(mockGetWorkflow).not.toHaveBeenCalled();
      expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
      expect(mockDeleteFilesForModelVersionCache).not.toHaveBeenCalled();
    });

    it('acquires the dedupe lock on first delivery and proceeds to process the workflow', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1, modelVersionId: 100 },
          steps: [],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-first', type: 'workflow', status: 'succeeded' })
      );

      expect(mockSetNxKeepTtlWithEx).toHaveBeenCalledWith(
        'webhooks:model-file-scan:processed:wf-first',
        '1',
        expect.any(Number)
      );
      expect(mockGetWorkflow).toHaveBeenCalledTimes(1);
      expect(redisMock.sysRedis.del).not.toHaveBeenCalled();
    });

    // A key held through a failed attempt turns the orchestrator's redelivery into a "duplicate",
    // and the file stays Pending forever. The key store here is stateful so the second delivery
    // sees exactly what the first one left behind.
    it('lets the redelivery through when the first attempt throws', async () => {
      const held = new Set<string>();
      mockSetNxKeepTtlWithEx.mockImplementation(async (key: string) => {
        if (held.has(key)) return false;
        held.add(key);
        return true;
      });
      redisMock.sysRedis.del.mockImplementationOnce(async (key: string) => {
        held.delete(key);
        return 1;
      });
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1, modelVersionId: 100 },
          steps: [{ $type: 'modelClamScan', output: { exitCode: 0, output: '' } }],
        },
      });
      mockDbWrite.modelFile.update.mockRejectedValueOnce(new Error('transient write failure'));

      const req = makeReq({ workflowId: 'wf-retry', type: 'workflow', status: 'succeeded' });
      await expect(processModelFileScanResult(req)).rejects.toThrow('transient write failure');
      await processModelFileScanResult(req);

      expect(mockDbWrite.modelFile.update).toHaveBeenCalledTimes(2);
      expect(mockDbWrite.modelFile.update.mock.calls[1][0].data.virusScanResult).toBe(
        ScanResultCode.Success
      );
      // Released once, by the failure; the success keeps its key so later duplicates stay suppressed.
      expect(redisMock.sysRedis.del).toHaveBeenCalledTimes(1);
      expect(held.has('webhooks:model-file-scan:processed:wf-retry')).toBe(true);
    });

    it('lets the redelivery through when the failed-workflow write throws', async () => {
      const held = new Set<string>();
      mockSetNxKeepTtlWithEx.mockImplementation(async (key: string) => {
        if (held.has(key)) return false;
        held.add(key);
        return true;
      });
      redisMock.sysRedis.del.mockImplementationOnce(async (key: string) => {
        held.delete(key);
        return 1;
      });
      mockGetWorkflow.mockResolvedValue({ data: { metadata: { fileId: 1 }, steps: [] } });
      mockDbWrite.modelFile.update.mockRejectedValueOnce(new Error('transient write failure'));

      const req = makeReq({ workflowId: 'wf-failed-retry', type: 'workflow', status: 'failed' });
      await expect(processModelFileScanResult(req)).rejects.toThrow('transient write failure');
      await processModelFileScanResult(req);

      expect(mockDbWrite.modelFile.update).toHaveBeenCalledTimes(2);
      expect(mockDbWrite.modelFile.update.mock.calls[1][0].data).toEqual({
        scanRequestedAt: expect.any(Date),
      });
    });

    it('keeps the original error when releasing the dedupe key also fails', async () => {
      redisMock.sysRedis.del.mockRejectedValueOnce(new Error('redis down'));
      mockGetWorkflow.mockResolvedValue({ data: null });

      await expect(
        processModelFileScanResult(
          makeReq({ workflowId: 'wf-both', type: 'workflow', status: 'succeeded' })
        )
      ).rejects.toThrow('could not find workflow: wf-both');
      expect(redisMock.sysRedis.del).toHaveBeenCalledWith(
        'webhooks:model-file-scan:processed:wf-both'
      );
    });

    // Postgres rejects U+0000 in text and jsonb (22P05). Trainers do write it into safetensors
    // metadata; before the strip, one such header failed the update and lost the scan.
    it('strips NUL characters from everything it writes', async () => {
      const NUL = String.fromCharCode(0);
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            { $type: 'modelClamScan', output: { exitCode: 1, output: `bad${NUL}file` } },
            {
              $type: 'modelPickleScan',
              output: { exitCode: 1, dangerousImports: [`os${NUL}.system`], globalImports: [] },
            },
            {
              $type: 'modelParseMetadata',
              output: { metadata: JSON.stringify({ [`key${NUL}`]: `a${NUL}b`, list: [NUL] }) },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-nul', type: 'workflow', status: 'succeeded' })
      );

      const { data } = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(data.headerData).toEqual({ key: 'ab', list: [''] });
      expect(data.virusScanMessage).toBe('badfile');
      expect(data.pickleScanMessage).toContain('os.system');
      const nulPaths: string[] = [];
      const walk = (v: unknown, path: string) => {
        if (typeof v === 'string' && v.includes(NUL)) nulPaths.push(path);
        else if (v && typeof v === 'object')
          for (const [k, child] of Object.entries(v)) {
            if (k.includes(NUL)) nulPaths.push(`${path}.<key>`);
            walk(child, `${path}.${k}`);
          }
      };
      walk(data, 'data');
      expect(nulPaths).toEqual([]);
    });

    // SSHS_12 is derived from the header, and the hash rows are written after the file is marked
    // scanned — a NUL reaching them leaves a scanned file with no hashes at all.
    it('derives SSHS_12 from the stripped header', async () => {
      const NUL = String.fromCharCode(0);
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            { $type: 'modelHash', output: { sha256: SHA256_FIXTURE } },
            {
              $type: 'modelParseMetadata',
              output: { metadata: JSON.stringify({ sshs_model_hash: `${NUL}abcdef123456` }) },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-sshs-nul', type: 'workflow', status: 'succeeded' })
      );

      expect(hashRowsWritten()).toContain(`1:${ModelHashType.SSHS_12}=abcdef123456`);
    });

    it('throws when the orchestrator returns no workflow data', async () => {
      mockGetWorkflow.mockResolvedValue({ data: null });

      await expect(
        processModelFileScanResult(
          makeReq({ workflowId: 'wf-missing', type: 'workflow', status: 'succeeded' })
        )
      ).rejects.toThrow('could not find workflow: wf-missing');
    });

    it('throws when workflow metadata.fileId is missing', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: { metadata: {}, steps: [] },
      });

      await expect(
        processModelFileScanResult(
          makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
        )
      ).rejects.toThrow('missing workflow metadata.fileId - wf-1');
    });

    it('on non-succeeded status, calls applyScanOutcome with failed=true', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1, modelVersionId: 100 },
          steps: [],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'failed' })
      );

      // failed=true path: only the scanRequestedAt bump
      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { scanRequestedAt: expect.any(Date) },
      });
    });

    it('maps clamScan exitCode 0 to virusScan.Success with null message', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [{ $type: 'modelClamScan', output: { exitCode: 0, output: 'irrelevant' } }],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.virusScanResult).toBe(ScanResultCode.Success);
      expect(updateCall.data.virusScanMessage).toBeNull();
    });

    it('maps clamScan exitCode 1 to virusScan.Danger and preserves output message', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [{ $type: 'modelClamScan', output: { exitCode: 1, output: 'EICAR detected' } }],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.virusScanResult).toBe(ScanResultCode.Danger);
      expect(updateCall.data.virusScanMessage).toBe('EICAR detected');
    });

    it('maps unknown clamScan exitCode to virusScan.Pending', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [{ $type: 'modelClamScan', output: { exitCode: null, output: null } }],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.virusScanResult).toBe(ScanResultCode.Pending);
    });

    it('forces pickleScan to Danger when dangerous imports are present, regardless of exitCode', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelPickleScan',
              output: {
                exitCode: 0,
                dangerousImports: ['os,system'],
                globalImports: [],
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.pickleScanResult).toBe(ScanResultCode.Danger);
      expect(updateCall.data.pickleScanMessage).toContain('Dangerous import detected');
    });

    it('maps a legacy exit 0 to Success on a file no loader opens', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelPickleScan',
              output: { exitCode: 0, dangerousImports: [], globalImports: [] },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.pickleScanResult).toBe(ScanResultCode.Success);
    });

    it('translates orchestrator hash field names to ModelHashType keys', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelHash',
              output: {
                sha256: SHA256_FIXTURE,
                autoV1: 'av1',
                autoV2: 'av2',
                autoV3: AUTOV3_FIXTURE,
                blake3: 'b3',
                crc32: 'crc',
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      expectHashRows([
        `1:${ModelHashType.SHA256}=${SHA256_FIXTURE}`,
        `1:${ModelHashType.SHA256_12}=${SHA256_FIXTURE.slice(0, 12)}`,
        `1:${ModelHashType.AutoV1}=av1`,
        `1:${ModelHashType.AutoV2}=av2`,
        `1:${ModelHashType.AutoV3}=${AUTOV3_FIXTURE.slice(0, 12)}`,
        `1:${ModelHashType.BLAKE3}=b3`,
        `1:${ModelHashType.CRC32}=crc`,
      ]);
    });

    it('skips hash entries with null/empty values', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelHash',
              output: { sha256: SHA256_FIXTURE, autoV1: null, autoV2: '', autoV3: undefined },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      expectHashRows([
        `1:${ModelHashType.SHA256}=${SHA256_FIXTURE}`,
        `1:${ModelHashType.SHA256_12}=${SHA256_FIXTURE.slice(0, 12)}`,
      ]);
    });

    // The scan-request path writes an all-zero SHA256 as a "file unreachable" sentinel; deriving
    // from it would give every unreachable file the same 12-char hash, matching them to each other.
    it('does not derive SHA256_12 from the all-zero sha256 sentinel', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [{ $type: 'modelHash', output: { sha256: '0'.repeat(64) } }],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      expectHashRows([`1:${ModelHashType.SHA256}=${'0'.repeat(64)}`]);
    });

    it('maps clamScan status "clean" to virusScan.Success even when exitCode is null', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelClamScan',
              output: {
                exitCode: null,
                output: 'scan summary text',
                status: 'clean',
                infected: false,
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.virusScanResult).toBe(ScanResultCode.Success);
      expect(updateCall.data.virusScanMessage).toBeNull();
    });

    describe('a virus scan that could not read the whole file', () => {
      const virusVerdict = async (output: Record<string, unknown>) => {
        mockGetWorkflow.mockResolvedValue({
          data: { metadata: { fileId: 1 }, steps: [{ $type: 'modelClamScan', output }] },
        });
        await processModelFileScanResult(
          makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
        );
        return mockDbWrite.modelFile.update.mock.calls[0][0].data.virusScanResult;
      };

      it.each([
        // undefined: nothing written, the stored verdict stands.
        ['encrypted', { status: 'encrypted', exitCode: 1 }, undefined],
        ['limitsExceeded', { status: 'limitsExceeded', exitCode: 2 }, undefined],
        ['clean', { status: 'clean', exitCode: 0 }, ScanResultCode.Success],
        [
          'clean with a signature found',
          { status: 'clean', exitCode: 0, output: '/m/a.zip: Win.Test.EICAR_HDB-1 FOUND\n' },
          ScanResultCode.Danger,
        ],
        [
          'clean with only a limit alert',
          {
            status: 'clean',
            exitCode: 0,
            output: '/m/a.zip: Heuristics.Limits.Exceeded.MaxFiles FOUND\n',
          },
          ScanResultCode.Error,
        ],
        [
          'clean with no FOUND line',
          { status: 'clean', exitCode: 0, output: '/m/a.zip: OK\n' },
          ScanResultCode.Success,
        ],
        ['infected', { status: 'infected', infected: true, exitCode: 1 }, ScanResultCode.Danger],
      ])('status %s is stored as %s', async (_, output, expected) => {
        expect(await virusVerdict(output)).toBe(expected);
      });

      it.each([
        [
          'an encrypted alert',
          0,
          '/m/a.zip: OK\nzip-precheck: Heuristics.Encrypted.ZipPreCheck FOUND\n',
          undefined,
        ],
        [
          'an encrypted alert with exit 1',
          1,
          '/m/a.zip: Heuristics.Encrypted.Zip FOUND\n',
          ScanResultCode.Danger,
        ],
        [
          'a file-count limit with exit 1',
          1,
          '/m/a.zip: Heuristics.Limits.Exceeded.MaxFiles FOUND\n',
          ScanResultCode.Danger,
        ],
        [
          'a size limit',
          2,
          '/m/a.zip: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n/m/a.zip: Virus(es) detected ERROR\n',
          undefined,
        ],
        [
          'a pre-check limit after an OK',
          0,
          '/m/a.zip: OK\nzip-precheck: Heuristics.Limits.Exceeded.ZipPreCheck.PrependedData FOUND\n',
          undefined,
        ],
        [
          'an encrypted alert in CRLF output',
          0,
          '/m/a.zip: OK\r\nzip-precheck: Heuristics.Encrypted.ZipPreCheck FOUND\r\n',
          undefined,
        ],
        [
          'a real signature beside an encrypted alert',
          1,
          '/m/a.zip: Heuristics.Encrypted.Zip FOUND\n/m/a.zip: Win.Test.EICAR_HDB-1 FOUND\n',
          ScanResultCode.Danger,
        ],
        [
          'a real signature alone',
          1,
          '/m/a.zip: Win.Test.EICAR_HDB-1 FOUND\n',
          ScanResultCode.Danger,
        ],
        ['no alert', 0, '/m/a.zip: OK\n', ScanResultCode.Success],
      ])(
        'with no status, %s (exit %i) gets the verdict in its row',
        async (_, exitCode, output, expected) => {
          expect(await virusVerdict({ status: null, exitCode, output })).toBe(expected);
        }
      );
    });

    describe('an unverified virus scan of a model file', () => {
      const scanned = (
        clam: Record<string, unknown>,
        pickle: boolean | Record<string, unknown> = true,
        stored: ScanResultCode = ScanResultCode.Success,
        { hash, name = 'a.safetensors' }: { hash?: Record<string, unknown>; name?: string } = {}
      ) => {
        mockDbWrite.modelFile.findUnique.mockResolvedValue({
          id: 1,
          name,
          type: 'Model',
          pickleScanResult: ScanResultCode.Success,
          virusScanResult: stored,
          modelVersionId: 100,
          modelVersion: { modelId: 200, baseModel: 'SDXL 1.0', model: { type: 'LORA' } },
        });
        type Written = { pickleScanResult?: ScanResultCode; virusScanResult?: ScanResultCode };
        mockDbWrite.modelFile.update.mockImplementation((async ({ data }: { data: Written }) => ({
          pickleScanResult: data.pickleScanResult ?? ScanResultCode.Success,
          virusScanResult: data.virusScanResult ?? stored,
        })) as never);
        mockDbWrite.modelVersion.findUnique.mockResolvedValue({
          status: 'Published',
          meta: {},
          modelId: 200,
        });
        mockDbWrite.modelVersion.count.mockResolvedValue(1);
        mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 1 });
        mockGetWorkflow.mockResolvedValue({
          data: {
            metadata: { fileId: 1 },
            steps: [
              { $type: 'modelClamScan', output: clam },
              ...(pickle
                ? [
                    {
                      $type: 'modelPickleScan',
                      output: pickle === true ? { status: 'skippedSafetensors' } : pickle,
                    },
                  ]
                : []),
              ...(hash ? [{ $type: 'modelHash', output: hash }] : []),
            ],
          },
        });
        return processModelFileScanResult(
          makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
        );
      };
      const written = () => mockDbWrite.modelFile.update.mock.calls[0][0].data;
      const settled = () => mockDbWrite.modelFile.updateMany.mock.calls;

      it.each([
        ['status limitsExceeded', { status: 'limitsExceeded', exitCode: 0 }],
        ['status limitsExceeded, exit 2', { status: 'limitsExceeded', exitCode: 2 }],
        ['status encrypted', { status: 'encrypted', exitCode: 1 }],
        [
          'a legacy limit alert',
          {
            status: null,
            exitCode: 0,
            output: '/m/a.zip: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n',
          },
        ],
        [
          'a legacy encrypted alert',
          { status: null, exitCode: 2, output: '/m/a.zip: Heuristics.Encrypted.Zip FOUND\n' },
        ],
      ])('keeps the stored verdict and coverage for %s', async (_, clam) => {
        await scanned(clam);

        expect(written()).not.toHaveProperty('virusScanResult');
        expect(written()).not.toHaveProperty('virusScanMessage');
        expect(written().pickleScanResult).toBe(ScanResultCode.Success);
        expect(mockBustOrchestratorScannedFileCache).not.toHaveBeenCalled();
        expect(mockUnpublishModelById).not.toHaveBeenCalled();
        expect(mockUnpublishModelVersionById).not.toHaveBeenCalled();
      });

      it('does not mark the file scanned on the virus result alone', async () => {
        await scanned({ status: 'limitsExceeded', exitCode: 0 }, false);

        expect(written()).not.toHaveProperty('virusScanResult');
        expect(written()).not.toHaveProperty('scannedAt');
      });

      it('leaves a file with no verdict yet unscanned, so it stays out of coverage', async () => {
        await scanned({ status: 'limitsExceeded', exitCode: 0 }, true, ScanResultCode.Pending);

        expect(written()).not.toHaveProperty('virusScanResult');
        expect(written()).not.toHaveProperty('scannedAt');
        expect(written().pickleScanResult).toBe(ScanResultCode.Success);
      });

      it('marks a file with a verdict scanned by its pickle result', async () => {
        await scanned({ status: 'limitsExceeded', exitCode: 0 });

        expect(written().scannedAt).toBeInstanceOf(Date);
      });

      it('stores an Error that still downloads, and unpublishes nothing, for a Clean status with only a limit alert', async () => {
        await scanned({
          status: 'clean',
          exitCode: 0,
          output: '/m/a.zip: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n',
        });

        expect(written().virusScanResult).toBe(ScanResultCode.Error);
        expect(hasFailedScan(written())).toBe(false);
        expect(mockUnpublishModelById).not.toHaveBeenCalled();
        expect(mockUnpublishModelVersionById).not.toHaveBeenCalled();
      });

      it.each([
        ['infected', { status: 'limitsExceeded', infected: true, exitCode: 1 }],
        [
          'a status limitsExceeded names a real signature',
          {
            status: 'limitsExceeded',
            infected: false,
            exitCode: 0,
            output:
              '/m/a.zip: Heuristics.Limits.Exceeded.MaxFiles FOUND\n/m/a.zip: Win.Test.EICAR_HDB-1 FOUND\n',
          },
        ],
        [
          'a real signature beside a limit alert',
          {
            status: null,
            exitCode: 2,
            output:
              '/m/a.zip: Heuristics.Limits.Exceeded.MaxFiles FOUND\n/m/a.zip: Win.Test.EICAR_HDB-1 FOUND\n',
          },
        ],
      ])('is still Danger when %s', async (_, clam) => {
        await scanned(clam);

        expect(written().virusScanResult).toBe(ScanResultCode.Danger);
      });

      describe('too large for the virus scanner', () => {
        // The scanner's shape for a file over its size limit. Its summary counts the alert as an
        // infected file beside infected:false, so the summary is no infection signal.
        const OVER_SIZE = {
          status: 'limitsExceeded',
          infected: false,
          output:
            '/scratch/resources/urn:air:sdxl:checkpoint:civitai:100@200+300.safetensors: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n----------- SCAN SUMMARY -----------\nKnown viruses: 3628211\nEngine version: 1.4.6\nScanned directories: 0\nScanned files: 1\nInfected files: 1\nData scanned: 0.00 MB\nData read: 4096.00 MB (ratio 0.00:1)\nTime: 15.351 sec ...',
        };
        const SKIPPED_SAFETENSORS = {
          output: 'safetensors-magic',
          status: 'skippedSafetensors',
          skipped: true,
          skipReason: 'safetensors-magic',
          globalImports: [],
          dangerousImports: [],
          dangerousImportsFound: false,
        };
        const FILE = '/m/a.safetensors';
        const found = (...signatures: string[]) => ({
          status: 'limitsExceeded',
          infected: false,
          output: signatures.map((sig) => `${FILE}: ${sig} FOUND\n`).join(''),
        });

        it('clears a Pending safetensors file whose only alert is MaxFileSize', async () => {
          await scanned(OVER_SIZE, SKIPPED_SAFETENSORS, ScanResultCode.Pending);

          expect(written().pickleScanResult).toBe(ScanResultCode.Success);
          expect(written()).not.toHaveProperty('virusScanResult');
          // Only over the verdicts it was judged on: a reset or another verdict since stands.
          expect(settled()).toEqual([
            [
              {
                where: {
                  id: 1,
                  virusScanResult: ScanResultCode.Pending,
                  pickleScanResult: ScanResultCode.Success,
                },
                data: {
                  virusScanResult: ScanResultCode.Success,
                  virusScanMessage:
                    'Not virus-scanned: the file is too large for the virus scanner. Its pickle scan found no code.',
                  scannedAt: expect.any(Date),
                },
              },
            ],
          ]);
          // The stored result still says what the scanner said.
          const clamStep = written().rawScanResult.steps.find(
            (step: { $type: string }) => step.$type === 'modelClamScan'
          );
          expect(clamStep.output).toEqual(OVER_SIZE);
        });

        describe('a GGUF file', () => {
          const SKIPPED_GGUF = { status: 'skippedGguf', skipped: true, skipReason: 'gguf-magic' };
          const HASH = { sha256: SHA256_FIXTURE };
          const cleared = () => [
            [
              {
                where: {
                  id: 1,
                  virusScanResult: ScanResultCode.Pending,
                  pickleScanResult: ScanResultCode.Success,
                },
                data: {
                  virusScanResult: ScanResultCode.Success,
                  virusScanMessage:
                    'Not virus-scanned: the file is too large for the virus scanner. Its pickle scan found no code.',
                  scannedAt: expect.any(Date),
                },
              },
            ],
          ];

          it('clears a Pending file the pickle scan read as GGUF and whose only alert is MaxFileSize', async () => {
            await scanned(OVER_SIZE, SKIPPED_GGUF, ScanResultCode.Pending, { hash: HASH });

            expect(settled()).toEqual(cleared());
          });

          it.each([
            [
              'MaxFileSize beside another alert',
              found(
                'Heuristics.Limits.Exceeded.MaxFileSize',
                'Heuristics.Limits.Exceeded.MaxScanTime'
              ),
              SKIPPED_GGUF,
              HASH,
            ],
            [
              'an unknown pickle outcome',
              OVER_SIZE,
              { status: 'skippedUnknownFormat', skipped: true },
              HASH,
            ],
            [
              'a GGUF skip not proven from the file content',
              OVER_SIZE,
              { ...SKIPPED_GGUF, skipReason: 'gguf-extension' },
              HASH,
            ],
            ['no sha256', OVER_SIZE, SKIPPED_GGUF, { sha256: '' }],
            ['no hash step', OVER_SIZE, SKIPPED_GGUF, undefined],
          ])('leaves it Pending for %s', async (_, clam, pickle, hash) => {
            await scanned(clam, pickle, ScanResultCode.Pending, { hash });

            expect(written()).not.toHaveProperty('virusScanResult');
            expect(settled()).toEqual([]);
          });

          it('clears one under a .gguf name', async () => {
            await scanned(OVER_SIZE, SKIPPED_GGUF, ScanResultCode.Pending, {
              hash: HASH,
              name: 'a.gguf',
            });

            expect(settled()).toEqual(cleared());
          });

          it.each(['a.ckpt', 'a.pt', 'a.bin', 'a.zip'])(
            'leaves one Pending under the name %s',
            async (name) => {
              await scanned(OVER_SIZE, SKIPPED_GGUF, ScanResultCode.Pending, { hash: HASH, name });

              expect(settled()).toEqual([]);
            }
          );

          describe('a moderator report', () => {
            beforeEach(() => {
              mockDbWrite.$transaction.mockImplementation(((arg: unknown) =>
                typeof arg === 'function' ? arg(mockDbWrite) : []) as never);
            });
            const filed = () => mockDbWrite.report.create.mock.calls;

            it('is filed for a GGUF it clears under a .safetensors name', async () => {
              await scanned(OVER_SIZE, SKIPPED_GGUF, ScanResultCode.Pending, { hash: HASH });

              expect(settled()).toEqual(cleared());
              expect(filed()).toEqual([
                [
                  {
                    data: expect.objectContaining({
                      userId: -1,
                      reason: 'AdminAttention',
                      status: 'Pending',
                      details: expect.objectContaining({
                        comment:
                          'GGUF content under a .safetensors name, cleared by the >2 GB clam rule: file 1 ("a.safetensors"), version 100.',
                      }),
                      model: { create: { modelId: 200 } },
                    }),
                  },
                ],
              ]);
            });

            it('is not filed for a GGUF it clears under a .gguf name', async () => {
              await scanned(OVER_SIZE, SKIPPED_GGUF, ScanResultCode.Pending, {
                hash: HASH,
                name: 'a.gguf',
              });

              expect(settled()).toEqual(cleared());
              expect(filed()).toEqual([]);
            });

            it('leaves the verdict written when the report cannot be filed', async () => {
              mockDbWrite.report.create.mockRejectedValue(new Error('report down'));

              await expect(
                scanned(OVER_SIZE, SKIPPED_GGUF, ScanResultCode.Pending, { hash: HASH })
              ).resolves.not.toThrow();

              expect(filed()).toHaveLength(1);
              expect(settled()).toEqual(cleared());
            });

            it.each([
              ['a safetensors file', SKIPPED_SAFETENSORS, 'a.safetensors', ScanResultCode.Pending],
              ['a GGUF it does not clear', SKIPPED_GGUF, 'a.safetensors', ScanResultCode.Error],
            ])('is not filed for %s', async (_, pickle, name, stored) => {
              await scanned(OVER_SIZE, pickle, stored, { hash: HASH, name });

              expect(filed()).toEqual([]);
            });
          });
        });

        it.each([
          ['MaxScanTime only', found('Heuristics.Limits.Exceeded.MaxScanTime'), true],
          ['MaxScanSize only', found('Heuristics.Limits.Exceeded.MaxScanSize'), true],
          [
            'MaxFileSize beside MaxScanTime',
            found(
              'Heuristics.Limits.Exceeded.MaxFileSize',
              'Heuristics.Limits.Exceeded.MaxScanTime'
            ),
            true,
          ],
          [
            'MaxFileSize beside an encrypted alert',
            found('Heuristics.Limits.Exceeded.MaxFileSize', 'Heuristics.Encrypted.Zip'),
            true,
          ],
          ['a limitsExceeded status with no alert line', { status: 'limitsExceeded' }, true],
          [
            'a legacy alert with no status',
            { ...found('Heuristics.Limits.Exceeded.MaxFileSize'), status: null, exitCode: 0 },
            true,
          ],
          [
            'a legacy safetensors skip with no status',
            OVER_SIZE,
            { skipped: true, skipReason: 'safetensors-magic' },
          ],
          [
            'an encrypted status',
            { ...found('Heuristics.Limits.Exceeded.MaxFileSize'), status: 'encrypted' },
            true,
          ],
          ['a pickle scan that read the file', OVER_SIZE, { status: 'clean', scannedFileCount: 1 }],
          ['no pickle scan', OVER_SIZE, false],
          [
            'a pickle scan that skipped an unknown format',
            OVER_SIZE,
            { status: 'skippedUnknownFormat', skipped: true },
          ],
          ['a pickle scan that read nothing', OVER_SIZE, { status: 'clean', scannedFileCount: 0 }],
          ['a pickle scan that errored', OVER_SIZE, { status: 'error' }],
        ])('leaves a Pending file unverified for %s', async (_, clam, pickle) => {
          await scanned(clam, pickle, ScanResultCode.Pending);

          expect(written()).not.toHaveProperty('virusScanResult');
          expect(written()).not.toHaveProperty('scannedAt');
          expect(settled()).toEqual([]);
        });

        it('leaves the virus verdict unwritten and blocks on a dangerous pickle', async () => {
          await scanned(
            OVER_SIZE,
            {
              status: 'dangerous',
              dangerousImportsFound: true,
              dangerousImports: ['os.system'],
              globalImports: ['os.system'],
            },
            ScanResultCode.Pending
          );

          expect(written()).not.toHaveProperty('virusScanResult');
          expect(settled()).toEqual([]);
          expect(written().pickleScanResult).toBe(ScanResultCode.Danger);
        });

        it.each([ScanResultCode.Danger, ScanResultCode.Error])(
          'keeps a stored %s verdict',
          async (stored) => {
            await scanned(OVER_SIZE, SKIPPED_SAFETENSORS, stored);

            expect(written()).not.toHaveProperty('virusScanResult');
            expect(settled()).toEqual([]);
          }
        );
      });
    });

    describe('a Training Data zip scanned as a blob', () => {
      const ZIP = 'https://bucket/training-images/7/data.zip';
      /** The scanner's summary, sizes in MiB as it prints them. */
      const summary = (scannedMB: string, readMB: string) =>
        [
          '/scratch/blob.bin: OK',
          '----------- SCAN SUMMARY -----------',
          'Scanned files: 1',
          'Infected files: 0',
          `Data scanned: ${scannedMB} MB`,
          `Data read: ${readMB} MB (ratio 1.00:1)`,
        ].join('\n');
      /** A full scan of the 2048-byte zip the fixtures submit (read rounds down to whole blocks). */
      const WHOLE_ZIP = summary('0.01', '0.00');
      /** A finished extraction of the zip: its entries, uncompressed, and the ones it would not unpack. */
      const extraction = (sizes: number[], rejected: { path: string; reason: string }[] = []) => ({
        $type: 'archiveExtraction',
        status: 'succeeded',
        output: {
          entries: sizes.map((size, i) => ({
            path: `${i}.png`,
            mediaType: 'image',
            size,
            air: `urn:air:other:other:orchestrator:blob@e${i}`,
            blob: { nsfwLevel: 'pg' },
          })),
          rejected,
        },
      });
      const MIB = 1024 * 1024;
      const dataset = (url = ZIP) =>
        mockDbWrite.modelFile.findUnique.mockResolvedValue({
          id: 1,
          type: 'Training Data',
          url,
          modelVersionId: 100,
          modelVersion: { modelId: 200 },
        });
      const scanned = (
        output: Record<string, unknown>,
        metadata: Record<string, unknown> = {
          scan: 'training-data-blob',
          url: ZIP,
          etag: '"e1"',
          size: 2048,
        },
        extracted: Record<string, unknown> | null = extraction([1024])
      ) =>
        mockGetWorkflow.mockResolvedValue({
          data: {
            metadata: { fileId: 1, ...metadata },
            steps: [
              { $type: 'modelClamScan', output: { status: 'clean', output: WHOLE_ZIP, ...output } },
              ...(extracted ? [extracted] : []),
            ],
          },
        });
      const deliver = (status = 'succeeded') =>
        processModelFileScanResult(makeReq({ workflowId: 'wf-1', type: 'workflow', status }));
      const verdict = async () => {
        await deliver();
        const { data } = mockDbWrite.modelFile.update.mock.calls[0][0];
        return { result: data.virusScanResult, message: data.virusScanMessage };
      };

      it("checks a B2 zip's clean verdict against the B2 file id it was scanned by", async () => {
        dataset();
        const b2 = { scan: 'training-data-blob', url: ZIP, b2FileId: '4_zB2', size: 2048 };
        scanned({ scannedFileCount: 3 }, b2);

        await deliver();

        expect(mockTrainingDataObjectUnchanged).toHaveBeenCalledTimes(1);
        expect(mockTrainingDataObjectUnchanged).toHaveBeenCalledWith(
          expect.objectContaining({ b2FileId: '4_zB2', size: 2048 })
        );
      });

      beforeEach(() => {
        dataset();
        mockTrainingDataObjectUnchanged.mockReset().mockResolvedValue(true);
        mockDbWrite.modelFile.updateMany.mockReset().mockResolvedValue({ count: 1 });
      });

      describe('with an archiveExtraction step (an uploaded zip, rated from its entries)', () => {
        type Entry = {
          path: string;
          mediaType: string;
          air?: string;
          blob?: { nsfwLevel?: string };
        };
        const extracted = (entries: Entry[], rejected: { path: string; reason: string }[] = []) =>
          mockGetWorkflow.mockResolvedValue({
            data: {
              metadata: {
                fileId: 1,
                scan: 'training-data-blob',
                url: ZIP,
                etag: '"e1"',
                size: 2048,
              },
              steps: [
                {
                  $type: 'modelClamScan',
                  output: { status: 'clean', scannedFileCount: 3, output: WHOLE_ZIP },
                },
                {
                  $type: 'archiveExtraction',
                  output: {
                    entries: entries.map((e, i) => ({
                      air: `urn:air:other:other:orchestrator:blob@k${i}`,
                      size: 1,
                      blob: {},
                      ...e,
                    })),
                    rejected,
                  },
                },
              ],
            },
          });
        /** The rating the completing write stores, read off its bound values. */
        const writtenRating = () => {
          const call = mockDbWrite.$executeRaw.mock.calls.at(-1) as unknown[] | undefined;
          if (!call) return undefined;
          const patch = (call.slice(1) as unknown[]).find(
            (v) => typeof v === 'string' && v.includes('fullyRated')
          ) as string;
          return { rating: JSON.parse(patch) as { nsfwLevel?: number; fullyRated: boolean } };
        };
        const header = vi.fn();
        beforeEach(() => {
          mockDbWrite.$executeRaw.mockReset().mockResolvedValue(1);
          header.mockReset().mockReturnValue(null);
          mockHeadBlob.mockReset().mockImplementation(async () => {
            const level = header();
            return {
              response: new Response(null, { headers: level ? { 'x-nsfw-level': level } : {} }),
            };
          });
        });

        it('stores the OR of the media levels, ignoring captions, on a row that is not a Studio dataset', async () => {
          extracted([
            { path: '01.png', mediaType: 'image', blob: { nsfwLevel: 'pg' } },
            { path: '01.txt', mediaType: 'text' },
            { path: '02.png', mediaType: 'image', blob: { nsfwLevel: 'r' } },
          ]);
          await deliver();
          const written = writtenRating();
          expect(written?.rating).toEqual({ nsfwLevel: 1 | 4, fullyRated: true });
          // The stored scan result keeps the extraction's entries as counts.
          const stored = mockDbWrite.modelFile.update.mock.calls[0][0].data.rawScanResult;
          expect(stored.steps[1].output).toEqual({ entries: 3, rejected: 0, entryBytes: 3 });
          expect(stored.size).toBe(2048);
          // The write names the row it read; its guards run on Postgres in the .sql.behavior test.
          expect(mockDbWrite.$executeRaw.mock.calls.at(-1)).toContain(ZIP);
        });

        it("reads an entry's level from the blob's x-nsfw-level header when the entry has none", async () => {
          header.mockReturnValue('pg');
          extracted([{ path: '01.png', mediaType: 'image' }]);
          await deliver();
          expect(writtenRating()?.rating).toEqual({ nsfwLevel: 1, fullyRated: true });
        });

        it('stays not fully rated when an entry has no level anywhere, or one was rejected', async () => {
          extracted([{ path: '01.png', mediaType: 'image' }]);
          await deliver();
          expect(writtenRating()?.rating).toEqual({ fullyRated: false });

          mockDbWrite.$executeRaw.mockClear();
          extracted(
            [{ path: '01.png', mediaType: 'image', blob: { nsfwLevel: 'pg' } }],
            [{ path: 'notes.json', reason: 'unsupportedType' }]
          );
          await deliver();
          expect(writtenRating()?.rating).toEqual({ nsfwLevel: 1, fullyRated: false });
        });

        it('keeps the zip Pending when only the extraction step failed, and writes no rating', async () => {
          mockGetWorkflow.mockResolvedValue({
            data: {
              metadata: {
                fileId: 1,
                scan: 'training-data-blob',
                url: ZIP,
                etag: '"e1"',
                size: 2048,
              },
              steps: [
                {
                  $type: 'modelClamScan',
                  status: 'succeeded',
                  output: { status: 'clean', scannedFileCount: 3, output: WHOLE_ZIP },
                },
                // A partial output: only a finished step's entries are a rating.
                {
                  $type: 'archiveExtraction',
                  status: 'failed',
                  output: { entries: [{ mediaType: 'image', blob: { nsfwLevel: 'pg' } }] },
                },
              ],
            },
          });
          await deliver('failed');
          expect(mockDbWrite.modelFile.update.mock.calls[0]?.[0].data.virusScanResult).toBe(
            ScanResultCode.Pending
          );
          expect(writtenRating()).toBeUndefined();
        });

        it('still fails the scan when the virus scan step itself did not finish', async () => {
          mockGetWorkflow.mockResolvedValue({
            data: {
              metadata: {
                fileId: 1,
                scan: 'training-data-blob',
                url: ZIP,
                etag: '"e1"',
                size: 2048,
              },
              steps: [
                { $type: 'modelClamScan', status: 'failed' },
                { $type: 'archiveExtraction', status: 'succeeded', output: { entries: [] } },
              ],
            },
          });
          await deliver('failed');
          expect(mockDbWrite.modelFile.update.mock.calls[0]?.[0].data).toEqual({
            scanRequestedAt: expect.any(Date),
          });
          expect(writtenRating()).toBeUndefined();
        });

        it('writes no rating when the virus scan did not clear the zip', async () => {
          mockGetWorkflow.mockResolvedValue({
            data: {
              metadata: {
                fileId: 1,
                scan: 'training-data-blob',
                url: ZIP,
                etag: '"e1"',
                size: 2048,
              },
              steps: [
                { $type: 'modelClamScan', output: { status: 'infected', scannedFileCount: 3 } },
                { $type: 'archiveExtraction', output: { entries: [], rejected: [] } },
              ],
            },
          });
          await deliver();
          expect(writtenRating()).toBeUndefined();
        });
      });

      it('keeps the zip Pending, and writes no rating, for a scan with no extraction step', async () => {
        mockDbWrite.$executeRaw.mockReset().mockResolvedValue(1);
        scanned({ scannedFileCount: 12 }, undefined, null);
        expect((await verdict()).result).toBe(ScanResultCode.Pending);
        expect(mockDbWrite.$executeRaw).not.toHaveBeenCalled();
      });

      it('checks a clean verdict against the object it scanned', async () => {
        scanned({ scannedFileCount: 12 });

        expect((await verdict()).result).toBe(ScanResultCode.Success);
        expect(mockTrainingDataObjectUnchanged).toHaveBeenCalledWith({
          fileId: 1,
          url: ZIP,
          etag: '"e1"',
          size: 2048,
        });
      });

      it('keeps the zip Pending, for the self-heal to scan again, when the object is not confirmed', async () => {
        mockTrainingDataObjectUnchanged.mockResolvedValue(false);
        scanned({ scannedFileCount: 12 });

        await deliver();

        expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
        expect(mockDbWrite.modelFile.updateMany).toHaveBeenCalledWith({
          where: {
            id: 1,
            url: ZIP,
            type: 'Training Data',
            virusScanResult: { notIn: [ScanResultCode.Danger, ScanResultCode.Error] },
          },
          data: expect.objectContaining({
            virusScanResult: ScanResultCode.Pending,
            scanRequestedAt: expect.any(Date),
          }),
        });
      });

      it('keeps a Danger verdict over a later clean one', async () => {
        mockDbWrite.modelFile.findUnique.mockResolvedValue({
          id: 1,
          type: 'Training Data',
          url: ZIP,
          virusScanResult: ScanResultCode.Danger,
          modelVersionId: 100,
          modelVersion: { modelId: 200 },
        });
        scanned({ scannedFileCount: 12 });

        await deliver();

        expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
      });

      it('offers the submit back to the attempt count, naming its op, when the object is not confirmed', async () => {
        mockUncount.mockReset();
        mockTrainingDataObjectUnchanged.mockResolvedValue(false);
        scanned(
          { scannedFileCount: 12 },
          { scan: 'training-data-blob', url: ZIP, etag: '"e1"', size: 2048, op: 'requeue' }
        );

        await deliver();

        expect(mockUncount).toHaveBeenCalledWith({
          fileId: 1,
          url: ZIP,
          workflowId: 'wf-1',
          op: 'requeue',
        });
      });

      it('takes nothing back when the reset wrote nothing (a Danger or a given-up Error stands)', async () => {
        mockUncount.mockReset();
        mockTrainingDataObjectUnchanged.mockResolvedValue(false);
        mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 0 });
        scanned(
          { scannedFileCount: 12 },
          { scan: 'training-data-blob', url: ZIP, etag: '"e1"', size: 2048, op: 'self-heal' }
        );

        await deliver();

        expect(mockUncount).not.toHaveBeenCalled();
      });

      it('records a Danger verdict without the check', async () => {
        mockTrainingDataObjectUnchanged.mockResolvedValue(false);
        scanned({ status: 'infected', output: 'Eicar FOUND' });

        expect((await verdict()).result).toBe(ScanResultCode.Danger);
        expect(mockTrainingDataObjectUnchanged).not.toHaveBeenCalled();
      });

      it.each([
        ['encrypted', '/m/a.zip: Heuristics.Encrypted.Zip FOUND\n'],
        ['limitsExceeded', '/m/a.zip: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n'],
      ])('stores the %s verdict as Pending with its output', async (status, output) => {
        scanned({ status, output, scannedFileCount: 1 });
        expect(await verdict()).toEqual({ result: ScanResultCode.Pending, message: output });
      });

      it('keeps a MaxFileSize-only verdict Pending even beside a cleared pickle scan', async () => {
        const output = '/m/a.zip: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n';
        scanned({ status: 'limitsExceeded', output, scannedFileCount: 1 }, undefined, {
          $type: 'modelPickleScan',
          output: { status: 'skippedSafetensors', skipped: true, skipReason: 'safetensors-magic' },
        });
        expect(await verdict()).toEqual({ result: ScanResultCode.Pending, message: output });
      });

      it('stores a legacy limit alert as Pending', async () => {
        const output = '/m/a.zip: Heuristics.Limits.Exceeded.MaxFiles FOUND\n';
        scanned({ status: null, exitCode: 0, output, scannedFileCount: 1 });
        expect((await verdict()).result).toBe(ScanResultCode.Pending);
      });

      it('stores Danger when an unverified status names a real signature', async () => {
        const output =
          '/m/a.zip: Heuristics.Encrypted.Zip FOUND\n/m/a.zip: Win.Test.EICAR_HDB-1 FOUND\n';
        scanned({ status: 'encrypted', output, scannedFileCount: 1 });
        expect((await verdict()).result).toBe(ScanResultCode.Danger);
      });

      it.each([
        [
          'Danger',
          'a real signature',
          '/m/a.zip: Win.Test.EICAR_HDB-1 FOUND',
          ScanResultCode.Danger,
        ],
        [
          'Error',
          'only a limit alert',
          '/m/a.zip: Heuristics.Limits.Exceeded.MaxFileSize FOUND',
          ScanResultCode.Error,
        ],
      ])('stores %s when a Clean status names %s', async (_, __, line, expected) => {
        const output = `${line}\n${WHOLE_ZIP}`;
        scanned({ status: 'clean', output, scannedFileCount: 3 });
        expect(await verdict()).toEqual({ result: expected, message: output });
      });

      it('keeps a Danger verdict over a later unverified one', async () => {
        mockDbWrite.modelFile.findUnique.mockResolvedValue({
          id: 1,
          type: 'Training Data',
          url: ZIP,
          virusScanResult: ScanResultCode.Danger,
          modelVersionId: 100,
          modelVersion: { modelId: 200 },
        });
        scanned({
          status: 'limitsExceeded',
          output: '/m/a.zip: Heuristics.Limits.Exceeded.MaxFiles FOUND\n',
        });

        await deliver();

        expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
      });

      it.each([
        ['its count', { scannedFileCount: 12 }],
        ['its summary', { output: WHOLE_ZIP }],
      ])('is a Success when the scan says by %s that it read files', async (_, output) => {
        scanned(output);
        expect(await verdict()).toEqual({ result: ScanResultCode.Success, message: null });
      });

      it.each([
        ['a zero count', { scannedFileCount: 0 }],
        ['no count at all', { output: 'scan summary text' }],
      ])('is an Error, never a Success, when the scan read nothing (%s)', async (_, output) => {
        scanned(output);
        expect(await verdict()).toEqual({
          result: ScanResultCode.Error,
          message: 'The virus scan read no files',
        });
      });

      describe('a clean scan that did not read the whole zip', () => {
        const BIG = { scan: 'training-data-blob', url: ZIP, etag: '"e1"', size: 118_392_703 };

        it.each([
          ['read the whole zip but inspected none of it', summary('0.00', '112.91'), BIG.size],
          ['read only part of the zip', summary('50.00', '50.00'), BIG.size],
          ['printed no data totals', 'blob: OK\nScanned files: 1\nInfected files: 0', BIG.size],
          ['has no zip size to compare', summary('230.40', '112.91'), undefined],
        ])('stays Pending when the scan %s', async (_, output, size) => {
          scanned({ scannedFileCount: 1, output }, { ...BIG, size });
          expect((await verdict()).result).toBe(ScanResultCode.Pending);
        });

        it.each([
          [
            'a zip it read and inspected in full',
            summary('230.40', '112.91'),
            BIG.size,
            extraction([60 * MIB, 52 * MIB]),
          ],
          [
            'a zip smaller than one read block',
            summary('0.03', '0.00'),
            5823,
            extraction([2600, 3400]),
          ],
        ])('is a Success for %s', async (_, output, size, extracted) => {
          scanned({ scannedFileCount: 1, output }, { ...BIG, size }, extracted);
          expect(await verdict()).toEqual({ result: ScanResultCode.Success, message: null });
        });
      });

      // A clean scan whose archive could not be listed is not clean (#12426).
      describe('a clean scan whose archive listing failed', () => {
        const listingFailed = (extracted: Record<string, unknown>) =>
          mockGetWorkflow.mockResolvedValue({
            data: {
              metadata: {
                fileId: 1,
                scan: 'training-data-blob',
                url: ZIP,
                etag: '"e1"',
                size: 2048,
              },
              steps: [
                {
                  $type: 'modelClamScan',
                  status: 'succeeded',
                  output: { status: 'clean', scannedFileCount: 1, output: WHOLE_ZIP },
                },
                extracted,
              ],
            },
          });
        const FAILED = { $type: 'archiveExtraction', status: 'failed' };
        const written = async (status: string) => {
          await deliver(status);
          const { data } = mockDbWrite.modelFile.update.mock.calls[0][0];
          return { result: data.virusScanResult, message: data.virusScanMessage };
        };
        beforeEach(() => mockExtractionFailedTooOften.mockReset().mockResolvedValue(false));

        it('stays Pending the first time, and counts the failure for the zip', async () => {
          listingFailed(FAILED);
          expect((await written('failed')).result).toBe(ScanResultCode.Pending);
          expect(mockExtractionFailedTooOften).toHaveBeenCalledWith({
            fileId: 1,
            url: ZIP,
            workflowId: 'wf-1',
          });
        });

        it('gives up as Error, with its own message, once the zip has failed too often', async () => {
          mockExtractionFailedTooOften.mockResolvedValue(true);
          listingFailed(FAILED);
          expect(await written('failed')).toEqual({
            result: ScanResultCode.Error,
            message: 'The archive could not be listed after 2 scans.',
          });
          // Error is final: no check of the object, and nothing for the self-heal to resubmit.
          expect(mockTrainingDataObjectUnchanged).not.toHaveBeenCalled();
        });

        it('is a Success when a later listing succeeds, and counts nothing', async () => {
          listingFailed(extraction([1024]));
          expect(await written('succeeded')).toEqual({
            result: ScanResultCode.Success,
            message: null,
          });
          expect(mockExtractionFailedTooOften).not.toHaveBeenCalled();
        });

        it('still records malware the scan found', async () => {
          mockExtractionFailedTooOften.mockResolvedValue(true);
          mockGetWorkflow.mockResolvedValue({
            data: {
              metadata: {
                fileId: 1,
                scan: 'training-data-blob',
                url: ZIP,
                etag: '"e1"',
                size: 2048,
              },
              steps: [
                {
                  $type: 'modelClamScan',
                  status: 'succeeded',
                  output: { status: 'infected', infected: true, output: 'blob.bin: Eicar FOUND' },
                },
                FAILED,
              ],
            },
          });
          expect((await written('failed')).result).toBe(ScanResultCode.Danger);
        });
      });

      describe('with a pickle scan step', () => {
        const NOT_READ = {
          pickle: ScanResultCode.Error,
          pickleMessage: 'The pickle scan could not read this file',
        };
        const pickleStep = (status: string, output?: Record<string, unknown>) => ({
          $type: 'modelPickleScan',
          status,
          ...(output && { output }),
        });
        const CLEAN_PICKLE = pickleStep('succeeded', { status: 'clean', scannedFileCount: 0 });
        const DANGER = { status: 'dangerous', dangerousImportsFound: true };
        const submitted = (
          pickle: Record<string, unknown> | null,
          clam: Record<string, unknown> = {}
        ) => {
          mockGetWorkflow.mockResolvedValue({
            data: {
              metadata: {
                fileId: 1,
                scan: 'training-data-blob',
                url: ZIP,
                etag: '"e1"',
                size: 2048,
              },
              steps: [
                {
                  $type: 'modelClamScan',
                  status: 'succeeded',
                  output: { status: 'clean', scannedFileCount: 1, output: WHOLE_ZIP },
                  ...clam,
                },
                ...(pickle ? [pickle] : []),
                extraction([1024]),
              ],
            },
          });
        };
        const stored = (row: Record<string, unknown>) =>
          mockDbWrite.modelFile.findUnique.mockResolvedValue({
            id: 1,
            type: 'Training Data',
            url: ZIP,
            modelVersionId: 100,
            modelVersion: { modelId: 200 },
            ...row,
          });
        const written = async (status = 'succeeded') => {
          await deliver(status);
          const { data } = mockDbWrite.modelFile.update.mock.calls[0][0];
          return {
            virus: data.virusScanResult,
            pickle: data.pickleScanResult,
            pickleMessage: data.pickleScanMessage,
          };
        };

        it('passes a zip whose finished scan is clean, in the same write as its virus verdict', async () => {
          submitted(CLEAN_PICKLE);
          expect(await written()).toMatchObject({
            virus: ScanResultCode.Success,
            pickle: ScanResultCode.Success,
          });
          expect(mockDbWrite.modelFile.update).toHaveBeenCalledTimes(1);
        });

        it.each([
          ['no step', null],
          ['a step with no output', pickleStep('succeeded')],
          ['a parse error', pickleStep('succeeded', { status: 'parseError' })],
          ['an unknown status', pickleStep('succeeded', { status: 'somethingNew' })],
          ['a skipped file', pickleStep('succeeded', { status: 'skippedUnknown', skipped: true })],
          ['a skipped format', pickleStep('succeeded', { status: 'skippedSafetensors' })],
        ])('reads the verdict of %s', async (_, pickle) => {
          submitted(pickle);
          expect(await written()).toEqual({ virus: ScanResultCode.Success, ...NOT_READ });
        });

        it.each(['failed', 'expired', 'canceled'])(
          'stores an Error when the step did not finish in a %s workflow',
          async (status) => {
            submitted(pickleStep(status, { status: 'clean' }));
            expect(await written(status)).toEqual({ virus: ScanResultCode.Success, ...NOT_READ });
          }
        );

        it.each(['failed', 'expired', 'canceled'])(
          'keeps both verdicts Pending when the virus scan did not finish in a %s workflow',
          async (status) => {
            submitted(CLEAN_PICKLE, { status, output: undefined });
            await deliver(status);
            expect(mockDbWrite.modelFile.update.mock.calls[0][0].data).toEqual({
              scanRequestedAt: expect.any(Date),
            });
          }
        );

        it.each([
          ['succeeded', 'succeeded'],
          ['failed', 'failed'],
        ])('stores a Danger from a %s step', async (stepStatus, status) => {
          submitted(pickleStep(stepStatus, DANGER));
          expect((await written(status)).pickle).toBe(ScanResultCode.Danger);
        });

        it.each(['failed', 'expired', 'canceled'])(
          'keeps the verdict of a step that finished in a %s workflow',
          async (status) => {
            submitted(CLEAN_PICKLE);
            expect((await written(status)).pickle).toBe(ScanResultCode.Success);
          }
        );

        it('stores a Danger when the virus scan did not finish, and leaves its verdict', async () => {
          submitted(pickleStep('succeeded', DANGER), { status: 'failed', output: undefined });
          expect(await written('failed')).toMatchObject({
            virus: undefined,
            pickle: ScanResultCode.Danger,
          });
        });

        it('stores a Danger when the object could not be confirmed, and leaves the virus verdict Pending', async () => {
          mockTrainingDataObjectUnchanged.mockResolvedValue(false);
          submitted(pickleStep('succeeded', DANGER));
          expect(await written()).toMatchObject({
            virus: undefined,
            pickle: ScanResultCode.Danger,
          });
          expect(mockDbWrite.modelFile.updateMany.mock.calls[0][0].data.virusScanResult).toBe(
            ScanResultCode.Pending
          );
        });

        it('adds a Danger to a refused zip without replacing its refusal', async () => {
          stored({
            virusScanResult: ScanResultCode.Error,
            virusScanMessage: "This zip can't be published.",
            pickleScanResult: ScanResultCode.Error,
          });
          submitted(pickleStep('succeeded', DANGER), {
            output: { status: 'error', output: null },
          });
          await deliver();
          const { data } = mockDbWrite.modelFile.update.mock.calls[0][0];
          expect(data.pickleScanResult).toBe(ScanResultCode.Danger);
          expect(data).not.toHaveProperty('virusScanResult');
          expect(data).not.toHaveProperty('rawScanResult');
        });

        it('does not write over a Danger that landed after the file was read', async () => {
          submitted(CLEAN_PICKLE);
          mockDbWrite.modelFile.update.mockImplementation(
            async ({ where }: { where: { pickleScanResult?: { not?: string } } }) => {
              if (where.pickleScanResult?.not === ScanResultCode.Danger)
                throw new Error('Record to update not found');
              return {};
            }
          );
          await expect(deliver()).rejects.toThrow('Record to update not found');
        });

        it('stores both verdicts when an older zip is scanned again', async () => {
          stored({
            virusScanResult: ScanResultCode.Success,
            pickleScanResult: ScanResultCode.Pending,
          });
          submitted(CLEAN_PICKLE);
          expect(await written()).toMatchObject({
            virus: ScanResultCode.Success,
            pickle: ScanResultCode.Success,
          });
        });

        it.each([
          ['clean', CLEAN_PICKLE],
          ['unfinished', null],
        ])('keeps a stored Danger over a later %s scan of the same zip', async (_, pickle) => {
          stored({
            virusScanResult: ScanResultCode.Pending,
            pickleScanResult: ScanResultCode.Danger,
          });
          submitted(pickle);
          expect(await written()).toEqual({
            virus: ScanResultCode.Success,
            pickle: undefined,
            pickleMessage: undefined,
          });
        });

        it('replaces a stored Error with the verdict of a later scan', async () => {
          stored({
            virusScanResult: ScanResultCode.Success,
            pickleScanResult: ScanResultCode.Error,
          });
          submitted(CLEAN_PICKLE);
          expect((await written()).pickle).toBe(ScanResultCode.Success);
        });
      });

      describe('a scan whose archive listing reports an issue', () => {
        const REFUSED = {
          result: ScanResultCode.Error,
          message: "This zip can't be published.",
        };
        const CLEAN = {
          status: 'succeeded',
          output: { status: 'clean', scannedFileCount: 1, output: WHOLE_ZIP },
        };
        const listed = (
          status: string,
          reasons: string[],
          nsfwLevel: string | null = 'pg',
          clam: Record<string, unknown> = CLEAN
        ) => {
          const extracted = extraction(
            [1024],
            reasons.map((reason) => ({ path: 'a.png', reason }))
          );
          extracted.status = status;
          extracted.output.entries[0].blob = { nsfwLevel: nsfwLevel as string };
          mockGetWorkflow.mockResolvedValue({
            data: {
              metadata: {
                fileId: 1,
                scan: 'training-data-blob',
                url: ZIP,
                etag: '"e1"',
                size: 2048,
              },
              steps: [{ $type: 'modelClamScan', ...clam }, extracted],
            },
          });
        };
        const written = async (status: string) => {
          await deliver(status);
          const { data } = mockDbWrite.modelFile.update.mock.calls[0][0];
          return {
            result: data.virusScanResult,
            message: data.virusScanMessage,
            issue: data.rawScanResult?.extractionIssue,
          };
        };
        beforeEach(() => mockExtractionFailedTooOften.mockReset().mockResolvedValue(false));

        it.each(['failed', 'succeeded'])(
          'refuses a blocked entry on the first result of a %s workflow, without a retry',
          async (status) => {
            listed(status, ['limitExceeded', 'blocked']);
            expect(await written(status)).toEqual({ ...REFUSED, issue: 'blocked' });
            expect(mockExtractionFailedTooOften).not.toHaveBeenCalled();
          }
        );

        it('refuses a blocked entry when the virus scan did not finish', async () => {
          listed('failed', ['blocked'], 'pg', { status: 'failed' });
          expect(await written('failed')).toEqual({ ...REFUSED, issue: 'blocked' });
        });

        it('leaves a rating that timed out to the retries when the virus scan did not finish', async () => {
          listed('failed', [], null, { status: 'failed' });
          await deliver('failed');
          expect(mockDbWrite.modelFile.update.mock.calls[0][0].data).toEqual({
            scanRequestedAt: expect.any(Date),
          });
        });

        it.each(['succeeded', 'failed'])(
          'keeps the Danger of an infected zip that also has a blocked entry (virus step %s)',
          async (status) => {
            listed('failed', ['blocked'], 'pg', {
              status,
              output: { status: 'infected', infected: true, output: 'blob.bin: Eicar FOUND' },
            });
            expect((await written('failed')).result).toBe(ScanResultCode.Danger);
          }
        );

        it('keeps a refused zip refused when another scan of it ends without a verdict', async () => {
          const stored = (virusScanMessage: string) =>
            mockDbWrite.modelFile.findUnique.mockResolvedValue({
              id: 1,
              type: 'Training Data',
              url: ZIP,
              virusScanResult: ScanResultCode.Error,
              virusScanMessage,
              modelVersionId: 100,
              modelVersion: { modelId: 200 },
            });
          listed('failed', [], null);
          stored(REFUSED.message);
          await deliver('failed');
          mockExtractionFailedTooOften.mockResolvedValueOnce(true);
          await deliver('failed');
          expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();

          stored('another error');
          expect((await written('failed')).result).toBe(ScanResultCode.Pending);
        });

        it('does not count a caption without a rating as a rating that timed out', async () => {
          const extracted = extraction([1024]);
          listed('failed', []);
          const { data } = await mockGetWorkflow();
          data.steps[1].output.entries.push({ ...extracted.output.entries[0], mediaType: 'text' });
          delete data.steps[1].output.entries[1].blob;
          mockGetWorkflow.mockResolvedValue({ data });
          expect((await written('failed')).issue).toBeUndefined();
        });

        it('leaves a rating that timed out to the retries', async () => {
          listed('failed', [], null);
          expect(await written('failed')).toMatchObject({
            result: ScanResultCode.Pending,
            issue: 'ratingTimedOut',
          });
          expect(mockExtractionFailedTooOften).toHaveBeenCalledTimes(1);
        });

        it('does not refuse a zip with too many files', async () => {
          listed('succeeded', ['limitExceeded']);
          expect(await written('succeeded')).toEqual({
            result: ScanResultCode.Success,
            message: null,
            issue: 'tooManyFiles',
          });
        });

        it('clears a clean zip and stores no issue', async () => {
          listed('succeeded', []);
          expect(await written('succeeded')).toEqual({
            result: ScanResultCode.Success,
            message: null,
            issue: undefined,
          });
        });
      });

      describe('a clean scan that did not inspect every entry of the zip', () => {
        const GIB_ZIP = { scan: 'training-data-blob', url: ZIP, etag: '"e1"', size: 1024 * MIB };
        const TEN_ENTRIES = Array.from({ length: 10 }, () => 100 * MIB);

        it.each([
          [
            'stopped partway through its entries',
            summary('400.00', '1024.00'),
            GIB_ZIP,
            extraction(TEN_ENTRIES),
          ],
          [
            'skipped one large entry and inspected the rest',
            summary('70.00', '60.00'),
            { ...GIB_ZIP, size: 60 * MIB },
            extraction([150 * MIB, 10 * MIB]),
          ],
          [
            'comes with an extraction that would not unpack an entry this large',
            summary('2048.00', '1024.00'),
            GIB_ZIP,
            extraction(TEN_ENTRIES, [{ path: 'clip.mp4', reason: 'tooLarge' }]),
          ],
          ['comes with no extraction', summary('2048.00', '1024.00'), GIB_ZIP, null],
        ])('stays Pending when the scan %s', async (_, output, metadata, extracted) => {
          scanned({ scannedFileCount: 11, output }, metadata, extracted);
          expect((await verdict()).result).toBe(ScanResultCode.Pending);
          // Logged, so a summary the check can't read shows before the self-heal gives up.
          expect(mockLogToAxiom).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'training-data-scan-unproven', fileId: 1 }),
            'webhooks'
          );
        });

        it.each([
          ['stays Pending', TRAINING_DATA_MAX_RATED_ENTRIES, ScanResultCode.Pending],
          ['is a Success', TRAINING_DATA_MAX_RATED_ENTRIES - 1, ScanResultCode.Success],
        ])(
          '%s when the extraction listed %i entries, bytes all scanned',
          async (_, count, result) => {
            scanned(
              { scannedFileCount: 1, output: summary('8.00', '2.00') },
              { ...GIB_ZIP, size: 2 * MIB },
              extraction(Array.from({ length: count }, () => 1024))
            );
            expect((await verdict()).result).toBe(result);
          }
        );

        it.each([
          ['over the entry cap', 'limitExceeded'],
          ['of a type it does not unpack', 'unsupportedType'],
        ])('is a Success when the extraction left out an entry %s', async (_, reason) => {
          scanned(
            { scannedFileCount: 11, output: summary('2048.00', '1024.00') },
            GIB_ZIP,
            extraction(TEN_ENTRIES, [{ path: 'notes.json', reason }])
          );
          expect(await verdict()).toEqual({ result: ScanResultCode.Success, message: null });
        });

        it('still records malware found in a zip it did not fully inspect', async () => {
          scanned(
            {
              status: 'infected',
              infected: true,
              output: 'blob.bin: Eicar FOUND\nData read: 1.00 MB',
            },
            GIB_ZIP,
            extraction(TEN_ENTRIES, [{ path: 'clip.mp4', reason: 'tooLarge' }])
          );
          expect((await verdict()).result).toBe(ScanResultCode.Danger);
        });

        it('still records malware found in the part it read', async () => {
          scanned(
            {
              status: 'infected',
              infected: true,
              output: 'blob.bin: Eicar FOUND\nData read: 1.00 MB',
            },
            GIB_ZIP
          );
          expect((await verdict()).result).toBe(ScanResultCode.Danger);
        });
      });

      describe("the scanner's summary", () => {
        /** A stored Training Data scan summary, as the scanner printed it. */
        const STORED_SUMMARY = [
          '/scratch/resources/urn:air:other:other:orchestrator:blob@dcb742135bf1c881663854da315523a1.bin: OK',
          '----------- SCAN SUMMARY -----------',
          'Known viruses: 3628216',
          'Engine version: 1.4.6',
          'Scanned directories: 0',
          'Scanned files: 1',
          'Infected files: 0',
          'Data scanned: 0.03 MB',
          'Data read: 0.00 MB (ratio 7.00:1)',
          'Time: 6.454 sec (0 m 6 s)',
          'Start Date: 2026:12:05 16:07:02',
          'End Date:   2026:12:05 16:07:09',
        ].join('\n');
        const TINY = { scan: 'training-data-blob', url: ZIP, etag: '"e1"', size: 5823 };
        const withTotals = (scanned: string, read: string) =>
          `blob.bin: OK\n----------- SCAN SUMMARY -----------\nData scanned: ${scanned}\nData read: ${read} (ratio 1.00:1)`;

        it.each([
          ['a stored summary', STORED_SUMMARY],
          ['totals in KiB', withTotals('30.00 KiB', '0.00 KiB')],
          ['totals in bytes', withTotals('30720 B', '5823 B')],
          ['totals in GiB', withTotals('0.01 GiB', '0.00 GiB')],
        ])('is a Success for %s', async (_, output) => {
          scanned({ scannedFileCount: 1, output }, TINY, extraction([2600, 3400]));
          expect(await verdict()).toEqual({ result: ScanResultCode.Success, message: null });
        });

        it.each([
          ['in a unit it does not know', withTotals('30.00 XB', '0.00 XB')],
          ['only before the summary header', `Data scanned: 230.40 MB\nData read: 112.91 MB`],
          [
            'last as nothing scanned, after a member line that looks like a total',
            `Data scanned: 99.00 MB\n----------- SCAN SUMMARY -----------\nData scanned: 1.00 MB\nData scanned: 0.00 MB\nData read: 112.91 MB`,
          ],
        ])('stays Pending when the totals are %s', async (_, output) => {
          scanned(
            { scannedFileCount: 1, output },
            { ...TINY, size: 118_392_703 },
            extraction([2600])
          );
          expect((await verdict()).result).toBe(ScanResultCode.Pending);
        });
      });

      it.each([
        [
          'a scan of the zip it held before',
          { scan: 'training-data-blob', url: 'https://old/zip' },
        ],
        ['a model-file scan', {}],
      ])('writes nothing from %s', async (_, metadata) => {
        scanned({ scannedFileCount: 12 }, metadata);

        await deliver();

        expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
      });

      it('writes the verdict only over the zip it checked', async () => {
        scanned({ scannedFileCount: 12 });

        await deliver();

        expect(mockDbWrite.modelFile.update.mock.calls[0][0].where).toEqual({
          id: 1,
          url: ZIP,
          type: 'Training Data',
          pickleScanResult: { not: ScanResultCode.Danger },
        });
      });

      it.each(['succeeded', 'failed'])(
        'writes nothing from a %s blob scan of a file relabelled since, which awaits the model-file scan',
        async (status) => {
          mockDbWrite.modelFile.findUnique.mockResolvedValue({
            id: 1,
            type: 'Other',
            url: ZIP,
            modelVersionId: 100,
            modelVersion: { modelId: 200 },
          });
          scanned({ scannedFileCount: 12 });

          await deliver(status);

          expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
        }
      );

      it('marks a failed workflow of the zip it holds for a later retry, over that zip only', async () => {
        scanned({});

        await deliver('failed');

        expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
          where: { id: 1, url: ZIP, type: 'Training Data' },
          data: { scanRequestedAt: expect.any(Date) },
        });
      });

      it('marks nothing for a failed workflow of a zip it no longer holds', async () => {
        scanned({}, { scan: 'training-data-blob', url: 'https://old/zip' });

        await deliver('failed');

        expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
      });

      it('leaves a model file scan that reports no count a Success', async () => {
        mockDbWrite.modelFile.findUnique.mockResolvedValue({
          id: 1,
          type: 'Model',
          modelVersionId: 100,
          modelVersion: { modelId: 200 },
        });
        scanned({ output: 'scan summary text' }, {});
        expect((await verdict()).result).toBe(ScanResultCode.Success);
      });
    });

    it('maps clamScan infected=true to virusScan.Danger and surfaces output message', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelClamScan',
              output: {
                exitCode: null,
                output: 'EICAR signature detected',
                status: 'infected',
                infected: true,
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.virusScanResult).toBe(ScanResultCode.Danger);
      expect(updateCall.data.virusScanMessage).toBe('EICAR signature detected');
    });

    it('treats pickleScan skipped=true (safetensors) as Success with null message', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelPickleScan',
              output: {
                exitCode: null,
                output: 'safetensors',
                globalImports: [],
                dangerousImports: [],
                status: 'skippedSafetensors',
                dangerousImportsFound: false,
                skipped: true,
                skipReason: 'safetensors-extension',
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.pickleScanResult).toBe(ScanResultCode.Success);
      expect(updateCall.data.pickleScanMessage).toBeNull();
    });

    it('forces pickleScan to Danger when dangerousImportsFound is true', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelPickleScan',
              output: {
                exitCode: null,
                status: 'dangerous',
                dangerousImportsFound: true,
                skipped: false,
                dangerousImports: ['os,system'],
                globalImports: [],
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.pickleScanResult).toBe(ScanResultCode.Danger);
      expect(updateCall.data.pickleScanMessage).toContain('Dangerous import detected');
    });

    it('maps pickleScan status "clean" to Success with examined imports message on a file no loader opens', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelPickleScan',
              output: {
                exitCode: null,
                status: 'clean',
                dangerousImportsFound: false,
                skipped: false,
                dangerousImports: [],
                globalImports: [],
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.pickleScanResult).toBe(ScanResultCode.Success);
      expect(updateCall.data.pickleScanMessage).toBe('No Pickle imports');
    });

    describe('a pickle scan that read nothing', () => {
      const UNREAD = 'The pickle scan could not read this file';
      async function scanPickle(
        file: { name: string; type: string },
        output: Record<string, unknown>
      ) {
        mockDbWrite.modelFile.findUnique.mockResolvedValue({
          id: 1,
          modelVersionId: 100,
          modelVersion: { modelId: 200 },
          ...file,
        });
        mockGetWorkflow.mockResolvedValue({
          data: {
            metadata: { fileId: 1 },
            steps: [{ $type: 'modelPickleScan', output: { dangerousImports: [], ...output } }],
          },
        });
        await processModelFileScanResult(
          makeReq({ workflowId: 'wf-unread', type: 'workflow', status: 'succeeded' })
        );
        const { data } = mockDbWrite.modelFile.update.mock.calls[0][0];
        return { result: data.pickleScanResult, message: data.pickleScanMessage };
      }
      const ckpt = { name: 'model.ckpt', type: 'Model' };
      const unknownFormat = { status: 'skipped', skipped: true, skipReason: 'unknown-format' };

      it.each([
        ['an unknown-format skip', ckpt, unknownFormat],
        ['a legacy unknown-format skip', ckpt, { skipped: true, skipReason: 'unknown-format' }],
        ['a skip status it does not know', ckpt, { status: 'skippedOther', skipped: true }],
        [
          'an unknown-format skip of a file named .zip',
          { name: 'x.zip', type: 'Model' },
          unknownFormat,
        ],
        ['a clean scan with no file count', ckpt, { status: 'clean' }],
        ['a legacy exit 0 that read zero files', ckpt, { exitCode: 0, output: 'Scanned files: 0' }],
        ['a text encoder', { name: 'te.bin', type: 'Text Encoder' }, unknownFormat],
      ])('does not clear a loadable weight on %s', async (_, file, output) => {
        expect(await scanPickle(file, output)).toEqual({
          result: ScanResultCode.Error,
          message: UNREAD,
        });
      });

      it.each([
        ['a parse error the step also calls skipped', { status: 'parseError', skipped: true }],
        ['a scanner error', { status: 'error' }],
      ])('stores %s as Error', async (_, output) => {
        expect(await scanPickle(ckpt, output)).toEqual({
          result: ScanResultCode.Error,
          message: UNREAD,
        });
      });

      it.each([
        ['a counted clean scan', ckpt, { status: 'clean', scannedFileCount: 1 }],
        ['a zip with no pickle members', { name: 'pack.zip', type: 'Model' }, { status: 'clean' }],
        ['a file no loader opens', { name: 'model.yaml', type: 'Config' }, unknownFormat],
        [
          'a format skip the scanner reports',
          { name: 'model.safetensors', type: 'Model' },
          { status: 'skippedSafetensors', skipped: true, skipReason: 'safetensors-resource-info' },
        ],
        [
          'a legacy format skip',
          { name: 'model.safetensors', type: 'Model' },
          { skipped: true, skipReason: 'safetensors-extension' },
        ],
      ])('clears %s', async (_, file, output) => {
        expect((await scanPickle(file, output)).result).toBe(ScanResultCode.Success);
      });

      it.each([
        ['by flag', { status: 'dangerousImportsFound', dangerousImportsFound: true }],
        ['in a scan that counted no files', { status: 'clean', dangerousImports: ['os,system'] }],
      ])('keeps Danger for dangerous imports found %s', async (_, output) => {
        expect((await scanPickle(ckpt, output)).result).toBe(ScanResultCode.Danger);
      });
    });

    describe('a scan-only rescan', () => {
      beforeEach(() => {
        mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 1 });
      });

      const stored = {
        id: 1,
        name: 'model.ckpt',
        type: 'Model',
        modelVersionId: 100,
        pickleScanResult: ScanResultCode.Success,
        virusScanResult: ScanResultCode.Success,
        hashes: [{ type: ModelHashType.SHA256, hash: SHA256_FIXTURE }],
        modelVersion: {
          status: 'Published',
          modelId: 200,
          baseModel: 'SDXL 1.0',
          model: { type: 'Checkpoint' },
        },
        url: 's3://k',
        sizeKB: 4096,
      };
      async function rescan(
        steps: unknown[],
        metadata: Record<string, unknown> = { op: 'scan-only-rescan' },
        file: Record<string, unknown> = stored
      ) {
        mockDbWrite.modelFile.findUnique.mockResolvedValue(file);
        mockGetWorkflow.mockResolvedValue({
          data: { metadata: { fileId: 1, ...metadata }, steps },
        });
        await processModelFileScanResult(
          makeReq({ workflowId: 'wf-scan-only', type: 'workflow', status: 'succeeded' })
        );
        return mockDbWrite.modelFile.updateMany.mock.calls[0]?.[0]?.data;
      }
      const pickle = (output: Record<string, unknown>) => ({ $type: 'modelPickleScan', output });
      const DANGER = pickle({ status: 'dangerousImportsFound', dangerousImportsFound: true });
      const CLAM_LIMITS = { $type: 'modelClamScan', output: { status: 'limitsExceeded' } };
      const HASH = { $type: 'modelHash', output: { sha256: SHA256_FIXTURE } };

      it('writes the pickle verdict and leaves the virus verdict as stored', async () => {
        const data = await rescan([CLAM_LIMITS, pickle({ status: 'clean' }), HASH]);

        expect(data).toMatchObject({ pickleScanResult: ScanResultCode.Error });
        expect(data).not.toHaveProperty('virusScanResult');
      });

      it('writes a virus Danger', async () => {
        const clam = { $type: 'modelClamScan', output: { status: 'infected', infected: true } };
        const data = await rescan([clam, pickle({ status: 'clean', scannedFileCount: 1 })]);

        expect(data).toMatchObject({ virusScanResult: ScanResultCode.Danger });
      });

      it('acts on nothing: no unpublish, hash rebuild or hash checks', async () => {
        expect(await rescan([DANGER, HASH])).toMatchObject({
          pickleScanResult: ScanResultCode.Danger,
        });
        expect(mockUnpublishModelById).not.toHaveBeenCalled();
        expect(mockDbWrite.modelFileHash.deleteMany).not.toHaveBeenCalled();
        expect(mockCheckDuplicateHashOnScan).not.toHaveBeenCalled();
        expect(findOfficialFileByHash).not.toHaveBeenCalled();
      });

      it('does not mark a file scanned while its virus verdict is still Pending', async () => {
        const pending = { ...stored, virusScanResult: ScanResultCode.Pending };
        const data = await rescan([CLAM_LIMITS, pickle({ status: 'clean' })], undefined, pending);

        expect(data).toMatchObject({ pickleScanResult: ScanResultCode.Error });
        expect(data).not.toHaveProperty('scannedAt');
        expect(data).not.toHaveProperty('virusScanResult');
        expect(data.rawScanResult).toMatchObject({ steps: expect.arrayContaining([CLAM_LIMITS]) });
      });

      it('marks a Pending file scanned when it writes a virus Danger', async () => {
        const pending = { ...stored, virusScanResult: ScanResultCode.Pending };
        const clam = { $type: 'modelClamScan', output: { status: 'infected', infected: true } };
        const data = await rescan([clam, pickle({ status: 'clean' })], undefined, pending);

        expect(data).toMatchObject({
          virusScanResult: ScanResultCode.Danger,
          scannedAt: expect.any(Date),
        });
      });

      it('marks a file scanned when its virus verdict is already settled', async () => {
        expect(await rescan([pickle({ status: 'clean' })])).toMatchObject({
          scannedAt: expect.any(Date),
        });
      });

      it('keeps the stored verdict on a result it cannot read', async () => {
        expect(await rescan([pickle({ status: 'somethingNew' })])).toBeUndefined();
      });

      it('writes nothing over a file an edit sent back to the scan since the submit', async () => {
        await rescan([pickle({ status: 'clean', scannedFileCount: 1 })]);

        expect(mockDbWrite.modelFile.updateMany.mock.calls[0][0].where).toMatchObject({
          pickleScanResult: ScanResultCode.Success,
        });
      });

      it('writes a virus Danger even when the pickle result cannot be read', async () => {
        const clam = { $type: 'modelClamScan', output: { status: 'infected', infected: true } };
        const data = await rescan([clam, pickle({ status: 'somethingNew' })]);

        expect(data).toMatchObject({ virusScanResult: ScanResultCode.Danger });
        expect(data).not.toHaveProperty('pickleScanResult');
        expect(data).not.toHaveProperty('rawScanResult');
      });

      it('refreshes caches and search when the verdict changes, and only then', async () => {
        mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 1 });
        await rescan([pickle({ status: 'clean', scannedFileCount: 1 })]);
        expect(mockResourceDataBust).not.toHaveBeenCalled();

        await rescan([pickle({ status: 'clean' })]);
        expect(mockResourceDataBust).toHaveBeenCalledTimes(1);
        expect(mockResourceDataBust).toHaveBeenCalledWith([100]);
        expect(mockDeleteFilesForModelVersionCache).toHaveBeenCalledWith(100);
        expect(mockModelsSearchIndexQueueUpdate).toHaveBeenCalledTimes(1);
      });

      it("refreshes the version's file-pinned AIRs when the file leaves generation", async () => {
        mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 1 });
        mockDbWrite.modelFile.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);

        await rescan([pickle({ status: 'clean' })]);

        expect(
          mockBustOrchestratorScannedFileCache.mock.calls.map(([f]) => f.fileId).sort()
        ).toEqual([1, 2]);
      });

      it("refreshes the version's caches but not its file-pinned AIRs when coverage stays", async () => {
        // A virus Error already keeps the file out of generation, so Success -> Error moves nothing.
        const excluded = { ...stored, virusScanResult: ScanResultCode.Error };

        await rescan([pickle({ status: 'clean' })], undefined, excluded);

        expect(mockResourceDataBust).toHaveBeenCalledWith([100]);
        expect(mockBustOrchestratorModelCache).toHaveBeenCalledTimes(1);
        expect(mockBustOrchestratorScannedFileCache).not.toHaveBeenCalled();
      });

      it('logs a Danger it found even when the verdict changed since the submit', async () => {
        mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 0 });

        await rescan([DANGER]);

        expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'scan-only-rescan', danger: true }),
          'webhooks'
        );
      });

      it('refreshes nothing when the verdict changed since the submit', async () => {
        mockDbWrite.modelFile.updateMany.mockResolvedValue({ count: 0 });

        await rescan([pickle({ status: 'clean' })]);

        expect(mockResourceDataBust).not.toHaveBeenCalled();
        expect(mockModelsSearchIndexQueueUpdate).not.toHaveBeenCalled();
      });

      it('runs the full path for a scan the rescan did not submit', async () => {
        await rescan([DANGER, HASH], {});

        expect(mockDbWrite.modelFileHash.deleteMany).toHaveBeenCalled();
      });
    });

    it('parses metadata JSON and stores it in headerData', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelParseMetadata',
              output: { metadata: JSON.stringify({ key: 'value', number: 42 }) },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.headerData).toEqual({ key: 'value', number: 42 });
    });

    it('parses ss_tag_frequency stringified JSON into an object when valid', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelParseMetadata',
              output: {
                metadata: JSON.stringify({
                  ss_tag_frequency: JSON.stringify({ tagA: 5, tagB: 3 }),
                  other: 'stuff',
                }),
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.headerData.ss_tag_frequency).toEqual({ tagA: 5, tagB: 3 });
      expect(updateCall.data.headerData.other).toBe('stuff');
    });

    it('leaves ss_tag_frequency as a string when its inner JSON parse fails', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelParseMetadata',
              output: {
                metadata: JSON.stringify({ ss_tag_frequency: 'not json' }),
              },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.headerData.ss_tag_frequency).toBe('not json');
    });

    it('silently skips headerData when the metadata payload is not valid JSON', async () => {
      mockGetWorkflow.mockResolvedValue({
        data: {
          metadata: { fileId: 1 },
          steps: [
            {
              $type: 'modelParseMetadata',
              output: { metadata: 'not-json{' },
            },
          ],
        },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-1', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.headerData).toBeUndefined();
    });

    it('persists a normalized rawScanResult envelope tagged with source=orchestrator', async () => {
      const steps = [{ $type: 'modelClamScan', output: { exitCode: 0, output: null } }];
      mockGetWorkflow.mockResolvedValue({
        data: { metadata: { fileId: 1 }, steps },
      });

      await processModelFileScanResult(
        makeReq({ workflowId: 'wf-abc', type: 'workflow', status: 'succeeded' })
      );

      const updateCall = mockDbWrite.modelFile.update.mock.calls[0][0];
      expect(updateCall.data.rawScanResult).toEqual({
        source: 'orchestrator',
        workflowId: 'wf-abc',
        steps,
      });
    });
  });

  describe('a maintenance rescan', () => {
    const URL = 's3://bucket/lora.safetensors';
    const EXPECTED = 'b'.repeat(64);
    const stored = {
      id: 1,
      name: 'lora.safetensors',
      type: 'Model',
      url: URL,
      modelVersionId: 100,
      virusScanResult: ScanResultCode.Success,
      pickleScanResult: ScanResultCode.Success,
      modelVersion: { modelId: 200, baseModel: 'SDXL 1.0', model: { type: 'LORA', userId: 42 } },
    };
    const marked = { op: 'maintenance-rescan', expectedUrl: URL, expectedSha256: EXPECTED };
    const clean = [
      { $type: 'modelClamScan', output: { status: 'clean' } },
      { $type: 'modelPickleScan', output: { status: 'skippedSafetensors' } },
    ];
    const hashed = (sha256?: string) => ({
      $type: 'modelHash',
      output: { ...(sha256 && { sha256 }), autoV2: 'new-auto-v2' },
    });

    async function deliver(
      steps: unknown[],
      metadata: Record<string, unknown> = marked,
      { status = 'succeeded', virusWritten = ScanResultCode.Success as ScanResultCode } = {}
    ) {
      mockDbWrite.modelFile.findUnique.mockResolvedValue(stored);
      mockDbWrite.modelFile.update.mockResolvedValue({
        virusScanResult: virusWritten,
        pickleScanResult: ScanResultCode.Success,
      });
      mockDbWrite.$transaction.mockResolvedValue([]);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([
        { type: ModelHashType.AutoV2, hash: 'old-auto-v2' },
      ]);
      mockDbWrite.modelVersion.findUnique.mockResolvedValue({
        id: 100,
        name: 'v1',
        status: 'Published',
        meta: {},
        modelId: 200,
        model: { id: 200, name: 'A LoRA', userId: 42 },
      });
      mockDbWrite.modelVersion.count.mockResolvedValue(0);
      mockSetNxKeepTtlWithEx.mockResolvedValue(true);
      mockGetWorkflow.mockResolvedValue({ data: { metadata: { fileId: 1, ...metadata }, steps } });
      await processModelFileScanResult({
        body: { workflowId: 'wf-maint', type: 'workflow', status },
      } as unknown as Parameters<typeof processModelFileScanResult>[0]);
    }
    const recorded = () =>
      redisMock.redis.set.mock.calls
        .filter(([key]) => String(key).includes('maintenance-result'))
        .map(([key, value]) => `${key}=${value}`);
    const expectNothingWritten = () => {
      expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
      expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
      expect(mockCreateNotification).not.toHaveBeenCalled();
    };

    it('writes verdicts and hashes over the expected bytes, and sends no hash-fix notice', async () => {
      await deliver([...clean, hashed(EXPECTED)]);

      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 1, url: URL } })
      );
      expect(mockDbWrite.modelFileHash.createMany).toHaveBeenCalled();
      expect(mockCreateNotification).not.toHaveBeenCalled();
      // The duplicate check can unpublish; a maintenance rescan leaves that to a moderator.
      expect(mockCheckDuplicateHashOnScan).not.toHaveBeenCalled();
      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=written']);
    });

    it('an unmarked scan of the same result still sends the hash-fix notice', async () => {
      await deliver([...clean, hashed(EXPECTED)], {});

      expect(mockCreateNotification).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'model-hash-fix', userId: 42 })
      );
      expect(mockCheckDuplicateHashOnScan).toHaveBeenCalled();
      expect(recorded()).toEqual([]);
    });

    it('drops the result whole when the file url changed since the submit', async () => {
      await deliver([...clean, hashed(EXPECTED)], { ...marked, expectedUrl: 's3://bucket/old' });

      expectNothingWritten();
      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=url-changed']);
    });

    it('drops the result whole when the scanned SHA256 is not the expected one', async () => {
      await deliver([...clean, hashed('c'.repeat(64))]);

      expectNothingWritten();
      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=mismatch']);
    });

    it('drops the result whole when the scan returned no SHA256', async () => {
      await deliver([...clean, hashed()]);

      expectNothingWritten();
      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=mismatch']);
    });

    it('compares the SHA256 without regard to case', async () => {
      await deliver([...clean, hashed(EXPECTED.toUpperCase())]);

      expect(mockDbWrite.modelFile.update).toHaveBeenCalled();
    });

    it('writes a Danger but leaves the version published for a moderator', async () => {
      const infected = { $type: 'modelClamScan', output: { status: 'infected', infected: true } };
      await deliver([infected, clean[1], hashed(EXPECTED)], marked, {
        virusWritten: ScanResultCode.Danger,
      });

      expect(mockDbWrite.modelFile.update.mock.calls[0][0].data).toMatchObject({
        virusScanResult: ScanResultCode.Danger,
      });
      expect(mockUnpublishModelById).not.toHaveBeenCalled();
      expect(mockUnpublishModelVersionById).not.toHaveBeenCalled();
      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=danger']);
    });

    it('records a minor flag the scan set, for the run summary', async () => {
      mockCheckMinorHashOnScan.mockResolvedValueOnce('flagged');
      await deliver([...clean, hashed(EXPECTED)]);

      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=written+minor']);
    });

    it('records a written Pending verdict apart from a clean one', async () => {
      const unknown = { $type: 'modelClamScan', output: { status: 'somethingNew' } };
      await deliver([unknown, clean[1], hashed(EXPECTED)], marked, {
        virusWritten: ScanResultCode.Pending,
      });

      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=pending']);
    });

    // --max-flagged counts an error; recorded as written, it would never stop the run.
    it('records a written Error verdict as an error', async () => {
      await deliver([...clean, hashed(EXPECTED)], marked, { virusWritten: ScanResultCode.Error });

      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=error']);
    });

    it('records a virus scan that came back unverified apart from a clean write', async () => {
      const limited = { $type: 'modelClamScan', output: { status: 'LimitsExceeded' } };
      await deliver([limited, clean[1], hashed(EXPECTED)]);

      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=not-reverified']);
    });

    it('records a POI flag the scan set, for the run summary', async () => {
      mockCheckPoiHashOnScan.mockResolvedValueOnce('flagged');
      await deliver([...clean, hashed(EXPECTED)]);

      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=written+poi']);
    });

    it('keeps the failed-workflow retry stamp and records the failure', async () => {
      await deliver([], marked, { status: 'failed' });

      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { scanRequestedAt: expect.any(Date) },
      });
      expect(recorded()).toEqual(['webhooks:model-file-scan:maintenance-result:1=failed']);
    });
  });

  describe('storedScanClearedPastSizeLimit', () => {
    // Stored steps in the shape the scan workflow writes.
    const clam = (output: Record<string, unknown> = {}) => ({
      name: 'clamScan',
      $type: 'modelClamScan',
      status: 'succeeded',
      output: {
        status: 'limitsExceeded',
        infected: false,
        output:
          '/scratch/resources/urn:air:sdxl:checkpoint:civitai:100@200+300.safetensors: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n----------- SCAN SUMMARY -----------\nKnown viruses: 3628211\nEngine version: 1.4.6\nScanned directories: 0\nScanned files: 1\nInfected files: 1\nData scanned: 0.00 MB\nData read: 4096.00 MB (ratio 0.00:1)\nTime: 15.351 sec ...',
        ...output,
      },
    });
    const pickle = (output: Record<string, unknown> = {}) => ({
      name: 'pickleScan',
      $type: 'modelPickleScan',
      status: 'succeeded',
      output: {
        output: 'safetensors-magic',
        status: 'skippedSafetensors',
        skipped: true,
        skipReason: 'safetensors-magic',
        globalImports: [],
        dangerousImports: [],
        dangerousImportsFound: false,
        ...output,
      },
    });
    const stored = (...steps: unknown[]) => ({ source: 'orchestrator', workflowId: 'wf', steps });

    it('clears the stored scan of a file skipped only for its size', () => {
      expect(storedScanClearedPastSizeLimit(stored(clam(), pickle()))).toBe(true);
    });

    const gguf = () => pickle({ output: null, status: 'skippedGguf', skipReason: 'gguf-magic' });
    const hash = (sha256: string) => ({
      $type: 'modelHash',
      status: 'succeeded',
      output: { sha256 },
    });

    it('clears the stored scan of a hashed GGUF skipped only for its size', () => {
      expect(storedScanClearedPastSizeLimit(stored(clam(), gguf(), hash(SHA256_FIXTURE)))).toBe(
        true
      );
    });

    it.each([
      ['no hash step', stored(clam(), gguf())],
      ['an empty sha256', stored(clam(), gguf(), hash(''))],
    ])('does not clear a stored GGUF with %s', (_, raw) => {
      expect(storedScanClearedPastSizeLimit(raw)).toBe(false);
    });

    it.each([
      [
        'a MaxScanTime alert',
        stored(
          clam({ output: '/m/a.safetensors: Heuristics.Limits.Exceeded.MaxScanTime FOUND\n' }),
          pickle()
        ),
      ],
      [
        'a second alert beside MaxFileSize',
        stored(
          clam({
            output:
              '/m/a.safetensors: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n/m/a.safetensors: Win.Test.EICAR_HDB-1 FOUND\n',
          }),
          pickle()
        ),
      ],
      ['an infected scan', stored(clam({ infected: true }), pickle())],
      ['a dangerous pickle', stored(clam(), pickle({ dangerousImportsFound: true }))],
      ['no pickle step', stored(clam())],
      ['no clam step', stored(pickle())],
      ['steps that are not a list', { steps: { 0: clam() } }],
      ['no stored result', null],
    ])('does not clear %s', (_, raw) => {
      expect(storedScanClearedPastSizeLimit(raw)).toBe(false);
    });
  });

  // ==========================================================================
  // rescanModel — orchestrator dispatch. Covers the soft-deleted edge and
  // submission-failure handling.
  // ==========================================================================
  describe('rescanModel', () => {
    beforeEach(() => {
      mockDbRead.modelFile.findMany.mockReset().mockResolvedValue([]);
      mockDbWrite.modelFile.updateMany.mockReset().mockResolvedValue({ count: 0 });
      mockCreateModelFileScanRequest.mockReset();
    });

    it('returns { sent: 0, failed: 0 } when the model has no files', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([]);

      const result = await rescanModel({ id: 1 });

      expect(result).toEqual({ sent: 0, failed: 0 });
      expect(mockCreateModelFileScanRequest).not.toHaveBeenCalled();
    });

    it('queries with the orchestrator-shaped select (includes modelVersion + model)', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([]);

      await rescanModel({ id: 1 });

      const findManyArgs = mockDbRead.modelFile.findMany.mock.calls[0][0];
      expect(findManyArgs.select).toMatchObject({
        id: true,
        url: true,
        modelVersion: expect.objectContaining({
          select: expect.objectContaining({
            baseModel: true,
            model: expect.any(Object),
          }),
        }),
      });
    });

    it('routes every file through createModelFileScanRequest', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([
        {
          id: 1,
          url: 's3://k1',
          modelVersion: {
            id: 10,
            baseModel: 'SD 1.5',
            model: { id: 100, type: 'Checkpoint' },
          },
        },
        {
          id: 2,
          url: 's3://k2',
          modelVersion: { id: 20, baseModel: 'SDXL', model: { id: 200, type: 'LORA' } },
        },
      ]);
      mockCreateModelFileScanRequest.mockResolvedValue(undefined);

      const result = await rescanModel({ id: 999 });

      expect(mockCreateModelFileScanRequest).toHaveBeenCalledTimes(2);
      expect(mockCreateModelFileScanRequest).toHaveBeenCalledWith({
        fileId: 1,
        modelVersionId: 10,
        modelId: 100,
        modelType: 'Checkpoint',
        baseModel: 'SD 1.5',
        url: 's3://k1',
        priority: 'normal',
      });
      expect(result).toEqual({ sent: 2, failed: 0 });
    });

    it('sends a Training Data zip to its own scan, never the AIR scan', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([
        {
          id: 3,
          url: 's3://data.zip',
          type: 'Training Data',
          sizeKB: 2048,
          modelVersion: { id: 30, baseModel: 'SDXL', model: { id: 300, type: 'LORA' } },
        },
      ]);
      mockSubmitTrainingDataScanSafe.mockReset().mockResolvedValue(true);

      const result = await rescanModel({ id: 300 });

      expect(mockCreateModelFileScanRequest).not.toHaveBeenCalled();
      expect(mockSubmitTrainingDataScanSafe).toHaveBeenCalledWith(
        { fileId: 3, modelVersionId: 30, url: 's3://data.zip' },
        'rescan-model'
      );
      expect(result).toEqual({ sent: 1, failed: 0 });
    });

    it('sends no scan for a Training Studio placeholder, which has no zip yet', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([
        {
          id: 3,
          url: 'https://orch.example/v2/consumer/blobs/E.safetensors',
          type: 'Training Data',
          sizeKB: 0,
          modelVersion: { id: 30, baseModel: 'SDXL', model: { id: 300, type: 'LORA' } },
        },
      ]);
      mockSubmitTrainingDataScanSafe.mockReset();

      await rescanModel({ id: 300 });

      expect(mockSubmitTrainingDataScanSafe).not.toHaveBeenCalled();
      expect(mockCreateModelFileScanRequest).not.toHaveBeenCalled();
    });

    it('counts a Training Data zip whose scan could not be submitted as failed', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([
        {
          id: 3,
          url: 's3://data.zip',
          type: 'Training Data',
          sizeKB: 2048,
          modelVersion: { id: 30, baseModel: 'SDXL', model: { id: 300, type: 'LORA' } },
        },
      ]);
      mockSubmitTrainingDataScanSafe.mockReset().mockResolvedValue(false);

      expect(await rescanModel({ id: 300 })).toEqual({ sent: 0, failed: 1 });
    });

    it('skips files with a null modelVersion (orphaned/soft-deleted) without crashing', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([
        { id: 1, url: 's3://k1', modelVersion: null },
        {
          id: 2,
          url: 's3://k2',
          modelVersion: { id: 20, baseModel: 'SDXL', model: { id: 200, type: 'LORA' } },
        },
      ]);
      mockCreateModelFileScanRequest.mockResolvedValue(undefined);

      const result = await rescanModel({ id: 1 });

      expect(mockCreateModelFileScanRequest).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ sent: 1, failed: 1 });
    });

    it('counts createModelFileScanRequest throws as failures, not crashes', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([
        {
          id: 1,
          url: 's3://k1',
          modelVersion: {
            id: 10,
            baseModel: 'SD 1.5',
            model: { id: 100, type: 'Checkpoint' },
          },
        },
        {
          id: 2,
          url: 's3://k2',
          modelVersion: { id: 20, baseModel: 'SDXL', model: { id: 200, type: 'LORA' } },
        },
      ]);
      mockCreateModelFileScanRequest
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('orchestrator down'));

      const result = await rescanModel({ id: 1 });

      expect(result).toEqual({ sent: 1, failed: 1 });
    });

    it('marks scanRequestedAt=now only for files that were sent', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([
        {
          id: 1,
          url: 's3://k1',
          modelVersion: {
            id: 10,
            baseModel: 'SD 1.5',
            model: { id: 100, type: 'Checkpoint' },
          },
        },
        { id: 2, url: 's3://k2', modelVersion: null }, // skipped
      ]);
      mockCreateModelFileScanRequest.mockResolvedValue(undefined);

      await rescanModel({ id: 1 });

      expect(mockDbWrite.modelFile.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1] } },
        data: { scanRequestedAt: expect.any(Date) },
      });
    });

    it('does NOT call updateMany when no files were sent', async () => {
      mockDbRead.modelFile.findMany.mockResolvedValue([
        { id: 1, url: 's3://k1', modelVersion: null },
      ]);

      await rescanModel({ id: 1 });

      expect(mockDbWrite.modelFile.updateMany).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // unpublishBlockedModel — used by retroactive-hash-blocking and (when D2 is
  // re-enabled) by applyScanOutcome itself.
  // ==========================================================================
  describe('unpublishBlockedModel', () => {
    beforeEach(() => {
      mockDbWrite.modelVersion.findUnique.mockReset().mockResolvedValue(null);
      mockUnpublishModelById.mockReset().mockResolvedValue({});
    });

    it('no-ops silently when the modelVersion is missing', async () => {
      mockDbWrite.modelVersion.findUnique.mockResolvedValue(null);

      await unpublishBlockedModel(999);

      expect(mockUnpublishModelById).not.toHaveBeenCalled();
    });

    it('no-ops when the version exists but its model is missing (defensive)', async () => {
      mockDbWrite.modelVersion.findUnique.mockResolvedValue({ id: 1, model: null });

      await unpublishBlockedModel(1);

      expect(mockUnpublishModelById).not.toHaveBeenCalled();
    });

    it('unpublishes the parent model with reason="duplicate" via system user (-1)', async () => {
      mockDbWrite.modelVersion.findUnique.mockResolvedValue({
        id: 50,
        model: { id: 500, meta: { someExisting: 'meta' } },
      });

      await unpublishBlockedModel(50);

      expect(mockUnpublishModelById).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 500,
          reason: 'duplicate',
          userId: -1,
          isModerator: true,
          customMessage: expect.stringContaining('blocked hash'),
        })
      );
    });
  });

  // ==========================================================================
  // applyScanOutcome — post-scan official-match dedup safety net
  // ==========================================================================
  describe('applyScanOutcome — official-match dedup', () => {
    const OFFICIAL = constants.system.officialUserId;

    it('converts a matching non-official upload to a pointer and deletes the row', async () => {
      // file owned by a normal user, a VAE
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 500,
        type: 'VAE',
        modelVersionId: 10,
        modelVersion: { modelId: 1, model: { userId: 999 } },
      });
      vi.mocked(findOfficialFileByHash).mockResolvedValue({
        versionId: 42,
        fileId: 900,
        modelId: 7,
        modelName: 'Boogu VAE',
        versionName: 'v1',
        fileName: 'boogu.vae.safetensors',
        sizeKB: 300_000,
        componentType: 'VAE',
      });

      await applyScanOutcome({
        fileId: 500,
        hashes: { SHA256: 'abc' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(addLinkedComponent).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 10,
          targetVersionId: 42,
          targetFileId: 900,
          replaceFileId: 500,
          componentType: 'VAE',
          userId: OFFICIAL,
          isModerator: true,
          housekeeping: true,
        })
      );
    });

    it('🔴 leaves a file on a weights-locked version alone', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 504,
        type: 'VAE',
        modelVersionId: 14,
        modelVersion: { modelId: 5, flags: ModelVersionFlag.WeightsLocked, model: { userId: 999 } },
      });
      vi.mocked(findOfficialFileByHash).mockResolvedValue({
        versionId: 42,
        fileId: 900,
        modelId: 7,
        modelName: 'Boogu VAE',
        versionName: 'v1',
        fileName: 'boogu.vae.safetensors',
        sizeKB: 300_000,
        componentType: 'VAE',
      });

      await applyScanOutcome({
        fileId: 504,
        hashes: { SHA256: 'abc' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(addLinkedComponent).not.toHaveBeenCalled();
    });

    it('does nothing when the uploader IS official', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 501,
        type: 'VAE',
        modelVersionId: 11,
        modelVersion: { modelId: 2, model: { userId: OFFICIAL } },
      });
      await applyScanOutcome({
        fileId: 501,
        hashes: { SHA256: 'abc' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });
      expect(findOfficialFileByHash).not.toHaveBeenCalled();
      expect(addLinkedComponent).not.toHaveBeenCalled();
    });

    it('skips a primary-typed (main-section) file — cannot delete primary weights', async () => {
      // addLinkedComponent refuses to delete a Model-typed file, so the post-scan
      // dedup never attempts it; the client prevents that case before upload.
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 503,
        type: 'Model',
        modelVersionId: 13,
        modelVersion: { modelId: 4, model: { userId: 999 } },
      });
      await applyScanOutcome({
        fileId: 503,
        hashes: { SHA256: 'abc' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });
      expect(findOfficialFileByHash).not.toHaveBeenCalled();
      expect(addLinkedComponent).not.toHaveBeenCalled();
    });

    it('never throws out of scan finalization when dedup fails', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 502,
        type: 'VAE',
        modelVersionId: 12,
        modelVersion: { modelId: 3, model: { userId: 999 } },
      });
      vi.mocked(findOfficialFileByHash).mockRejectedValue(new Error('boom'));
      await expect(
        applyScanOutcome({
          fileId: 502,
          hashes: { SHA256: 'abc' },
          virusScan: { result: ScanResultCode.Success, message: null },
        })
      ).resolves.toBeUndefined();
      // prove the error path was actually entered (not skipped) before it was swallowed
      expect(findOfficialFileByHash).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // applyScanOutcome — minor-hash-detection wiring
  // ==========================================================================
  describe('applyScanOutcome — duplicate-hash wiring', () => {
    const scannedFile = {
      id: 710,
      type: 'Model',
      sizeKB: 150_000,
      modelVersionId: 40,
      modelVersion: {
        modelId: 65,
        model: { userId: 790, status: 'Draft', meta: { showcaseCollectionId: 1 } },
      },
    };

    it('passes the scanned file, its owner and the previous SHA256 to the duplicate check', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue(scannedFile);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([
        { type: 'SHA256', hash: 'OLDHASH' },
        { type: 'AutoV2', hash: 'AV2' },
      ]);
      mockDbWrite.$transaction.mockResolvedValue([]);

      await applyScanOutcome({
        fileId: 710,
        hashes: { SHA256: 'NEWHASH' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockCheckDuplicateHashOnScan).toHaveBeenCalledExactlyOnceWith({
        fileId: 710,
        fileType: 'Model',
        sizeKB: 150_000,
        sha256: 'NEWHASH',
        previousSha256: 'OLDHASH',
        modelId: 65,
        ownerId: 790,
        modelStatus: 'Draft',
      });
    });

    // A failed lookup must not fail the webhook: its dedupe key is already taken, so a 500 would
    // drop the redelivery and the scan results with it.
    it('still applies the rest of the outcome when the duplicate check throws', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue(scannedFile);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);
      mockDbWrite.$transaction.mockResolvedValue([]);
      mockCheckDuplicateHashOnScan.mockRejectedValueOnce(new Error('db down'));

      await expect(
        applyScanOutcome({
          fileId: 710,
          hashes: { SHA256: 'NEWHASH' },
          virusScan: { result: ScanResultCode.Success, message: null },
        })
      ).resolves.toBeUndefined();

      expect(mockCheckDuplicateHashOnScan).toHaveBeenCalledTimes(1);
      expect(mockDeleteFilesForModelVersionCache).toHaveBeenCalledWith(40);
    });

    it('does not run without a SHA256', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue(scannedFile);
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);
      mockDbWrite.$transaction.mockResolvedValue([]);

      await applyScanOutcome({
        fileId: 710,
        hashes: { AutoV2: 'AV2' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockCheckDuplicateHashOnScan).not.toHaveBeenCalled();
    });
  });

  describe('applyScanOutcome — minor-hash wiring', () => {
    it('calls checkMinorHashOnScan with the fileId/modelId/userId/sha256 derived from the scanned file', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 700,
        type: 'Model',
        modelVersionId: 30,
        modelVersion: { modelId: 55, model: { userId: 777 } },
      });
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);
      mockDbWrite.$transaction.mockResolvedValue([]);

      await applyScanOutcome({
        fileId: 700,
        hashes: { SHA256: 'deadbeef' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockCheckMinorHashOnScan).toHaveBeenCalledWith({
        // the scanned file, not just its model: the clear stamp is time-scoped
        // against this file's createdAt
        fileId: 700,
        modelId: 55,
        userId: 777,
        sha256: 'deadbeef',
      });
    });

    // The kill switch has to hold on the scan path specifically: this is the
    // only auto-flag that fires on live uploads, so if it keeps running after
    // the flag is off, throwing the switch does nothing where it matters most.
    it('does not call checkMinorHashOnScan when the kill switch is off', async () => {
      mockIsFlipt.mockResolvedValue(false);
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 703,
        type: 'Model',
        modelVersionId: 33,
        modelVersion: { modelId: 58, model: { userId: 780 } },
      });
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);
      mockDbWrite.$transaction.mockResolvedValue([]);

      await applyScanOutcome({
        fileId: 703,
        hashes: { SHA256: 'deadbeef' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockCheckMinorHashOnScan).not.toHaveBeenCalled();
      // the rest of the scan outcome must still be applied
      expect(mockDbWrite.modelFile.update).toHaveBeenCalled();
    });

    it('does not call checkMinorHashOnScan for a non-Model file type', async () => {
      // The sweep and the review queue both only cover MINOR_HASH_FILE_TYPE, so a
      // match here would auto-flag off-sweep or queue somewhere unreachable. Every
      // other test in this block mocks type: 'Model', which hid the gap.
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 702,
        type: 'Training Data',
        modelVersionId: 32,
        modelVersion: { modelId: 57, model: { userId: 779 } },
      });
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);
      mockDbWrite.$transaction.mockResolvedValue([]);

      await applyScanOutcome({
        fileId: 702,
        hashes: { SHA256: 'deadbeef' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockCheckMinorHashOnScan).not.toHaveBeenCalled();
    });

    it('does not call checkMinorHashOnScan when the outcome carries no hashes', async () => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 701,
        type: 'Model',
        modelVersionId: 31,
        modelVersion: { modelId: 56, model: { userId: 778 } },
      });

      await applyScanOutcome({
        fileId: 701,
        virusScan: { result: ScanResultCode.Success, message: null },
      });

      expect(mockCheckMinorHashOnScan).not.toHaveBeenCalled();
    });
  });

  describe('applyScanOutcome — real-person hash wiring', () => {
    const scanModelFile = async (type = 'Model') => {
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 720,
        type,
        modelVersionId: 40,
        modelVersion: { modelId: 65, model: { userId: 790 } },
      });
      mockDbWrite.modelFileHash.findMany.mockResolvedValue([]);
      mockDbWrite.$transaction.mockResolvedValue([]);
      await applyScanOutcome({
        fileId: 720,
        hashes: { SHA256: 'deadbeef' },
        virusScan: { result: ScanResultCode.Success, message: null },
      });
    };

    it('checks a scanned weights file while its own switch is on', async () => {
      await scanModelFile();
      expect(mockCheckPoiHashOnScan).toHaveBeenCalledWith({
        fileId: 720,
        modelId: 65,
        userId: 790,
        sha256: 'deadbeef',
      });
    });

    // Its own switch: throwing it must stop the real-person path without touching the minor one.
    it('does not run when its switch is off, even with the minor switch on', async () => {
      mockIsFlipt.mockImplementation(async (flag: string) => flag !== 'poi-hash-auto-flag');
      await scanModelFile();
      expect(mockCheckPoiHashOnScan).not.toHaveBeenCalled();
      expect(mockCheckMinorHashOnScan).toHaveBeenCalled();
    });

    it('does not run for a non-weights file', async () => {
      await scanModelFile('Training Data');
      expect(mockCheckPoiHashOnScan).not.toHaveBeenCalled();
    });
  });

  describe('SSHS_12 — the trainer hash from the safetensors header', () => {
    // The real values from ClickUp 868kxvagd, model version 3120690. The 12-char form A1111/Forge
    // write into image metadata is '0x7875fed548': the 0x occupies two of the twelve characters.
    const SSHS_PREFIXED = '0x7875fed54803c0f6f23ec0b1e3ddc681f0bae3167dffef482054a68dfd5b172c';
    const SSHS_PLAIN = '7f6de38cf1daa16be4caac096b158c7e92333a9523099418de028a2e60a4d95c';

    it('keeps the 0x prefix, because that is what the generator writes', () => {
      // 🔴 Stripping it is the fix that does NOT work: measured on prod, of 3,109 prefixed files
      // exactly 1 matched AutoV3 after the prefix was removed. The prefix is not the defect.
      expect(deriveSshsHash({ sshs_model_hash: SSHS_PREFIXED })).toBe('0x7875fed548');
    });

    it('ignores a header without the key, and a non-string or too-short value', () => {
      expect(deriveSshsHash({ ss_v2: 'False' })).toBeUndefined();
      expect(deriveSshsHash({ sshs_model_hash: 42 })).toBeUndefined();
      expect(deriveSshsHash({ sshs_model_hash: '0xabc' })).toBeUndefined();
      expect(deriveSshsHash(undefined)).toBeUndefined();
      expect(deriveSshsHash(null)).toBeUndefined();
      expect(deriveSshsHash('not an object')).toBeUndefined();
    });

    it('is added by normalizeScanHashes when no sibling row already carries the value', () => {
      const out = normalizeScanHashes(
        { SHA256: SHA256_FIXTURE, AutoV3: AUTOV3_FIXTURE },
        { sshs_model_hash: SSHS_PREFIXED }
      );

      expect(out.SSHS_12).toBe('0x7875fed548');
    });

    it('🔴 is NOT added when AutoV3 already carries it — the ~98% case', () => {
      // sshs_model_hash equals the addnet-safetensors hash for most files, so storing it again
      // would add a row per file and match nothing AutoV3 does not already match. This is the
      // whole reason the backfill is ~15k rows and not ~622k.
      const out = normalizeScanHashes(
        { SHA256: SHA256_FIXTURE, AutoV3: SSHS_PLAIN },
        { sshs_model_hash: SSHS_PLAIN }
      );

      expect(out.SSHS_12).toBeUndefined();
      expect(out.AutoV3).toBe(SSHS_PLAIN.slice(0, 12));
    });

    it('survives a hash-only rescan by falling back to the stored headerData', async () => {
      // 🔴 The rebuild is deleteMany({ fileId }) + createMany, so a rescan carrying no headerData
      // would drop the row entirely. Reverting the ?? fallback fails HERE and nowhere else.
      mockDbWrite.modelFile.findUnique.mockResolvedValue({
        id: 1,
        type: 'Model',
        modelVersionId: 10,
        headerData: { sshs_model_hash: SSHS_PREFIXED },
        modelVersion: { modelId: 100, model: { userId: 5 } },
      });

      await applyScanOutcome({
        fileId: 1,
        hashes: { SHA256: SHA256_FIXTURE, AutoV3: AUTOV3_FIXTURE },
      });

      expect(hashRowsWritten()).toContain('1:SSHS_12=0x7875fed548');
    });
  });
});
