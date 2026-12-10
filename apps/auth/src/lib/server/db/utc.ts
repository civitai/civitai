import pg from 'pg';
import { parseTimestampAsUtc } from '@civitai/db/kysely';

// `timestamp without time zone` columns hold UTC wall time: the main app and the runner read them
// that way. pg's defaults would send a Date and read one back in the host's zone instead.

/** The hub pool's parsers: a `timestamp` reads as the UTC instant it holds; every other type as pg's. */
export const hubTypes: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    oid === pg.types.builtins.TIMESTAMP && format !== 'binary'
      ? parseTimestampAsUtc
      : pg.types.getTypeParser(oid, format)) as pg.CustomTypesConfig['getTypeParser'],
};

/** Date parameters go to Postgres as UTC. pg holds this per process, not per pool. */
export function sendDatesAsUtc(): void {
  pg.defaults.parseInputDatesAsUTC = true;
}
