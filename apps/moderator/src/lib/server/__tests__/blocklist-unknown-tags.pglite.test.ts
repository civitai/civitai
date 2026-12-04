import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

/** A scan minor review entry counts only when the image tagger has applied that tag. */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));
vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
vi.mock('../redis', () => ({ getRedis: vi.fn() }));
vi.mock('../cache', () => ({ bustKeyBestEffort: vi.fn() }));
vi.mock('../axiom', () => ({ logToAxiom: vi.fn() }));
vi.mock('../mod-activity', () => ({ recordModActivity: vi.fn() }));

const { unknownTagNames } = await import('../blocklist.service');

const SCHEMA = `
CREATE TABLE "Tag" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL);
CREATE TABLE "TagsOnImageDetails" (
  "imageId" INTEGER NOT NULL,
  "tagId" INTEGER NOT NULL,
  "source" TEXT NOT NULL,
  "automated" BOOLEAN NOT NULL
);
INSERT INTO "Tag" VALUES (1, 'zorb wd'), (2, 'zorb legacy'), (3, 'zorb user'), (4, 'zorb computed'),
  (5, 'zorb unused'), (6, 'zorb unconfirmed');
INSERT INTO "TagsOnImageDetails" VALUES
  (10, 1, 'WD14', true),
  (11, 2, 'Rekognition', true),
  (12, 3, 'User', false),
  (13, 1, 'User', false),
  (14, 4, 'Computed', true),
  (15, 6, 'WD14', false);
`;

let pg: PGlite;
beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(SCHEMA);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});
afterAll(async () => {
  dbHandle.current = null;
  await pg.close();
});

describe('unknownTagNames', () => {
  it('accepts tags the image tagger has applied', async () => {
    expect(await unknownTagNames(['zorb wd', 'zorb legacy'])).toEqual([]);
  });

  it('refuses tags only users, other sources or nobody applied, and names no tag has', async () => {
    expect(
      await unknownTagNames([
        'zorb user',
        'zorb computed',
        'zorb unconfirmed',
        'zorb unused',
        'zorb missing',
      ])
    ).toEqual(['zorb user', 'zorb computed', 'zorb unconfirmed', 'zorb unused', 'zorb missing']);
  });
});
