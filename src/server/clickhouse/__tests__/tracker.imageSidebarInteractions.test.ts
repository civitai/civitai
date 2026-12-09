import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { insertMock } = vi.hoisted(() => ({ insertMock: vi.fn(async () => undefined) }));

vi.mock('~/env/other', () => ({ isProd: false, isDev: true }));
vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  clickhouse: { insert: insertMock },
}));

import { Tracker } from '../tracker';

const migration = fs.readFileSync(
  path.resolve(__dirname, '../migrations/2026-12-07-image-sidebar-interactions.sql'),
  'utf-8'
);

describe('Tracker.imageSidebarInteractions', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  // A row column the table lacks fails the insert; one the table has but the row lacks gets its
  // default, so the rows must carry exactly the migration's columns other than `time`.
  it("writes a batch as one insert of the migration's columns, with userId from the session", async () => {
    const tracker = new Tracker(undefined, undefined, { user: { id: 42 } } as never);
    await tracker.imageSidebarInteractions([
      { imageId: 7, card: 'generationData', action: 'copyAll' },
      { imageId: 7, card: 'tags', action: 'click', targetId: 9, userId: 1 } as never,
    ]);

    expect(insertMock).toHaveBeenCalledTimes(1);
    const [{ table, values }] = insertMock.mock.calls[0] as unknown as [
      { table: string; values: Record<string, unknown>[] }
    ];
    expect(values).toEqual([
      { userId: 42, imageId: 7, card: 'generationData', action: 'copyAll', tab: '', targetId: 0 },
      { userId: 42, imageId: 7, card: 'tags', action: 'click', tab: '', targetId: 9 },
    ]);

    const [, tableName, body] =
      migration.match(/CREATE TABLE IF NOT EXISTS default\.(\w+)\s*\(([\s\S]*?)\)\s*ENGINE/) ?? [];
    const columns = (body ?? '')
      .split(',')
      .map((column) => column.trim().split(/\s+/)[0])
      .filter((column) => column && column !== 'time');
    expect(table).toBe(tableName);
    expect(Object.keys(values[0]).sort()).toEqual(columns.sort());
  });
});
