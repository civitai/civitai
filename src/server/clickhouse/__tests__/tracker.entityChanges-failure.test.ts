import type * as ClickhouseClient from '~/server/clickhouse/client';
import type { EntityChangeRow } from '~/server/common/entity-change.constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The change audit is written after the save commits, so a lost write must leave an error log that
// names the entity and field (and never the values): the moderation record relies on it.

const { insert, isFlipt, logToAxiom } = vi.hoisted(() => ({
  insert: vi.fn(),
  isFlipt: vi.fn(),
  logToAxiom: vi.fn(),
}));

vi.mock('~/env/other', () => ({ isProd: false, isDev: true }));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () => null),
}));
vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseClient>()),
  clickhouse: { insert },
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isFlipt,
}));
vi.mock('~/server/logging/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logToAxiom,
}));

import { Tracker } from '~/server/clickhouse/tracker';

const row: EntityChangeRow = {
  entityType: 'Model',
  entityId: 42,
  ownerId: 1,
  field: 'name',
  oldValue: '"secret old"',
  newValue: '"secret new"',
  truncated: 0,
  actorRole: 'moderator',
  reason: '',
  batchId: 'b',
};

const failureLog = () =>
  logToAxiom.mock.calls.find(([entry]) => entry.type === 'error')?.[0] as
    | { details: Record<string, unknown> }
    | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  isFlipt.mockResolvedValue(true);
});

describe('Tracker.entityChanges when the write fails', () => {
  it.each([
    [
      'the insert is rejected',
      () =>
        insert.mockRejectedValueOnce(
          new Error('Cannot parse input: parsed text: {"oldValue":"\\"secret old\\""}')
        ),
    ],
    ['the flag read throws', () => isFlipt.mockRejectedValueOnce(new Error('flipt down'))],
  ])('logs an error naming entity and field when %s', async (_label, fail) => {
    fail();

    await expect(new Tracker().entityChanges([row])).resolves.toBeUndefined();

    const log = failureLog();
    expect(log?.details).toMatchObject({
      table: 'entityChangeEvents',
      rows: [{ entityType: 'Model', entityId: 42, field: 'name' }],
    });
    expect(JSON.stringify(log)).not.toContain('secret');
  });
});
