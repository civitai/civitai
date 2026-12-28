import { createRequire } from 'module';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pushDiscordMetadata } from '~/server/jobs/push-discord-metadata';

// A single IN (...) over all active users exceeds the 32,767 bind-variable limit; the lookup
// must be chunked. Only process boundaries are faked: the database client (canonical mock),
// ClickHouse, and the HTTP transport the Discord REST client sends through.

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: undefined }));

// @discordjs/rest sends with its own copy of undici, not global fetch, so intercept that copy.
// undici is not a direct dependency, so type only the part of it this test uses.
type Dispatcher = object;
type MockInterceptor = {
  reply(
    statusCode: number,
    data: (opts: { body?: unknown }) => object,
    responseOptions?: { headers?: Record<string, string> }
  ): { persist(): void };
};
type MockAgent = Dispatcher & {
  disableNetConnect(): void;
  get(origin: string): {
    intercept(options: { path: RegExp; method: string }): MockInterceptor;
  };
  close(): Promise<void>;
};
type UndiciSubset = {
  MockAgent: new () => MockAgent;
  getGlobalDispatcher(): Dispatcher;
  setGlobalDispatcher(dispatcher: Dispatcher): void;
};
const requireFromHere = createRequire(import.meta.url);
const undici = createRequire(requireFromHere.resolve('@discordjs/rest'))('undici') as UndiciSubset;

const BIND_VARIABLE_LIMIT = 32_767;
const FAR_FUTURE = Math.floor(Date.UTC(2100, 0, 1) / 1000);

const state = {
  modelUserIds: [] as number[],
  // Users with a linked Discord account; the Account JOIN keeps only these.
  linkedUserIds: new Set<number>(),
  userQueries: [] as { sql: string; values: unknown[] }[],
  pushedUsernames: [] as string[],
};

let previousDispatcher: Dispatcher;
const agent = new undici.MockAgent();

beforeAll(() => {
  previousDispatcher = undici.getGlobalDispatcher();
  agent.disableNetConnect();
  agent
    .get('https://discord.com')
    .intercept({ path: /\/role-connection$/, method: 'PUT' })
    .reply(
      200,
      (opts: { body?: unknown }) => {
        state.pushedUsernames.push(JSON.parse(String(opts.body)).platform_username);
        return {};
      },
      { headers: { 'content-type': 'application/json' } }
    )
    .persist();
  undici.setGlobalDispatcher(agent);
});

afterAll(async () => {
  undici.setGlobalDispatcher(previousDispatcher);
  await agent.close();
});

beforeEach(() => {
  state.userQueries = [];
  state.pushedUsernames = [];
  state.linkedUserIds = new Set();
  dbMock.dbWrite.keyValue.upsert.mockReset();
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw.mockImplementation(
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
      return (query.values as number[])
        .filter((id) => state.linkedUserIds.has(id))
        .map((id) => ({
          username: `user-${id}`,
          user_id: id,
          access_token: 'a',
          refresh_token: 'r',
          expires_at: FAR_FUTURE,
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

const lastRunMarkerWrites = () => dbMock.dbWrite.keyValue.upsert.mock.calls.length;

describe('push-discord-metadata user lookup', () => {
  it('splits a large active-user list into bounded queries covering every id exactly once', async () => {
    // Distinct, non-contiguous ids, well past the bind-variable limit.
    const ids = Array.from({ length: 40_003 }, (_, i) => 7 + i * 3);
    state.modelUserIds = ids;
    // A sparse set of linked users spread across every chunk, including the last id.
    const linked = ids.filter((_, i) => i % 1_999 === 0 || i === ids.length - 1);
    state.linkedUserIds = new Set(linked);

    await runJob();

    expect(state.userQueries.length).toBeGreaterThan(1);
    for (const query of state.userQueries) {
      expect(query.values.length).toBeGreaterThan(0);
      expect(query.values.length).toBeLessThanOrEqual(5_000);
    }
    const queried = state.userQueries.flatMap((q) => q.values as number[]);
    expect(queried).toHaveLength(ids.length);
    expect(new Set(queried)).toEqual(new Set(ids));

    expect(state.pushedUsernames.sort()).toEqual(linked.map((id) => `user-${id}`).sort());
    expect(lastRunMarkerWrites()).toBe(1);
  });

  it('issues a single query for a small list', async () => {
    state.modelUserIds = [11, 23, 42];
    state.linkedUserIds = new Set([11, 42]);

    await runJob();

    expect(state.userQueries.map((q) => q.values)).toEqual([[11, 23, 42]]);
    expect(state.pushedUsernames.sort()).toEqual(['user-11', 'user-42']);
    expect(lastRunMarkerWrites()).toBe(1);
  });

  it('does not advance the last-run marker when a lookup fails', async () => {
    state.modelUserIds = [11, 23, 42];
    dbMock.dbRead.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('').includes('FROM "Model"')) {
        return state.modelUserIds.map((userId) => ({ userId, last_upload: new Date(0) }));
      }
      throw new Error('lookup failed');
    });

    await expect(runJob()).rejects.toThrow('lookup failed');
    expect(lastRunMarkerWrites()).toBe(0);
  });
});
