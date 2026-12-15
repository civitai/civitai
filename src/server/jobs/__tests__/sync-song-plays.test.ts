import { beforeEach, expect, test, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

const { mockExec, mockIsFlipt } = vi.hoisted(() => ({ mockExec: vi.fn(), mockIsFlipt: vi.fn() }));

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: { $exec: mockExec } }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: mockIsFlipt,
}));

import { syncSongPlaysJob } from '~/server/jobs/sync-song-plays';

const run = () => syncSongPlaysJob.run({}).result;

beforeEach(() => {
  mockExec.mockReset();
  mockIsFlipt.mockReset();
});

test('queues the sync-song-plays manual event every five minutes', async () => {
  mockIsFlipt.mockResolvedValue(false);

  await run();

  expect(syncSongPlaysJob.cron).toBe('*/5 * * * *');
  expect(mockExec).toHaveBeenCalledTimes(1);
  const sql = (mockExec.mock.calls[0][0] as TemplateStringsArray).join('');
  expect(sql).toContain("INSERT INTO kafka.manual_events VALUES (now(), 'sync-song-plays', '{}')");
  expect(mockIsFlipt).toHaveBeenCalledWith('disable-app-entity-metrics');
});

test('queues nothing while the app entity metrics brake is on', async () => {
  mockIsFlipt.mockResolvedValue(true);

  await run();

  expect(mockExec).not.toHaveBeenCalled();
});
