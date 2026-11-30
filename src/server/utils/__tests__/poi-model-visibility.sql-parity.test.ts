import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  poiModelVisibleSql,
  poiModelVisibleToColumnSql,
  postModelVisibleSql,
  postModelVisibleToColumnSql,
} from '~/server/utils/poi-model-visibility';

/** The column-based twin must see exactly what the parameter form sees, for every non-moderator. */
const OWNER = 7;
const STRANGER = 8;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int, poi boolean);
    INSERT INTO "Model" VALUES
      (1, ${OWNER}, true), (2, ${OWNER}, false), (3, ${OWNER}, NULL),
      (4, NULL, true), (5, ${STRANGER}, true);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int);
    INSERT INTO "ModelVersion" SELECT id * 10, id FROM "Model";
    -- Post id = author * 100 + model id; model id 0 is a post on no model.
    CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int, "modelVersionId" int);
    INSERT INTO "Post" SELECT a * 100 + m, a, NULLIF(m * 10, 0)
      FROM (VALUES (${OWNER}), (${STRANGER}), (3)) au(a), generate_series(0, 5) m;
    CREATE TABLE viewer (id int PRIMARY KEY);
    INSERT INTO viewer VALUES (${OWNER}), (${STRANGER});
  `);
});
afterAll(() => db.close());

const ids = (rows: { id: number }[]) => rows.map((r) => r.id).sort((a, b) => a - b);

describe('poiModelVisibleToColumnSql', () => {
  it.each([OWNER, STRANGER])(
    'shows viewer %i the same models as poiModelVisibleSql',
    async (viewerId) => {
      const param = poiModelVisibleSql('m', { id: viewerId });
      const byParam = await db.query<{ id: number }>(
        `SELECT m.id FROM "Model" m WHERE ${param.text}`,
        param.values
      );
      const byColumn = await db.query<{ id: number }>(
        `SELECT m.id FROM "Model" m JOIN viewer v ON v.id = ${viewerId}
       WHERE ${poiModelVisibleToColumnSql('m', 'v.id')}`
      );
      expect(ids(byColumn.rows)).toEqual(ids(byParam.rows));
      // Control: the fixture does separate the two viewers.
      expect(ids(byParam.rows)).toEqual(viewerId === OWNER ? [1, 2, 3] : [2, 3, 5]);
    }
  );
});

describe('postModelVisibleToColumnSql', () => {
  it.each([OWNER, STRANGER, 3])(
    'shows viewer %i the same posts as postModelVisibleSql',
    async (viewerId) => {
      const param = postModelVisibleSql('p', { id: viewerId });
      const byParam = await db.query<{ id: number }>(
        `SELECT p.id FROM "Post" p WHERE ${param.text}`,
        param.values
      );
      const byColumn = await db.query<{ id: number }>(
        `SELECT p.id FROM "Post" p JOIN (SELECT ${viewerId} id) v ON TRUE
         WHERE ${postModelVisibleToColumnSql('p', 'v.id')}`
      );
      expect(ids(byColumn.rows)).toEqual(ids(byParam.rows));
      // Control: a stranger's post on a poi model is hidden from viewer 3, its own is not.
      expect(ids(byParam.rows).includes(viewerId * 100 + 1)).toBe(true);
      if (viewerId === 3) expect(ids(byParam.rows)).not.toContain(STRANGER * 100 + 1);
    }
  );
});
