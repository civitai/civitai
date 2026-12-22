import type * as DeliveryWorker from '~/utils/delivery-worker';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as LoggingClient from '~/server/logging/client';

const {
  mockDbWrite,
  mockSubmitWorkflow,
  mockLogToAxiom,
  mockStringifyAIR,
  mockResolveDownloadUrl,
  mockIsProd,
  mockIsFlipt,
  mockInvokeVideoMetadata,
} = vi.hoisted(() => ({
  mockDbWrite: {
    modelFile: { update: vi.fn() },
    modelFileHash: { upsert: vi.fn() },
    image: { findUnique: vi.fn() },
  },
  mockSubmitWorkflow: vi.fn(),
  mockLogToAxiom: vi.fn(),
  mockStringifyAIR: vi.fn().mockReturnValue('urn:air:sd1:checkpoint:civitai:100@10'),
  // Pre-flight resolver. Default success so the existing happy-path tests
  // don't regress; failure-path tests reset to mockRejectedValue.
  mockResolveDownloadUrl: vi.fn().mockResolvedValue({ url: 'https://cdn.example/file' }),
  mockIsProd: { value: true },
  mockIsFlipt: vi.fn(),
  mockInvokeVideoMetadata: vi.fn(),
}));

vi.mock('~/server/db/client', () => ({ dbWrite: mockDbWrite }));

vi.mock('@civitai/orchestration-client', () => ({
  submitWorkflow: mockSubmitWorkflow,
  invokeVideoMetadataStepTemplate: mockInvokeVideoMetadata,
  // surface enums consumed at module-load time
  WorkflowStatus: {},
  TimeSpan: { fromDays: vi.fn(), fromHours: vi.fn() },
}));

vi.mock('~/server/services/orchestrator/client', () => ({
  internalOrchestratorClient: {},
}));

// Spread the original: `safeError` is real, pure serialization logic the submit-failure
// log depends on, and a hand-listed factory silently dropped it.
vi.mock('~/server/logging/client', async (importOriginal) => ({
  ...(await importOriginal<typeof LoggingClient>()),
  logToAxiom: mockLogToAxiom,
}));

vi.mock('~/shared/utils/air', () => ({ stringifyAIR: mockStringifyAIR }));

// Spread the REAL module and override only `resolveDownloadUrl`. A wholesale
// one-key mock would (a) go stale the moment the module gains an export — it
// already did, when `isDefiniteNotFound` was added — and (b) make the not-found
// vs transient classification a property of the fake instead of the code under
// test. The error classes and the classifier here are the real ones.
vi.mock('~/utils/delivery-worker', async (importOriginal) => {
  const actual = await importOriginal<typeof DeliveryWorker>();
  return {
    ...actual,
    resolveDownloadUrl: mockResolveDownloadUrl,
  };
});

// Use a getter so tests can flip isProd between cases.
vi.mock('~/env/other', () => ({
  get isProd() {
    return mockIsProd.value;
  },
}));

vi.mock('~/env/server', () => ({
  env: {
    ORCHESTRATOR_ACCESS_TOKEN: 'token',
    NEXTAUTH_URL: 'https://civitai.test',
    WEBHOOK_TOKEN: 'wh-token',
    // Required because the delivery-worker mock above spreads the REAL module,
    // which transitively imports s3-utils — and s3-utils does `new URL(...)` on
    // these at module load. Without them the whole suite fails to import
    // (vitest reports `1 failed` and `Tests no tests` — loud, but the TEST count
    // is zero, so read the count and not just the pass/fail line).
    S3_UPLOAD_ENDPOINT: 'https://abcd1234.r2.cloudflarestorage.com',
    S3_UPLOAD_B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
    DELIVERY_WORKER_ENDPOINT: 'https://delivery.example.com/',
    DELIVERY_WORKER_TOKEN: 'tok',
    STORAGE_RESOLVER_ENDPOINT: '',
    LOGGING: [],
  },
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: mockIsFlipt,
}));

// orchestrator.service.ts pulls in edge-url which validates
// NEXT_PUBLIC_* env vars at import-time. Stub it to keep tests hermetic.
vi.mock('~/client-utils/edge-url', () => ({
  getEdgeUrl: (url: string) => url,
}));

import {
  createImageIngestionRequest,
  createModelFileScanRequest,
  ModelFileScanSubmissionError,
  videoFrameSampling,
} from '~/server/services/orchestrator/orchestrator.service';
import { DeliveryWorkerError, StorageResolverError } from '~/utils/delivery-worker';
import { constants } from '~/server/common/constants';
import {
  classifyImageScanFailure,
  ImageScanFailureClass,
} from '~/server/services/image-scan-failure';

const baseInput = {
  fileId: 1,
  modelVersionId: 10,
  modelId: 100,
  modelType: 'Checkpoint' as const,
  baseModel: 'SD 1.5',
  url: 's3://bucket/key.safetensors',
};

beforeEach(() => {
  mockDbWrite.modelFile.update.mockReset().mockResolvedValue({});
  mockDbWrite.modelFileHash.upsert.mockReset().mockResolvedValue({});
  mockSubmitWorkflow.mockReset();
  mockLogToAxiom.mockReset();
  mockStringifyAIR.mockClear();
  // Reset to success default — failure-path tests opt into mockRejectedValue
  mockResolveDownloadUrl.mockReset().mockResolvedValue({ url: 'https://cdn.example/file' });
  mockIsProd.value = true; // default: prod
  // Avoid burning the real 60s sleep inside the pre-flight retry path. Tests
  // that hit the not-found path can spy on this to assert the wait happened.
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createModelFileScanRequest', () => {
  describe('dev fake-success skip path', () => {
    it('fakes success when !isProd AND no ORCHESTRATOR_ACCESS_TOKEN', async () => {
      mockIsProd.value = false;
      vi.resetModules();
      vi.doMock('~/env/server', () => ({
        env: {
          LOGGING: [],
          ORCHESTRATOR_ACCESS_TOKEN: undefined,
          NEXTAUTH_URL: 'https://civitai.test',
          WEBHOOK_TOKEN: 'wh-token',
        },
      }));
      const { createModelFileScanRequest: fn } = await import(
        '~/server/services/orchestrator/orchestrator.service'
      );

      await fn(baseInput);

      // Marks the file as fully scanned + creates a placeholder SHA256 hash
      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: expect.objectContaining({
          scanRequestedAt: expect.any(Date),
          scannedAt: expect.any(Date),
          virusScanResult: 'Success',
          pickleScanResult: 'Success',
        }),
      });
      expect(mockDbWrite.modelFileHash.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { fileId_type: { fileId: 1, type: 'SHA256' } },
        })
      );
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('does NOT take the dev-skip path when isProd is true even without a token', async () => {
      mockIsProd.value = true;
      vi.resetModules();
      vi.doMock('~/env/server', () => ({
        env: {
          LOGGING: [],
          ORCHESTRATOR_ACCESS_TOKEN: undefined,
          NEXTAUTH_URL: 'https://civitai.test',
          WEBHOOK_TOKEN: 'wh-token',
        },
      }));
      const { createModelFileScanRequest: fn } = await import(
        '~/server/services/orchestrator/orchestrator.service'
      );
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await fn(baseInput);

      // Real submission attempted, NO placeholder hash created
      expect(mockSubmitWorkflow).toHaveBeenCalled();
      expect(mockDbWrite.modelFileHash.upsert).not.toHaveBeenCalled();
    });

    it('does NOT take the dev-skip path when token is present even in non-prod', async () => {
      mockIsProd.value = false;
      vi.resetModules();
      vi.doMock('~/env/server', () => ({
        env: {
          LOGGING: [],
          ORCHESTRATOR_ACCESS_TOKEN: 'present',
          NEXTAUTH_URL: 'https://civitai.test',
          WEBHOOK_TOKEN: 'wh-token',
        },
      }));
      const { createModelFileScanRequest: fn } = await import(
        '~/server/services/orchestrator/orchestrator.service'
      );
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await fn(baseInput);

      expect(mockSubmitWorkflow).toHaveBeenCalled();
      expect(mockDbWrite.modelFileHash.upsert).not.toHaveBeenCalled();
    });
  });

  describe('real submission path', () => {
    it('builds the workflow with all 4 scan steps using the same AIR string', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await createModelFileScanRequest(baseInput);

      expect(mockStringifyAIR).toHaveBeenCalledWith({
        baseModel: 'SD 1.5',
        type: 'Checkpoint',
        modelId: 100,
        id: 10,
        fileId: 1,
      });
      const submitCall = mockSubmitWorkflow.mock.calls[0][0];
      const stepTypes = submitCall.body.steps.map((s: { $type: string }) => s.$type);
      expect(stepTypes).toEqual([
        'modelClamScan',
        'modelPickleScan',
        'modelHash',
        'modelParseMetadata',
      ]);
      // All steps share the same AIR
      for (const step of submitCall.body.steps) {
        expect(step.input.model).toBe('urn:air:sd1:checkpoint:civitai:100@10');
      }
    });

    it('threads fileId + modelVersionId through workflow.metadata for callback resolution', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await createModelFileScanRequest(baseInput);

      const submitCall = mockSubmitWorkflow.mock.calls[0][0];
      expect(submitCall.body.metadata).toEqual({ fileId: 1, modelVersionId: 10 });
    });

    it('carries a scan-only marker in workflow.metadata when the rescan asks for one', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await createModelFileScanRequest({ ...baseInput, op: 'scan-only-rescan' });

      const submitCall = mockSubmitWorkflow.mock.calls[0][0];
      expect(submitCall.body.metadata).toEqual({
        fileId: 1,
        modelVersionId: 10,
        op: 'scan-only-rescan',
      });
    });

    // The result side drops a maintenance rescan whose metadata lacks these, so a drift here drops every result.
    it('carries the url and expected SHA256 a maintenance rescan is checked against', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });
      const expectedSha256 = 'a'.repeat(64);

      await createModelFileScanRequest({ ...baseInput, op: 'maintenance-rescan', expectedSha256 });

      const submitCall = mockSubmitWorkflow.mock.calls[0][0];
      expect(submitCall.body.metadata).toEqual({
        fileId: 1,
        modelVersionId: 10,
        op: 'maintenance-rescan',
        expectedUrl: baseInput.url,
        expectedSha256,
      });
    });

    it('refuses a maintenance rescan with no expected SHA256 before submitting', async () => {
      await expect(
        createModelFileScanRequest({ ...baseInput, op: 'maintenance-rescan' })
      ).rejects.toThrow('expected SHA256');
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('registers a callback to /api/webhooks/model-file-scan-result', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await createModelFileScanRequest(baseInput);

      const submitCall = mockSubmitWorkflow.mock.calls[0][0];
      expect(submitCall.body.callbacks[0].url).toContain('/api/webhooks/model-file-scan-result');
      expect(submitCall.body.callbacks[0].url).toContain('token=wh-token');
      expect(submitCall.body.callbacks[0].type).toEqual([
        'workflow:succeeded',
        'workflow:failed',
        'workflow:expired',
        'workflow:canceled',
      ]);
    });

    it('respects the priority parameter', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await createModelFileScanRequest({ ...baseInput, priority: 'low' });

      const submitCall = mockSubmitWorkflow.mock.calls[0][0];
      for (const step of submitCall.body.steps) {
        expect(step.priority).toBe('low');
      }
    });

    it('marks scanRequestedAt=now on successful submission to prevent double-submit', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await createModelFileScanRequest(baseInput);

      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { scanRequestedAt: expect.any(Date) },
      });
    });

    it('returns the workflow data on success', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1', status: 'pending' },
        error: null,
        response: { status: 200 },
      });

      const result = await createModelFileScanRequest(baseInput);

      expect(result).toEqual({ id: 'wf-1', status: 'pending' });
    });
  });

  describe('submitWorkflow failure path (transient)', () => {
    it('throws ModelFileScanSubmissionError with code=transient and status when submitWorkflow returns no data', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: null,
        error: { message: 'bad request' },
        response: { status: 400 },
      });

      const err = await createModelFileScanRequest(baseInput).catch((e) => e);
      expect(err).toBeInstanceOf(ModelFileScanSubmissionError);
      expect(err.code).toBe('transient');
      expect(err.status).toBe(400);
      expect(err.message).toMatch(
        /Failed to submit model file scan workflow for file 1.*status 400/
      );
    });

    it('logs to Axiom with file context + submissionErrorCode=transient before throwing', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: null,
        error: { message: 'bad' },
        response: { status: 500 },
      });

      await expect(createModelFileScanRequest(baseInput)).rejects.toThrow();

      expect(mockLogToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          name: 'model-file-scan',
          fileId: 1,
          modelVersionId: 10,
          responseStatus: 500,
          submissionErrorCode: 'transient',
        })
      );
    });

    it('does NOT mark scanRequestedAt when submission fails (avoids freezing the file)', async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: null,
        error: { message: 'bad' },
        response: { status: 400 },
      });

      await expect(createModelFileScanRequest(baseInput)).rejects.toThrow();

      // Only the post-success update would write scanRequestedAt; verify it didn't run.
      expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
    });

    it("carries a 429's Retry-After so the fallback job can wait for it", async () => {
      mockSubmitWorkflow.mockResolvedValue({
        data: null,
        error: { status: 429, detail: 'Too many requests' },
        response: new Response(null, { status: 429, headers: { 'Retry-After': '420' } }),
      });

      const err = await createModelFileScanRequest(baseInput).catch((e) => e);
      expect(err).toBeInstanceOf(ModelFileScanSubmissionError);
      expect(err.code).toBe('transient');
      expect(err.status).toBe(429);
      expect(err.retryAfter).toBe(420);
    });
  });

  describe('pre-flight URL resolution (not-found path)', () => {
    it('proceeds to submitWorkflow when resolveDownloadUrl succeeds on first try', async () => {
      mockResolveDownloadUrl.mockResolvedValueOnce({ url: 'https://cdn/x' });
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await createModelFileScanRequest(baseInput);

      expect(mockResolveDownloadUrl).toHaveBeenCalledTimes(1);
      expect(mockResolveDownloadUrl).toHaveBeenCalledWith(
        1,
        's3://bucket/key.safetensors',
        undefined,
        {
          caller: 'orchestrator-preflight',
          actor: 'internal',
        }
      );
      expect(mockSubmitWorkflow).toHaveBeenCalled();
    });

    it('gives the submit a deadline of its own', async () => {
      // No `wait` is passed, so this is an enqueue: without a signal it inherits undici's 300s
      // default while the upload response and the import job's lock both wait on it.
      mockResolveDownloadUrl.mockResolvedValueOnce({ url: 'https://cdn/x' });
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: undefined,
        response: { status: 200 },
      });

      await createModelFileScanRequest(baseInput);

      const [submitted] = mockSubmitWorkflow.mock.calls[0];
      expect(submitted.signal).toBeInstanceOf(AbortSignal);
      expect(submitted.query?.wait).toBeUndefined();
    });

    it('retries pre-flight once after a 60s wait when the first attempt fails (sync-lag tolerance)', async () => {
      mockResolveDownloadUrl
        .mockRejectedValueOnce(new Error('not in resolver yet'))
        .mockResolvedValueOnce({ url: 'https://cdn/x' });
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      const promise = createModelFileScanRequest(baseInput);
      // Run microtasks for the first reject, then advance the 60s sleep.
      await vi.advanceTimersByTimeAsync(60_000);
      await promise;

      expect(mockResolveDownloadUrl).toHaveBeenCalledTimes(2);
      expect(mockSubmitWorkflow).toHaveBeenCalled();
    });

    it('throws code=not-found when the retry fails with a 404 (absence PROVEN)', async () => {
      mockResolveDownloadUrl
        .mockRejectedValueOnce(new DeliveryWorkerError(404, 'Not Found'))
        .mockRejectedValueOnce(new DeliveryWorkerError(404, 'Not Found'));

      const promise = createModelFileScanRequest(baseInput).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await promise;

      expect(err).toBeInstanceOf(ModelFileScanSubmissionError);
      expect(err.code).toBe('not-found');
      // submitWorkflow must NOT run when we can't even resolve the file URL.
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      // scanRequestedAt write only happens on success; verify it didn't fire.
      expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
      expect(mockLogToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'model-file-scan',
          submissionErrorCode: 'not-found',
          fileId: 1,
        })
      );
    });

    // 🔴 REGRESSION GUARD. Before this was fixed, EVERY second pre-flight failure
    // produced code=not-found, and the caller writes a PERMANENT
    // ModelFile.exists=false tombstone on that code — which also permanently
    // excludes the file from the scan retry job. A resolver outage therefore left
    // Published, Public files downloadable and unscannable forever. Measured
    // 2026-08-20: 41 of 41 readable tombstoned files were still fully
    // downloadable, i.e. the tombstones recorded outages, not missing objects.
    // These cases MUST be transient. This test fails on the pre-fix code.
    it.each([
      ['resolver 503', () => new StorageResolverError(503, 'Service Unavailable')],
      ['resolver 500', () => new StorageResolverError(500, 'Internal Server Error')],
      ['resolver 401 (auth)', () => new StorageResolverError(401, 'Unauthorized')],
      ['delivery worker 429 (rate limit)', () => new DeliveryWorkerError(429, 'Too Many Requests')],
      ['delivery worker 503', () => new DeliveryWorkerError(503, 'Service Unavailable')],
      ['a status-less transport error', () => new Error('ECONNRESET')],
      ['a non-Error rejection', () => 'boom' as unknown as Error],
    ])('throws code=transient (never not-found) for %s — no tombstone', async (_label, makeErr) => {
      mockResolveDownloadUrl.mockRejectedValueOnce(makeErr()).mockRejectedValueOnce(makeErr());

      const promise = createModelFileScanRequest(baseInput).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await promise;

      expect(err).toBeInstanceOf(ModelFileScanSubmissionError);
      expect(err.code).toBe('transient');
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      // NB: this function never writes the tombstone itself — the CALLER does,
      // keyed off `code`. So `code === 'transient'` above is the load-bearing
      // assertion; this one only pins that no write leaked into this path.
      expect(mockDbWrite.modelFile.update).not.toHaveBeenCalled();
    });

    it('classifies on the RETRY, so a transient first failure followed by a 404 is not-found', async () => {
      mockResolveDownloadUrl
        .mockRejectedValueOnce(new StorageResolverError(503, 'Service Unavailable'))
        .mockRejectedValueOnce(new DeliveryWorkerError(404, 'Not Found'));

      const promise = createModelFileScanRequest(baseInput).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await promise;

      expect(err.code).toBe('not-found');
    });

    it('and the mirror: a 404 first, then a 5xx, is transient — absence was not re-proven', async () => {
      mockResolveDownloadUrl
        .mockRejectedValueOnce(new DeliveryWorkerError(404, 'Not Found'))
        .mockRejectedValueOnce(new StorageResolverError(503, 'Service Unavailable'));

      const promise = createModelFileScanRequest(baseInput).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await promise;

      expect(err.code).toBe('transient');
    });

    // These fields exist ONLY to make a tombstone auditable after the fact, so
    // nothing else in the codebase reads them — which means without an assertion
    // here, swapping resolverStatus and deliveryWorkerStatus, or dropping either,
    // passes a fully green suite while making every future audit read the wrong
    // authority's answer. Assert the exact values, not merely that they exist.
    it('logs WHICH authority reported what, so the verdict is auditable', async () => {
      const dwError = new DeliveryWorkerError(404, 'Not Found');
      dwError.resolverError = new StorageResolverError(503, 'Service Unavailable');
      mockResolveDownloadUrl.mockRejectedValueOnce(dwError).mockRejectedValueOnce(dwError);

      const promise = createModelFileScanRequest(baseInput).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await promise;

      // The resolver was down, so the delivery worker's 404 is not proof.
      expect(err.code).toBe('transient');
      expect(mockLogToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          submissionErrorCode: 'transient',
          deliveryWorkerStatus: 404,
          resolverStatus: 503,
          resolverError: 'StorageResolverError: Storage resolver error: Service Unavailable',
        })
      );
    });

    it('logs the resolver failure even when it has no status (transport reject)', async () => {
      // The outage shape this change exists for: a resolver pod that refuses the
      // connection rejects at the transport layer, so there IS no status. Without
      // resolverError the log would carry the delivery worker's text twice and no
      // resolver signal at all.
      const dwError = new DeliveryWorkerError(404, 'Not Found');
      dwError.resolverError = new TypeError('fetch failed');
      mockResolveDownloadUrl.mockRejectedValueOnce(dwError).mockRejectedValueOnce(dwError);

      const promise = createModelFileScanRequest(baseInput).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await promise;

      expect(err.code).toBe('transient');
      expect(mockLogToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryWorkerStatus: 404,
          resolverStatus: undefined,
          resolverError: 'TypeError: fetch failed',
        })
      );
    });

    it('omits the resolver fields when the resolver was never consulted', async () => {
      mockResolveDownloadUrl
        .mockRejectedValueOnce(new DeliveryWorkerError(404, 'Not Found'))
        .mockRejectedValueOnce(new DeliveryWorkerError(404, 'Not Found'));

      const promise = createModelFileScanRequest(baseInput).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await promise;

      expect(err.code).toBe('not-found');
      expect(mockLogToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryWorkerStatus: 404,
          resolverStatus: undefined,
          resolverError: undefined,
        })
      );
    });

    // The verdict is deliberately taken from the RETRY, and so are the audit
    // fields. Every other fixture here rejects with the same object twice, which
    // cannot tell the two apart — so re-sourcing the log from `firstError` passes
    // a fully green suite while making the log describe the wrong attempt. Give
    // the two attempts pairwise-distinct values so that mutant is observable.
    // 🔴 The retry carries 410, NOT 404, on purpose. 404 is the only value
    // `deliveryWorkerStatus` takes anywhere else in this suite, so asserting 404
    // here could not distinguish "reads the retry" from "hardcoded to 404" — a
    // fixture that can only ever produce the constant it names cannot detect a
    // mutant that returns that constant. 410 is a value no other fixture emits.
    it('sources the audit fields from the RETRY, not the first attempt', async () => {
      const firstFailure = new DeliveryWorkerError(404, 'Not Found');
      firstFailure.resolverError = new StorageResolverError(503, 'Service Unavailable');
      const retryFailure = new DeliveryWorkerError(410, 'Gone');
      retryFailure.resolverError = new TypeError('fetch failed');

      mockResolveDownloadUrl
        .mockRejectedValueOnce(firstFailure)
        .mockRejectedValueOnce(retryFailure);

      const promise = createModelFileScanRequest(baseInput).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      await promise;

      expect(mockLogToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          // 410 from the retry, NOT 404 from the first attempt.
          deliveryWorkerStatus: 410,
          // The retry's resolver failure had no status; the first attempt's did.
          resolverStatus: undefined,
          resolverError: 'TypeError: fetch failed',
          // These two are what an on-call reader uses to reconstruct which
          // attempt said what, and nothing else in the suite asserts them —
          // swapping or dropping them survives a green run without this.
          firstError: 'Delivery worker error: Not Found',
          retryError: 'Delivery worker error: Gone',
        })
      );
    });

    it('skips pre-flight entirely when preflight=false (inline upload path)', async () => {
      mockResolveDownloadUrl.mockRejectedValue(new Error('would fail if called'));
      mockSubmitWorkflow.mockResolvedValue({
        data: { id: 'wf-1' },
        error: null,
        response: { status: 200 },
      });

      await createModelFileScanRequest({ ...baseInput, preflight: false });

      expect(mockResolveDownloadUrl).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).toHaveBeenCalled();
    });
  });
});

describe('createImageIngestionRequest', () => {
  const submittedSteps = () =>
    mockSubmitWorkflow.mock.calls[0][0].body.steps as Array<{ $type: string; input: unknown }>;

  beforeEach(() => {
    mockIsFlipt.mockReset().mockResolvedValue(false);
    mockSubmitWorkflow.mockResolvedValue({
      data: { id: 'workflow-1' },
      response: { status: 200, headers: new Headers() },
    });
  });

  it('submits wdTagging + mediaRating while the imageScanning flag is off', async () => {
    await createImageIngestionRequest({ imageId: 1, url: 'image-key' });
    expect(mockIsFlipt).toHaveBeenCalledWith('image-ingestion-image-scanning', '1');
    // The legacy submit is the production path; its inputs must stay exactly as they were.
    const metadata = { imageId: 1 };
    const priority = 'normal';
    const mediaUrl = { $ref: '$arguments', path: 'mediaUrl' };
    expect(submittedSteps()).toEqual([
      {
        $type: 'wdTagging',
        name: 'tags',
        metadata,
        priority,
        input: {
          mediaUrl,
          model:
            'urn:air:siglip2:repository:huggingface:cella110n/cl_tagger_v2@b57909b8e9c63f71e208a26473e7aabdf45ed6b6.tar',
          threshold: 0.55,
        },
      },
      {
        $type: 'mediaRating',
        name: 'rating',
        metadata,
        priority,
        input: {
          mediaUrl,
          engine: 'civitai',
          includeAgeClassification: true,
          includeAIRecognition: false,
          includeFaceRecognition: false,
          includeAnimeRecognition: false,
        },
      },
      {
        $type: 'mediaHash',
        name: 'hash',
        metadata,
        priority,
        input: { mediaUrl, hashTypes: ['perceptual'] },
      },
    ]);
  });

  it.each([
    [false, 'image-ingestion'],
    [true, 'image-scanning-ingestion'],
  ])('logs a failed submit under its pipeline name (flag %s)', async (flagOn, name) => {
    vi.useRealTimers();
    mockIsFlipt.mockResolvedValue(flagOn);
    mockSubmitWorkflow.mockResolvedValue({
      data: undefined,
      error: 'bad request',
      response: { status: 400, headers: new Headers() },
    });
    const result = await createImageIngestionRequest({ imageId: 1, url: 'image-key' });

    expect(result.useImageScanning).toBe(flagOn);
    expect(mockLogToAxiom).toHaveBeenCalledWith(expect.objectContaining({ name, imageId: 1 }));
  });

  // A no-response submit is the one case where the error's identity IS the diagnosis, and
  // `JSON.stringify(new Error())` is `{}` — so logging the error object recorded nothing.
  it('serializes an Error from a failed submit instead of logging an empty object', async () => {
    vi.useRealTimers();
    mockSubmitWorkflow.mockResolvedValue({
      data: undefined,
      error: new Error('The operation was aborted due to timeout'),
      response: undefined,
    });

    await createImageIngestionRequest({ imageId: 1, url: 'image-key' });

    const logged = mockLogToAxiom.mock.calls.at(-1)?.[0];
    expect(JSON.stringify(logged?.error)).not.toBe('{}');
    expect(logged?.error).toEqual(
      expect.objectContaining({
        name: 'Error',
        message: 'The operation was aborted due to timeout',
      })
    );
    // Tells three 15s aborts apart from an instant rejection; the attempt count cannot.
    expect(typeof logged?.elapsedMs).toBe('number');
  });

  it('submits one imageScanning step when the flag is on', async () => {
    mockIsFlipt.mockResolvedValue(true);
    await createImageIngestionRequest({ imageId: 1, url: 'image-key' });
    const steps = submittedSteps();
    expect(steps.map((step) => step.$type)).toEqual(['imageScanning', 'mediaHash']);
    expect(steps[0].input).toEqual({ image: { $ref: '$arguments', path: 'mediaUrl' } });
    expect(steps[1].input).toEqual({
      mediaUrl: { $ref: '$arguments', path: 'mediaUrl' },
      hashTypes: ['perceptual'],
    });
  });

  const frameUrl = { $ref: 'frame', path: 'url' };
  it.each([
    [
      false,
      [
        ['wdTagging', 'mediaUrl'],
        ['mediaRating', 'mediaUrl'],
      ],
    ],
    [true, [['imageScanning', 'image']]],
  ])('repeats the per-frame steps over video frames (flag %s)', async (flagOn, templates) => {
    mockIsFlipt.mockResolvedValue(flagOn);
    await createImageIngestionRequest({ imageId: 1, url: 'video-key', type: 'video' });
    const steps = submittedSteps() as Array<{
      $type: string;
      input: {
        videoUrl?: unknown;
        for?: unknown;
        template?: { $type: string; input: Record<string, unknown> };
      };
    }>;

    expect(steps[0]).toMatchObject({
      $type: 'videoFrameExtraction',
      input: {
        videoUrl: { $ref: '$arguments', path: 'mediaUrl' },
        frameRate: 1,
        uniqueThreshold: 0.9,
        maxFrames: 50,
      },
    });
    // The spread extractions have their own suite below.
    const overFirst = steps.filter(
      (step) => (step.input.for as { $ref?: string } | undefined)?.$ref === 'videoFrames'
    );
    expect(overFirst).toHaveLength(templates.length);
    overFirst.forEach((step, i) => {
      const [type, urlField] = templates[i];
      expect(step.$type).toBe('repeat');
      expect(step.input.for).toEqual({ $ref: 'videoFrames', path: 'output.frames', as: 'frame' });
      expect(step.input.template?.$type).toBe(type);
      expect(step.input.template?.input[urlField]).toEqual(frameUrl);
    });
  });
});

describe('createImageIngestionRequest video frame sampling', () => {
  type FrameInput = {
    videoUrl: unknown;
    frameRate: number;
    uniqueThreshold: number;
    maxFrames: number;
  };
  type Step = {
    $type: string;
    name?: string;
    input: FrameInput & { for?: { $ref: string } };
  };
  const submittedSteps = () => mockSubmitWorkflow.mock.calls[0][0].body.steps as Step[];
  const extractions = () =>
    submittedSteps().filter((step) => step.$type === 'videoFrameExtraction');
  const repeatsOver = (stepName: string) =>
    submittedSteps().filter((step) => step.$type === 'repeat' && step.input.for?.$ref === stepName);
  const submitVideo = () =>
    createImageIngestionRequest({ imageId: 7, url: 'video-key', type: 'video' });
  const reportedDuration = (duration: unknown) =>
    mockDbWrite.image.findUnique.mockResolvedValue({ metadata: { duration } });
  // The orchestrator's videoMetadata step returns the duration as a .NET TimeSpan string.
  const timeSpan = (seconds: number) => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
  };
  const probedDuration = (duration: unknown) =>
    mockInvokeVideoMetadata.mockResolvedValue({
      data: {
        width: 640,
        height: 360,
        duration: typeof duration === 'number' ? timeSpan(duration) : duration,
      },
    });
  const todaysFirstExtraction = {
    $type: 'videoFrameExtraction',
    name: 'videoFrames',
    metadata: { imageId: 7 },
    priority: 'normal',
    input: {
      videoUrl: { $ref: '$arguments', path: 'mediaUrl' },
      frameRate: 1,
      uniqueThreshold: 0.9,
      maxFrames: 50,
    },
  };
  // Hard per-extraction frame cap (see PR #11124).
  const MAX_SPREAD_FRAMES = 100;
  // Mirrors SCAN_FLOOR_SECONDS: the length the floor spread covers.
  const SCAN_FLOOR_SECONDS = 245;
  // ffmpeg samples at k / frameRate and may emit one frame past duration * frameRate.
  const framesEmitted = ({ frameRate }: FrameInput, duration: number) =>
    Math.floor(duration * frameRate) + 1;
  const lastSampleSeconds = (input: FrameInput, duration: number) =>
    (framesEmitted(input, duration) - 1) / input.frameRate;
  // The spread's hard limits: no sample dropped as a near-duplicate, none past the 100-frame cap.
  const expectEverySampleKeptWithinCap = (input: FrameInput, duration: number) => {
    expect(input.uniqueThreshold).toBe(1);
    expect(input.maxFrames).toBe(MAX_SPREAD_FRAMES);
    expect(framesEmitted(input, duration)).toBeLessThanOrEqual(MAX_SPREAD_FRAMES);
  };
  // Unmeasured: the floor spread, plus coverage out to the upload cap whatever the report says.
  const expectFallbackSpread = () => {
    const cap = constants.mediaUpload.maxVideoDurationSeconds;
    const [first, spread, coverage, ...rest] = extractions();
    expect(rest).toEqual([]);
    expect(first).toEqual(todaysFirstExtraction);
    expect(spread.name).toBe('videoFramesSpread');
    expectEverySampleKeptWithinCap(spread.input, SCAN_FLOOR_SECONDS);
    expect(lastSampleSeconds(spread.input, SCAN_FLOOR_SECONDS)).toBeGreaterThanOrEqual(
      SCAN_FLOOR_SECONDS * 0.95
    );
    expect(repeatsOver('videoFramesSpread')).toHaveLength(2);
    expectEverySampleKeptWithinCap(coverage.input, cap);
    expect(lastSampleSeconds(coverage.input, cap)).toBeGreaterThanOrEqual(cap * 0.95);
    expect(repeatsOver(coverage.name as string)).toHaveLength(2);
  };
  const durationLog = () =>
    mockLogToAxiom.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry?.name === 'video-scan-probed-duration');

  beforeEach(() => {
    mockDbWrite.image.findUnique.mockReset().mockResolvedValue(null);
    mockInvokeVideoMetadata.mockReset();
    mockIsFlipt.mockReset().mockResolvedValue(false);
    mockSubmitWorkflow.mockResolvedValue({
      data: { id: 'workflow-1' },
      response: { status: 200, headers: new Headers() },
    });
  });

  it.each([101, 240, 480, 3000])(
    'spreads a second extraction over every sample of a %ss video',
    async (duration) => {
      probedDuration(duration);
      await submitVideo();

      const [first, spread] = extractions();
      expect(first).toEqual(todaysFirstExtraction);
      expect(spread.name).toBe('videoFramesSpread');
      expect(spread.input.frameRate).toBeGreaterThan(0);
      expect(spread.input.frameRate).toBeLessThan(1);
      const walked = Math.min(duration, 60 * 60);
      expect(lastSampleSeconds(spread.input, walked)).toBeGreaterThanOrEqual(walked * 0.95);
      expect(lastSampleSeconds(spread.input, walked)).toBeLessThanOrEqual(walked);
      expectEverySampleKeptWithinCap(spread.input, walked);
      expect(repeatsOver('videoFramesSpread')).toHaveLength(2);
      expect(mockInvokeVideoMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ body: { video: expect.stringContaining('video-key') } })
      );
    }
  );

  it('spreads by the probed duration, not the uploader-reported one', async () => {
    reportedDuration(30);
    probedDuration(240);
    await submitVideo();
    expect(lastSampleSeconds(extractions()[1].input, 240)).toBeGreaterThanOrEqual(240 * 0.95);
  });

  // A reported length longer than the probed one only ever adds coverage, out to the reported
  // length: a stream the probe under-measured is still sampled to its end, and an inflated report
  // cannot thin the sampling of the measured length.
  it('keeps every frame of a clip probed at 60s but reported at 240s, and covers 240s', async () => {
    reportedDuration(240);
    probedDuration(60);
    await submitVideo();

    const [first, coverage, ...rest] = extractions();
    expect(rest).toEqual([]);
    expect(first.input).toEqual({
      ...todaysFirstExtraction.input,
      uniqueThreshold: 1,
      maxFrames: MAX_SPREAD_FRAMES,
    });
    expectEverySampleKeptWithinCap(coverage.input, 240);
    expect(lastSampleSeconds(coverage.input, 240)).toBeGreaterThanOrEqual(240 * 0.9);
  });

  it.each([
    [120, 900, 900],
    [120, 3600, 3600],
  ])(
    'keeps the spread of a video probed at %ss and adds coverage of its reported %ss',
    async (probed, reported, covered) => {
      reportedDuration(reported);
      probedDuration(probed);
      await submitVideo();

      const [first, spread, coverage, ...rest] = extractions();
      expect(rest).toEqual([]);
      expect(first).toEqual(todaysFirstExtraction);
      expect(framesEmitted(spread.input, probed)).toBeGreaterThanOrEqual(MAX_SPREAD_FRAMES - 1);
      expectEverySampleKeptWithinCap(spread.input, probed);
      expect(lastSampleSeconds(coverage.input, covered)).toBeGreaterThanOrEqual(covered * 0.9);
      expectEverySampleKeptWithinCap(coverage.input, covered);
      expect(repeatsOver(coverage.name as string)).toHaveLength(2);
    }
  );

  // With no probe answer, a reported length past the floor adds coverage beside the floor spread
  // and never thins it.
  it.each([900, 3600])(
    'keeps the floor spread and covers a reported %ss when the probe has no answer',
    async (reported) => {
      reportedDuration(reported);
      probedDuration(undefined);
      await submitVideo();

      const [first, floor, coverage, ...rest] = extractions();
      expect(rest).toEqual([]);
      expect(first).toEqual(todaysFirstExtraction);
      expectEverySampleKeptWithinCap(floor.input, SCAN_FLOOR_SECONDS);
      expect(lastSampleSeconds(floor.input, SCAN_FLOOR_SECONDS)).toBeGreaterThanOrEqual(
        SCAN_FLOOR_SECONDS * 0.95
      );
      expect(lastSampleSeconds(coverage.input, reported)).toBeGreaterThanOrEqual(reported * 0.9);
      expectEverySampleKeptWithinCap(coverage.input, reported);
    }
  );

  // With no length from either source, the scan still covers the longest video an upload may be.
  it('keeps the floor spread and covers the upload cap when neither length is known', async () => {
    probedDuration(undefined);
    await submitVideo();

    const cap = constants.mediaUpload.maxVideoDurationSeconds;
    const [first, floor, coverage, ...rest] = extractions();
    expect(rest).toEqual([]);
    expect(first).toEqual(todaysFirstExtraction);
    expectEverySampleKeptWithinCap(floor.input, SCAN_FLOOR_SECONDS);
    expect(lastSampleSeconds(floor.input, SCAN_FLOOR_SECONDS)).toBeGreaterThanOrEqual(
      SCAN_FLOOR_SECONDS * 0.95
    );
    expectEverySampleKeptWithinCap(coverage.input, cap);
    expect(lastSampleSeconds(coverage.input, cap)).toBeGreaterThanOrEqual(cap * 0.95);
    expect(repeatsOver(coverage.name as string)).toHaveLength(2);
  });

  // No flag gates the spread: with every flag answering off, a video at the upload cap is still
  // covered to its end.
  it('covers a video at the upload cap with every flag off', async () => {
    const cap = constants.mediaUpload.maxVideoDurationSeconds;
    reportedDuration(cap);
    probedDuration(cap);
    await submitVideo();

    const [first, spread, ...rest] = extractions();
    expect(rest).toEqual([]);
    expect(first).toEqual(todaysFirstExtraction);
    expect(spread.name).toBe('videoFramesSpread');
    expectEverySampleKeptWithinCap(spread.input, cap);
    expect(lastSampleSeconds(spread.input, cap)).toBeGreaterThanOrEqual(cap * 0.95);
    expect(repeatsOver('videoFramesSpread')).toHaveLength(2);
  });

  describe('an unmeasured video the ingest cron keeps retrying', () => {
    const retried = (retryCount: number, duration?: number, ingestion = 'Error') =>
      mockDbWrite.image.findUnique.mockResolvedValue({
        metadata: duration === undefined ? {} : { duration },
        scanJobs: { retryCount },
        ingestion,
      });

    // An attempt never thins coverage: every scan that runs reaches the reported length.
    it.each([0, 3, 9])(
      'covers a reported 3600s on retry %s when the probe has no answer',
      async (retryCount) => {
        retried(retryCount, 3600);
        probedDuration(undefined);
        await submitVideo();

        const [, floor, coverage, ...rest] = extractions();
        expect(rest).toEqual([]);
        expect(lastSampleSeconds(floor.input, SCAN_FLOOR_SECONDS)).toBeGreaterThanOrEqual(
          SCAN_FLOOR_SECONDS * 0.95
        );
        expect(lastSampleSeconds(coverage.input, 3600)).toBeGreaterThanOrEqual(3600 * 0.9);
      }
    );

    it('still scans a video with neither length at full coverage on its second retry', async () => {
      retried(2);
      probedDuration(undefined);
      await submitVideo();

      expectFallbackSpread();
    });

    it.each([3, 4])(
      'stops resubmitting a video with neither length at retry %s, as a permanent failure',
      async (retryCount) => {
        retried(retryCount);
        probedDuration(undefined);
        const result = await submitVideo();

        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
        expect(result.data).toBeUndefined();
        // The ingest cron's retry ceiling for this class is one attempt, so it never resends.
        expect(classifyImageScanFailure({ reason: (result.error as Error).message })).toBe(
          ImageScanFailureClass.Permanent
        );
      }
    );

    // An owner's article-image rescan, a system rescan and the cron all resubmit a Rescan row
    // without the operator flag.
    it('stops resubmitting a Rescan row with neither length at retry 3', async () => {
      retried(3, undefined, 'Rescan');
      probedDuration(undefined);
      const result = await submitVideo();

      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(classifyImageScanFailure({ reason: (result.error as Error).message })).toBe(
        ImageScanFailureClass.Permanent
      );
    });

    it("scans a moderator's submit with neither length at retry 3 at full coverage", async () => {
      retried(3);
      probedDuration(undefined);
      await createImageIngestionRequest({
        imageId: 7,
        url: 'video-key',
        type: 'video',
        operatorInitiated: true,
      });

      expectFallbackSpread();
    });

    it('scans to the upload cap when the row cannot be read', async () => {
      mockDbWrite.image.findUnique.mockRejectedValue(new Error('db down'));
      probedDuration(undefined);
      await submitVideo();

      expectFallbackSpread();
    });

    // CONTROL: a measured retry is sampled exactly as a first attempt.
    it('keeps the spread by the probed duration on a retry once the probe answers', async () => {
      retried(5);
      probedDuration(400);
      await submitVideo();

      const [, spread, ...rest] = extractions();
      expect(rest).toEqual([]);
      expect(spread.input.frameRate).toBeCloseTo(99 / 400, 10);
    });
  });

  it('covers the upload cap when the probe has no answer and the report is shorter', async () => {
    reportedDuration(200);
    probedDuration(undefined);
    await submitVideo();

    expectFallbackSpread();
  });

  it('adds no coverage when the reported and probed lengths agree', async () => {
    reportedDuration(240);
    probedDuration(240);
    await submitVideo();
    const agreed = extractions();

    mockSubmitWorkflow.mockClear();
    reportedDuration(undefined);
    probedDuration(240);
    await submitVideo();
    expect(agreed).toEqual(extractions());
    expect(agreed).toHaveLength(2);
  });

  it.each([
    ['probed long, reported short', 240, 60, 'long'],
    ['both short', 60, 80, 'short'],
  ])('keeps the usual path when %s', async (_, probed, reported, path) => {
    reportedDuration(reported);
    probedDuration(probed);
    await submitVideo();

    const [first, ...rest] = extractions();
    if (path === 'long') {
      expect(first).toEqual(todaysFirstExtraction);
      expect(rest).toHaveLength(1);
      expect(lastSampleSeconds(rest[0].input, probed)).toBeGreaterThanOrEqual(probed * 0.95);
      expect(lastSampleSeconds(rest[0].input, probed)).toBeLessThanOrEqual(probed);
      expect(framesEmitted(rest[0].input, probed)).toBeGreaterThanOrEqual(MAX_SPREAD_FRAMES - 1);
    } else {
      expect(rest).toEqual([]);
      expect(first).toEqual(todaysFirstExtraction);
    }
  });

  // A clip of 100s or less is scanned exactly as it is with the flag off: today's deduped 1fps
  // extraction and no spread.
  it.each([1, 30, 75.76, 99, 100])(
    'submits a %ss clip exactly as with the flag off',
    async (duration) => {
      probedDuration(duration);
      await submitVideo();
      const flagOn = submittedSteps();
      expect(extractions()).toEqual([todaysFirstExtraction]);

      mockSubmitWorkflow.mockClear();
      mockIsFlipt.mockReset().mockResolvedValue(false);
      await submitVideo();
      expect(flagOn).toEqual(submittedSteps());
    }
  );

  it.each([
    ['missing', undefined],
    ['zero', '00:00:00'],
    ['not a TimeSpan', '240'],
  ])('spreads at the fallback spacing when the probed duration is %s', async (_, duration) => {
    reportedDuration(30);
    probedDuration(duration);
    await submitVideo();

    expectFallbackSpread();
  });

  it('spreads at the fallback spacing when the probe fails', async () => {
    reportedDuration(30);
    mockInvokeVideoMetadata.mockResolvedValueOnce({ data: undefined, error: { detail: 'bad' } });
    await submitVideo();
    expectFallbackSpread();

    mockSubmitWorkflow.mockClear();
    mockInvokeVideoMetadata.mockRejectedValueOnce(new Error('connection reset'));
    await submitVideo();
    expectFallbackSpread();
  });

  it('covers the upload cap 3s into a probe that never answers, with no report', async () => {
    mockInvokeVideoMetadata.mockReturnValueOnce(new Promise(() => undefined));
    const submitted = submitVideo();
    await vi.advanceTimersByTimeAsync(3_000);
    await submitted;

    expectFallbackSpread();
  });

  it('submits at the fallback spacing 3s into a probe that never answers', async () => {
    reportedDuration(30);
    mockInvokeVideoMetadata.mockReturnValueOnce(new Promise(() => undefined));
    const submitted = submitVideo();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    await submitted;

    expectFallbackSpread();
  });

  it('keeps the first extraction unchanged and bounds the rate for a very long probe', async () => {
    probedDuration(10 * 60 * 60);
    await submitVideo();

    const [first, spread] = extractions();
    expect(first).toEqual(todaysFirstExtraction);
    expect(repeatsOver('videoFrames')).toHaveLength(2);
    const longRate = spread.input.frameRate;

    mockSubmitWorkflow.mockClear();
    probedDuration(60 * 60);
    await submitVideo();
    expect(longRate).toBe(extractions()[1].input.frameRate);
  });

  it('logs the probed and reported durations against the image id alone', async () => {
    reportedDuration(30);
    probedDuration(240);
    await submitVideo();

    expect(durationLog()).toEqual([
      {
        type: 'info',
        name: 'video-scan-probed-duration',
        imageId: 7,
        durationMs: expect.any(Number),
        payload: { probedSeconds: 240, reportedSeconds: 30 },
      },
    ]);
  });

  it('never probes or reads a duration for an image, flag on or off', async () => {
    await createImageIngestionRequest({ imageId: 7, url: 'image-key' });
    mockIsFlipt.mockReset().mockResolvedValue(true);
    await createImageIngestionRequest({ imageId: 7, url: 'image-key' });

    expect(mockInvokeVideoMetadata).not.toHaveBeenCalled();
    expect(mockDbWrite.image.findUnique).not.toHaveBeenCalled();
    expect(durationLog()).toEqual([]);
    expect(extractions()).toEqual([]);
  });
});

describe('videoFrameSampling for a clip shorter than one second', () => {
  it('keeps the usual first pass and adds one fast enough to catch a frame', () => {
    const { first, spreadRates } = videoFrameSampling(0.4);
    expect(first).toEqual(videoFrameSampling(30).first);
    expect(Math.max(...spreadRates)).toBeGreaterThan(1 / 0.4);
  });

  it('adds the fast pass when a longer reported length also adds coverage', () => {
    const { first, spreadRates } = videoFrameSampling(0.4, 300);
    expect(first).toEqual(videoFrameSampling(50, 300).first);
    expect(spreadRates).toEqual(expect.arrayContaining(videoFrameSampling(50, 300).spreadRates));
    expect(Math.max(...spreadRates)).toBeGreaterThan(1 / 0.4);
  });

  it('adds no fast pass from one second up', () => {
    expect(videoFrameSampling(1).spreadRates).toEqual([]);
    expect(videoFrameSampling(30).spreadRates).toEqual([]);
  });
});

describe('videoFrameSampling scan floor', () => {
  // The floor stays put when the upload cap moves. Pinning the cap keeps the two different, so a
  // floor read from the cap would change the spacing and fail.
  const FLOOR_SPREAD_RATE = 99 / 245;

  it('spreads a video with no length over the floor and out to the upload cap', () => {
    expect(constants.mediaUpload.maxVideoDurationSeconds).toBe(900);
    expect(videoFrameSampling(undefined).spreadRates).toEqual([FLOOR_SPREAD_RATE, 99 / 900]);
  });

  it('keeps the floor spread and adds coverage for an unmeasured video reported at the cap', () => {
    const cap = constants.mediaUpload.maxVideoDurationSeconds;
    expect(videoFrameSampling(undefined, cap).spreadRates).toEqual([FLOOR_SPREAD_RATE, 99 / cap]);
  });

  it('covers the upload cap for an unmeasured video reported shorter than it', () => {
    expect(videoFrameSampling(undefined, 30).spreadRates).toEqual([FLOOR_SPREAD_RATE, 99 / 900]);
  });

  it('covers a reported length past the cap for an unmeasured video', () => {
    expect(videoFrameSampling(undefined, 3600).spreadRates).toEqual([FLOOR_SPREAD_RATE, 99 / 3600]);
  });
});
