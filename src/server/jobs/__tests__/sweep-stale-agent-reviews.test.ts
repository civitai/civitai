import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  sweepStaleAgentReviews,
  STALE_AGENT_REVIEW_RUNNING_MS,
} from '~/server/jobs/sweep-stale-agent-reviews';
import { AGENT_CALLBACK_TOKEN_TTL_SECONDS } from '~/server/services/blocks/review-session';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
const mockFindMany = dbMock.dbWrite.appReviewAgentReport.findMany;
const mockUpdateMany = dbMock.dbWrite.appReviewAgentReport.updateMany;
const mockReportFindFirst = dbMock.dbWrite.appReviewAgentReport.findFirst;
const mockRequestFindUnique = dbMock.dbWrite.appBlockPublishRequest.findUnique;
const PUBREQ = 'pubreq_0123456789ABCDEFGHJKMNPQRS';

beforeEach(() => vi.clearAllMocks());

const tornDownWrites = () =>
  mockUpdateMany.mock.calls.filter(([a]: any[]) => a.data?.status === 'torn-down');

describe('sweepStaleAgentReviews', () => {
  it('flips running rows older than the cutoff → failed and returns the count', async () => {
    mockFindMany.mockResolvedValue([
      { id: 'arar_A', publishRequestId: PUBREQ },
      { id: 'arar_B', publishRequestId: PUBREQ },
    ]);
    mockUpdateMany.mockResolvedValue({ count: 2 });
    mockRequestFindUnique.mockResolvedValue({ status: 'pending' });
    const now = new Date('2026-07-27T12:00:00Z');

    const swept = await sweepStaleAgentReviews(now);

    expect(swept).toBe(2);
    const found = mockFindMany.mock.calls[0][0];
    expect(found.where.status).toBe('running');
    // Cutoff = now - 90m, pinned as a literal: deriving it from the constant
    // under test would pass whatever the constant said.
    expect(found.where.startedAt.lt.toISOString()).toBe('2026-07-27T10:30:00.000Z');
    // Flipped to failed with a completedAt + explanatory summary, and only while still running.
    const arg = mockUpdateMany.mock.calls[0][0];
    expect(arg.where).toEqual({ id: { in: ['arar_A', 'arar_B'] }, status: 'running' });
    expect(arg.data.status).toBe('failed');
    expect(arg.data.completedAt).toEqual(now);
    expect(String(arg.data.summaryMd)).toMatch(/swept/i);
  });

  it('is a no-op (returns 0) when nothing matches', async () => {
    mockFindMany.mockResolvedValue([]);
    expect(await sweepStaleAgentReviews(new Date())).toBe(0);
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it('🔴 tears down the agent of a swept run on an approved request (no decision will)', async () => {
    mockFindMany.mockResolvedValue([{ id: 'arar_A', publishRequestId: PUBREQ }]);
    mockUpdateMany.mockResolvedValue({ count: 1 });
    mockRequestFindUnique.mockResolvedValue({ status: 'approved' });
    mockReportFindFirst.mockImplementation(async (a: any) =>
      a?.where?.status === 'running' ? null : { id: 'arar_A' }
    );
    await sweepStaleAgentReviews(new Date());
    expect(tornDownWrites()).toHaveLength(1);
    expect(tornDownWrites()[0][0].where).toEqual({ publishRequestId: PUBREQ, status: 'running' });
  });

  it('leaves a pending request alone', async () => {
    mockFindMany.mockResolvedValue([{ id: 'arar_A', publishRequestId: PUBREQ }]);
    mockUpdateMany.mockResolvedValue({ count: 1 });
    mockRequestFindUnique.mockResolvedValue({ status: 'pending' });
    mockReportFindFirst.mockImplementation(async (a: any) =>
      a?.where?.status === 'running' ? null : { id: 'arar_A' }
    );
    await sweepStaleAgentReviews(new Date());
    expect(tornDownWrites()).toHaveLength(0);
  });

  it('leaves a decided request with another run still running alone', async () => {
    mockFindMany.mockResolvedValue([{ id: 'arar_A', publishRequestId: PUBREQ }]);
    mockUpdateMany.mockResolvedValue({ count: 1 });
    mockRequestFindUnique.mockResolvedValue({ status: 'approved' });
    mockReportFindFirst.mockResolvedValue({ id: 'arar_NEWER' });
    await sweepStaleAgentReviews(new Date());
    expect(tornDownWrites()).toHaveLength(0);
  });

  // Civitai-side only: the Job deadline lives in another repo, so this cannot see it drift.
  // It pins the two bounds this repo owns against the deadline they were sized for (60m).
  it('keeps the callback token TTL above a 60m deadline and below the sweeper', () => {
    expect(STALE_AGENT_REVIEW_RUNNING_MS).toBe(90 * 60 * 1000);
    expect(AGENT_CALLBACK_TOKEN_TTL_SECONDS).toBe(75 * 60);
    expect(STALE_AGENT_REVIEW_RUNNING_MS).toBeGreaterThan(AGENT_CALLBACK_TOKEN_TTL_SECONDS * 1000);
  });
});
