import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/env/other', () => ({ isProd: true, isDev: false }));

import { Tracker } from '../tracker';

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, file), 'utf-8');

async function rowsFor(values: Record<string, unknown>) {
  const tracker = new Tracker(undefined, undefined, null as never);
  const rows: { table: string; row: object }[] = [];
  tracker.onSend = (table, row) => rows.push({ table, row });
  await tracker.view({
    type: 'ModelView',
    entityType: 'Model',
    entityId: 7,
    ...values,
  } as Parameters<Tracker['view']>[0]);
  return rows;
}

describe('Tracker.view and modelViewSources', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 202 }))
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes the view and one row of the columns the table expects', async () => {
    const rows = await rowsFor({ details: { source: 'search' } });
    expect(rows.map((r) => r.table)).toEqual(['views', 'modelViewSources']);
    expect(rows[1].row).toEqual({ modelId: 7, source: 'search' });

    const ddl = read('../migrations/2026-12-30-model-view-sources.sql');
    const body = /CREATE TABLE IF NOT EXISTS default\.modelViewSources\s*\(([\s\S]*?)\n\)/.exec(
      ddl
    )?.[1];
    const required = (body ?? '')
      .split(',\n')
      .filter((column) => !/ DEFAULT /.test(column))
      .map((column) => /`(\w+)`/.exec(column)?.[1]);
    expect(Object.keys(rows[1].row)).toEqual(required);
  });

  it.each([
    ['no details', {}],
    ['an unknown source', { details: { source: 'nowhere' } }],
    ['another entity', { type: 'PostView', entityType: 'Post', details: { source: 'search' } }],
    ['a fractional id', { entityId: 7.5, details: { source: 'search' } }],
    ['an id past Int32', { entityId: 2 ** 31, details: { source: 'search' } }],
  ])('writes only the view for %s', async (_, values) => {
    expect((await rowsFor(values)).map((r) => r.table)).toEqual(['views']);
  });

  it('keeps the Go port on the same list of sources', async () => {
    const { MODEL_VIEW_SOURCES } = await import('~/shared/constants/model-view-source.constants');
    const go = read('../../../../apps/beacon-go/internal/beacon/schema.go');
    const list = /modelViewSources = set\(([\s\S]*?)\)/.exec(go)?.[1] ?? '';
    expect([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([...MODEL_VIEW_SOURCES]);
  });
});
