import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ModerationAdapters from '~/server/services/moderation-adapters';

vi.mock('~/server/services/moderation-adapters', async (importOriginal) => ({
  ...(await importOriginal<typeof ModerationAdapters>()),
  getModerationAdapter: vi.fn(),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { retryFailedTextModeration } from '~/server/jobs/text-moderation-retry';
import { TEXT_MODERATION_RETRY_LIMIT } from '~/server/jobs/text-moderation-retry.constants';
import { getModerationAdapter } from '~/server/services/moderation-adapters';
import {
  TEXT_SCAN_ENTITY_GONE,
  TEXT_SCAN_ENTITY_NOT_PUBLIC,
} from '~/server/services/text-scan/route';
import { resetTextScanRolloutCache } from '~/server/services/text-scan/mode';
import { REDIS_KEYS } from '~/server/redis/client';

const submit = vi.fn();
const adapter = {
  resolveContent: vi.fn(async (ids: number[]) => new Map(ids.map((id) => [id, 'text']))),
  submit,
};

/**
 * The text-scan prompt store at its boundary: served from its Redis cache, or, with `prompts` an
 * error, the cache read and the database read both failing.
 */
const promptStore = (
  prompts: Record<string, { id: number; key: string; content: string }> | Error
) => {
  redisMock.redis.packed.get.mockImplementation((async (key: string) => {
    if (key !== REDIS_KEYS.CACHES.TEXT_SCAN_PROMPTS) return null;
    if (prompts instanceof Error) throw prompts;
    return { data: prompts, cachedAt: Date.now() };
  }) as never);
};
const CSAM_PROMPT = (content: string) => ({
  'label:csam': { id: 3, key: 'label:csam', content },
});

beforeEach(() => {
  vi.clearAllMocks();
  promptStore(CSAM_PROMPT('CSAM DEF'));
  vi.mocked(getModerationAdapter).mockReturnValue(adapter);
  dbMock.dbRead.entityModeration.findMany.mockResolvedValue([
    { id: 101, entityType: 'Model', entityId: 1, status: 'Pending' },
    { id: 102, entityType: 'Model', entityId: 2, status: 'Failed' },
  ]);
});

const run = () => retryFailedTextModeration.run().result;

describe('retryFailedTextModeration', () => {
  it('deletes the row of an entity the scan reports as no longer scannable', async () => {
    submit.mockImplementation(async ({ entityId }) =>
      entityId === 1 ? TEXT_SCAN_ENTITY_GONE : { id: 'wf-2' }
    );

    expect(await run()).toMatchObject({ retried: 1, missing: 1, errors: 0 });
    expect(dbMock.dbWrite.entityModeration.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [101] } },
    });
  });

  // A rating floor reads the row's verdict whatever its status, so a not-public entity keeps it.
  it('keeps the row of a not-public entity and stops retrying it, without touching its verdict', async () => {
    submit.mockImplementation(async ({ entityId }) =>
      entityId === 1 ? TEXT_SCAN_ENTITY_NOT_PUBLIC : { id: 'wf-2' }
    );

    expect(await run()).toMatchObject({ retried: 1, missing: 0, notPublic: 1, errors: 0 });
    expect(dbMock.dbWrite.entityModeration.deleteMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.entityModeration.updateMany).toHaveBeenLastCalledWith({
      where: { id: { in: [101] } },
      data: { retryCount: 9, status: 'Failed' },
    });
  });

  it('deletes the row of an entity the resolver omits', async () => {
    adapter.resolveContent.mockResolvedValueOnce(new Map([[2, 'text']]));
    submit.mockResolvedValue({ id: 'wf-2' });

    expect(await run()).toMatchObject({ retried: 1, missing: 1, errors: 0 });
    expect(dbMock.dbWrite.entityModeration.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [101] } },
    });
  });

  it('still counts a declined submit as an error and keeps its row', async () => {
    submit.mockResolvedValue(null);

    expect(await run()).toMatchObject({ retried: 0, missing: 0, errors: 2 });
    expect(dbMock.dbWrite.entityModeration.deleteMany).not.toHaveBeenCalled();
  });

  // A scan still waiting in a slow queue is not stuck: resubmitting it at 30 minutes started a
  // second workflow per row and fed the queue it was waiting in. A row with no workflow has nothing
  // in flight and nothing else will clear it, so it is resent at 30 minutes.
  it('resends a Pending row with a workflow after 3 hours, and one without after 30 minutes', async () => {
    const now = new Date('2026-12-03T12:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
    type Branch = { status: unknown; workflowId?: unknown; updatedAt: { lte: Date } };
    const [{ where }] = dbMock.dbRead.entityModeration.findMany.mock.calls[0] as unknown as [
      { where: { OR: Branch[] } }
    ];
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const selected = (row: { workflowId: string | null; updatedAt: Date }) =>
      where.OR.some(
        (branch) =>
          branch.status === 'Pending' &&
          (branch.workflowId === undefined ||
            (branch.workflowId === null ? row.workflowId === null : row.workflowId !== null)) &&
          row.updatedAt <= branch.updatedAt.lte
      );

    expect({
      queuedTwoHours: selected({ workflowId: 'wf', updatedAt: minutesAgo(120) }),
      queuedOverThreeHours: selected({ workflowId: 'wf', updatedAt: minutesAgo(181) }),
      unsentTwentyMinutes: selected({ workflowId: null, updatedAt: minutesAgo(20) }),
      unsentOverThirtyMinutes: selected({ workflowId: null, updatedAt: minutesAgo(31) }),
    }).toEqual({
      queuedTwoHours: false,
      queuedOverThreeHours: true,
      unsentTwentyMinutes: false,
      unsentOverThirtyMinutes: true,
    });
  });
});

describe('review text while its scan cannot ask every label (civitai/civitai#10118)', () => {
  type Row = {
    id: number;
    entityType: string;
    entityId: number;
    status: string;
    retryCount: number;
  };
  let rows: Row[];
  /** A refused review-text submit spends one retry on its row, as the scan's skip path does. */
  let refused: boolean;

  const askable = (cause?: 'gate closed' | 'prompts unreadable') => {
    promptStore(cause === 'prompts unreadable' ? new Error('down') : CSAM_PROMPT('CSAM DEF'));
    // Behind a failed cache read the prompts come from the database, failing too.
    if (cause === 'prompts unreadable')
      dbMock.dbWrite.$queryRaw.mockRejectedValue(new Error('down'));
    redisMock.sysRedis.hGetAll.mockResolvedValue(
      (cause === 'gate closed' ? {} : { csam: 'review' }) as never
    );
    resetTextScanRolloutCache();
    refused = !!cause;
  };
  const said = () =>
    loggingMock.logToAxiom.mock.calls.filter(([entry]) =>
      String((entry as { message?: string }).message).startsWith('review text scan cannot ask')
    );

  beforeEach(() => {
    rows = [
      { id: 201, entityType: 'ServiceDealReview', entityId: 7, status: 'Failed', retryCount: 1 },
      { id: 202, entityType: 'Model', entityId: 3, status: 'Failed', retryCount: 1 },
      // Pending past its timeout: the job spends a retry on it before submitting, unless skipped.
      {
        id: 203,
        entityType: 'ServiceDealReviewReply',
        entityId: 8,
        status: 'Pending',
        retryCount: 1,
      },
    ];
    // The job's selection, rows oldest first: types left out, retries left, the first `take`.
    dbMock.dbRead.entityModeration.findMany.mockImplementation((async (args: {
      where: { entityType?: { notIn: string[] }; retryCount?: { lt: number } };
      take: number;
    }) =>
      rows
        .filter((r) => !args.where.entityType?.notIn.includes(r.entityType))
        .filter((r) => !args.where.retryCount || r.retryCount < args.where.retryCount.lt)
        .slice(0, args.take)
        .map(({ retryCount: _, ...r }) => r)) as never);
    dbMock.dbWrite.entityModeration.updateMany.mockImplementation((async (args: {
      where: { id: { in: number[] } };
      data: { retryCount: number | { increment: number }; status?: string };
    }) => {
      for (const row of rows.filter((r) => args.where.id.in.includes(r.id))) {
        const { retryCount, status } = args.data;
        row.retryCount =
          typeof retryCount === 'number' ? retryCount : row.retryCount + retryCount.increment;
        if (status) row.status = status;
      }
      return { count: args.where.id.in.length };
    }) as never);
    submit.mockImplementation(async ({ entityId }: { entityId: number }) => {
      const row = rows.find((r) => r.entityId === entityId)!;
      if (row.entityType !== 'Model' && refused) {
        row.retryCount++;
        return null;
      }
      return { id: `wf-${entityId}` };
    });
  });

  it.each(['gate closed', 'prompts unreadable'] as const)(
    '%s for more passes than the retry limit: other text is still retried, and the review text is retried once the labels return',
    async (cause) => {
      askable(cause);
      for (let pass = 0; pass < TEXT_MODERATION_RETRY_LIMIT + 2; pass++) {
        submit.mockClear();
        loggingMock.logToAxiom.mockClear();
        expect(await run()).toMatchObject({ processed: 1, retried: 1 });
        expect(submit.mock.calls.map(([args]) => args.entityId)).toEqual([3]);
        expect(said()).toHaveLength(1);
      }
      askable();
      submit.mockClear();
      expect(rows.map((r) => r.retryCount)).toEqual([1, 1, 1]);
      expect(await run()).toMatchObject({ processed: 3, retried: 3 });
      expect(submit.mock.calls.map(([args]) => args.entityId).sort()).toEqual([3, 7, 8]);
    }
  );

  it('a row whose retries are spent is not sent again', async () => {
    rows = [
      {
        id: 301,
        entityType: 'Model',
        entityId: 4,
        status: 'Failed',
        retryCount: TEXT_MODERATION_RETRY_LIMIT,
      },
      {
        id: 302,
        entityType: 'Model',
        entityId: 5,
        status: 'Failed',
        retryCount: TEXT_MODERATION_RETRY_LIMIT - 1,
      },
    ];
    askable();
    expect(await run()).toMatchObject({ processed: 1, retried: 1 });
    expect(submit.mock.calls.map(([args]) => args.entityId)).toEqual([5]);
  });

  it('a full batch of older rows of a type that is off for everyone does not hold other text back, and those rows are left untouched', async () => {
    rows = [
      ...Array.from({ length: 500 }, (_, i) => ({
        id: 1000 + i,
        entityType: 'Post',
        entityId: 1000 + i,
        status: i % 2 ? 'Failed' : 'Pending',
        retryCount: 1,
      })),
      { id: 202, entityType: 'Model', entityId: 3, status: 'Failed', retryCount: 1 },
    ];
    askable();
    const off = { ...adapter, isEnabled: async () => false, isDarkForAll: async () => true };
    vi.mocked(getModerationAdapter).mockImplementation((type) => (type === 'Post' ? off : adapter));

    expect(await run()).toMatchObject({ processed: 1, retried: 1, skipped: 0 });
    expect(submit.mock.calls.map(([args]) => args.entityId)).toEqual([3]);
    expect(rows.filter((r) => r.entityType === 'Post' && r.retryCount !== 1)).toEqual([]);
    expect(dbMock.dbWrite.entityModeration.updateMany).not.toHaveBeenCalled();
  });

  it('a type whose dark check fails is still queried, and its rows sent', async () => {
    rows = [
      { id: 501, entityType: 'Post', entityId: 20, status: 'Failed', retryCount: 1 },
      { id: 202, entityType: 'Model', entityId: 3, status: 'Failed', retryCount: 1 },
    ];
    askable();
    const unreadable = {
      ...adapter,
      isEnabled: async () => true,
      isDarkForAll: async () => {
        throw new Error('down');
      },
    };
    vi.mocked(getModerationAdapter).mockImplementation((type) =>
      type === 'Post' ? unreadable : adapter
    );

    expect(await run()).toMatchObject({ processed: 2, retried: 2, skipped: 0 });
    expect(submit.mock.calls.map(([args]) => args.entityId).sort()).toEqual([20, 3]);
  });

  it('a type off for only some entities is still queried, and its off rows skipped one by one', async () => {
    rows = [
      { id: 401, entityType: 'Post', entityId: 10, status: 'Failed', retryCount: 1 },
      { id: 402, entityType: 'Post', entityId: 11, status: 'Failed', retryCount: 1 },
    ];
    askable();
    vi.mocked(getModerationAdapter).mockReturnValue({
      ...adapter,
      isEnabled: async ({ entityId }) => entityId === 11,
      isDarkForAll: async () => false,
    });

    expect(await run()).toMatchObject({ processed: 2, retried: 1, skipped: 1 });
    expect(submit.mock.calls.map(([args]) => args.entityId)).toEqual([11]);
  });

  it('a full batch of older review rows does not hold other text back while the labels are out', async () => {
    rows = [
      ...Array.from({ length: 500 }, (_, i) => ({
        id: 1000 + i,
        entityType: 'ServiceDealReview',
        entityId: 1000 + i,
        status: 'Failed',
        retryCount: 1,
      })),
      { id: 202, entityType: 'Model', entityId: 3, status: 'Failed', retryCount: 1 },
    ];
    askable('gate closed');
    expect(await run()).toMatchObject({ processed: 1, retried: 1 });
    expect(submit.mock.calls.map(([args]) => args.entityId)).toEqual([3]);
  });
});
