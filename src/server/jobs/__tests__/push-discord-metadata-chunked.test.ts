import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// push-discord-metadata looks up every user active since its last run. A single `IN (...)` over
// all of them exceeds Postgres' 32,767 bind-variable limit once the list is large enough, the
// query throws, the last-run marker never advances, and the list only grows. The lookup must be
// issued in chunks that each stay under the limit and together cover every active user once.

const { state, mockDbRead, mockDbWrite, mockPushMetadata } = vi.hoisted(() => {
  const state = {
    modelUserIds: [] as number[],
    userQueries: [] as { sql: string; values: unknown[] }[],
    lastUpdateWrites: 0,
  };
  return {
    state,
    mockDbRead: {
      $queryRaw: vi.fn(),
    },
    mockDbWrite: {
      keyValue: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => {
          state.lastUpdateWrites++;
        }),
      },
    },
    mockPushMetadata: vi.fn(async () => undefined),
  };
});

vi.mock('~/server/db/client', () => ({ dbRead: mockDbRead, dbWrite: mockDbWrite }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: undefined }));
vi.mock('~/server/integrations/discord', () => ({
  discord: { pushMetadata: mockPushMetadata },
}));

import { pushDiscordMetadata } from '~/server/jobs/push-discord-metadata';

const BIND_VARIABLE_LIMIT = 32_767;

beforeEach(() => {
  state.userQueries = [];
  state.lastUpdateWrites = 0;
  mockPushMetadata.mockClear();
  mockDbRead.$queryRaw.mockReset();
  mockDbRead.$queryRaw.mockImplementation(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(strings, ...values);
      if (query.sql.includes('FROM "Model"')) {
        return state.modelUserIds.map((userId) => ({ userId, last_upload: new Date(0) }));
      }
      if (query.values.length > BIND_VARIABLE_LIMIT) {
        throw new Error(
          `too many bind variables in prepared statement, expected maximum of ${BIND_VARIABLE_LIMIT}, received ${query.values.length}`
        );
      }
      state.userQueries.push({ sql: query.sql, values: query.values });
      // Every looked-up user has a linked Discord account, so each one is pushed.
      return (query.values as number[]).map((id) => ({
        username: `user-${id}`,
        user_id: id,
        access_token: 'a',
        refresh_token: 'r',
        expires_at: 0,
        user_since: new Date(0),
        models_uploaded: 0,
        rank: null,
      }));
    }
  );
});

async function runJob() {
  await pushDiscordMetadata.run({} as Parameters<typeof pushDiscordMetadata.run>[0]).result;
}

describe('push-discord-metadata user lookup', () => {
  it('splits a large active-user list into bounded queries covering every id exactly once', async () => {
    // Distinct, non-contiguous ids, well past the bind-variable limit.
    const ids = Array.from({ length: 40_003 }, (_, i) => 7 + i * 3);
    state.modelUserIds = ids;

    await runJob();

    expect(state.userQueries.length).toBeGreaterThan(1);
    for (const query of state.userQueries) {
      expect(query.values.length).toBeGreaterThan(0);
      expect(query.values.length).toBeLessThanOrEqual(5_000);
    }
    const queried = state.userQueries.flatMap((q) => q.values as number[]);
    expect(queried).toHaveLength(ids.length);
    expect(new Set(queried)).toEqual(new Set(ids));

    expect(mockPushMetadata).toHaveBeenCalledTimes(ids.length);
    expect(state.lastUpdateWrites).toBe(1);
  });

  it('issues a single query for a small list', async () => {
    state.modelUserIds = [11, 23, 42];

    await runJob();

    expect(state.userQueries.map((q) => q.values)).toEqual([[11, 23, 42]]);
    expect(mockPushMetadata).toHaveBeenCalledTimes(3);
    expect(state.lastUpdateWrites).toBe(1);
  });

  it('does not advance the last-run marker when a lookup fails', async () => {
    state.modelUserIds = [11, 23, 42];
    mockDbRead.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('').includes('FROM "Model"')) {
        return state.modelUserIds.map((userId) => ({ userId, last_upload: new Date(0) }));
      }
      throw new Error('lookup failed');
    });

    await expect(runJob()).rejects.toThrow('lookup failed');
    expect(state.lastUpdateWrites).toBe(0);
  });
});
