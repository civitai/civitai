import type { PGlite } from '@electric-sql/pglite';

/**
 * Wraps `pg` so `race.sql`, when set, runs once just before the next tag write (`upsert_tag_on_image`) and is then
 * cleared. A test asserts `race.sql` is null afterwards, which fails if the write never ran or was renamed.
 */
export const raceBeforeTagWrite = (pg: PGlite, race: { sql: string | null }): PGlite =>
  new Proxy(pg, {
    get(target, key, receiver) {
      if (key !== 'query') return Reflect.get(target, key, receiver);
      return async (text: string, params?: unknown[]) => {
        if (race.sql && /upsert_tag_on_image/.test(text)) {
          const sql = race.sql;
          race.sql = null;
          await target.exec(sql);
        }
        return target.query(text, params);
      };
    },
  });
