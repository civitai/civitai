import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  poiModelVisibleSql,
  poiModelVisibleToColumnSql,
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
