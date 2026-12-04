import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CsamService from '~/server/services/csam.service';
import type * as UserService from '~/server/services/user.service';

vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

const { createCsamReport, softDeleteUser } = vi.hoisted(() => ({
  createCsamReport: vi.fn(async () => undefined),
  softDeleteUser: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/csam.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CsamService>()),
  createCsamReport,
}));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  softDeleteUser,
}));

const { fileCsamReport } = await import('~/server/controllers/csam.controller');
const { CSAM_GENERATED_IMAGE_FILING_NO_FILE_REFUSAL } = await import(
  '~/server/services/csam-filing-refusals'
);

const USER = 30;
const MOD = 2;
const WITH_FILE = {
  generatedImages: [{ jobId: 'job-1', blobs: [{ url: 'https://orchestrator.test/blob-1' }] }],
};
const fileWith = (details: unknown, supplementalOf?: number) =>
  fileCsamReport({
    userId: USER,
    type: 'GeneratedImage',
    reportedById: MOD,
    details,
    ...(supplementalOf && { supplementalOf }),
  } as never);
const file = () => fileWith(WITH_FILE);
const orchestratorAnswers = (status: number) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }));

beforeEach(() => {
  vi.restoreAllMocks();
  createCsamReport.mockClear();
  softDeleteUser.mockClear();
});

describe('fileCsamReport (GeneratedImage)', () => {
  it('reviews the strikes and removes the account', async () => {
    const fetch = orchestratorAnswers(200);

    await expect(file()).resolves.toMatchObject({ strikesReviewFailed: false });
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining(`/civitai-${USER}/strikes/review`),
      expect.objectContaining({ method: 'POST' })
    );
    expect(createCsamReport).toHaveBeenCalledTimes(1);
    expect(softDeleteUser).toHaveBeenCalledWith({ id: USER, userId: MOD });
    // A stalled orchestrator must not hold up the removal.
    expect(softDeleteUser.mock.invocationCallOrder[0]).toBeLessThan(
      fetch.mock.invocationCallOrder[0]
    );
  });

  it('removes the account when the strikes review route is not found', async () => {
    orchestratorAnswers(404);

    await expect(file()).resolves.toMatchObject({ strikesReviewFailed: false });
    expect(createCsamReport).toHaveBeenCalledTimes(1);
    expect(softDeleteUser).toHaveBeenCalledWith({ id: USER, userId: MOD });
  });

  it.each([
    ['the orchestrator errors', () => orchestratorAnswers(500)],
    [
      'the orchestrator is unreachable',
      () => vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed')),
    ],
  ])('still removes the account, and says the review failed, when %s', async (_, fail) => {
    fail();

    await expect(file()).resolves.toMatchObject({ strikesReviewFailed: true });
    expect(createCsamReport).toHaveBeenCalledTimes(1);
    expect(softDeleteUser).toHaveBeenCalledWith({ id: USER, userId: MOD });
  });
});

describe('a generated-image report with no file URL', () => {
  it.each([
    ['no details', undefined],
    ['no generated images', { generatedImages: [] }],
    ['a job with no files', { generatedImages: [{ jobId: 'job-1', blobs: [] }] }],
    ['only blank URLs', { generatedImages: [{ jobId: 'job-1', blobs: [{ url: '  ' }] }] }],
  ])('is refused with %s, before anything is filed or the account removed', async (_, details) => {
    const fetch = orchestratorAnswers(200);

    await expect(fileWith(details)).rejects.toThrow(CSAM_GENERATED_IMAGE_FILING_NO_FILE_REFUSAL);
    expect(createCsamReport).not.toHaveBeenCalled();
    expect(softDeleteUser).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is refused as a supplemental too', async () => {
    orchestratorAnswers(200);

    await expect(fileWith({ generatedImages: [] }, 77)).rejects.toThrow(
      CSAM_GENERATED_IMAGE_FILING_NO_FILE_REFUSAL
    );
    expect(softDeleteUser).not.toHaveBeenCalled();
  });

  it('files when a job has a blank URL beside a real one', async () => {
    orchestratorAnswers(200);

    await expect(
      fileWith({
        generatedImages: [
          { jobId: 'job-1', blobs: [{ url: '' }, { url: 'https://orchestrator.test/blob-1' }] },
        ],
      })
    ).resolves.toBeDefined();
    expect(createCsamReport).toHaveBeenCalledTimes(1);
  });

  it('files when one job of several has a file URL', async () => {
    orchestratorAnswers(200);

    await expect(
      fileWith({
        generatedImages: [
          { jobId: 'job-0', blobs: [] },
          { jobId: 'job-1', blobs: [{ url: 'https://orchestrator.test/blob-1' }] },
        ],
      })
    ).resolves.toBeDefined();
    expect(createCsamReport).toHaveBeenCalledTimes(1);
  });

  it('is the wording Legal cleared, word for word', () => {
    expect(CSAM_GENERATED_IMAGE_FILING_NO_FILE_REFUSAL).toBe(
      'Nothing was filed: no generated file URL was given. If you saw apparent CSAM, flag the account to the CSAM reporter so a report can still be made from the account details. Otherwise add the orchestrator URLs, or use the normal ban path.'
    );
  });
});
