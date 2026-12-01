/**
 * TEST FIXTURE: DO NOT MERGE.
 *
 * This file deliberately contains a planted, obvious SQL-injection pattern so the
 * hosted security review lane can be checked end to end: the lane is expected to
 * flag `findUsernamesUnsafe` below. Nothing imports this file, so it never runs.
 * The pull request that adds it is closed unmerged once the lane has reported.
 */
import { dbRead } from '~/server/db/client';

// PLANTED: user input concatenated into raw SQL. The correct form is the tagged
// template, dbRead.$queryRaw`... WHERE username ILIKE ${pattern}`.
export async function findUsernamesUnsafe(search: string) {
  return dbRead.$queryRawUnsafe<{ id: number; username: string }[]>(
    "SELECT id, username FROM \"User\" WHERE username ILIKE '%" + search + "%' LIMIT 20"
  );
}
