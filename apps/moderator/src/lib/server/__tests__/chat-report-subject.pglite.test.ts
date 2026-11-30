import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_REPORT_CASES, chatReportCandidates } from '@civitai/shared/report-subjects.fixtures';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { chatReportSubject } from '../report-entities';

let db: PGlite;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let kysely: Kysely<any>;

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "Report" ("id" INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, "alsoReportedBy" INTEGER[] NOT NULL DEFAULT '{}');
    CREATE TABLE "ChatMember" ("chatId" INTEGER NOT NULL, "userId" INTEGER NOT NULL);
    CREATE TABLE "ChatReport" ("reportId" INTEGER NOT NULL, "chatId" INTEGER NOT NULL);
  `);
  kysely = new Kysely({ dialect: pgliteDialect(db) });
});

afterEach(async () => {
  await db.close();
});

async function concerns(reportId: number, userId: number) {
  const row = await kysely
    .selectFrom('Report as r')
    .innerJoin('ChatReport as cr', 'cr.reportId', 'r.id')
    .select(chatReportSubject('cr.chatId', 'r', userId).as('concerns'))
    .where('r.id', '=', reportId)
    .executeTakeFirst();
  return row?.concerns === true;
}

describe('chatReportSubject', () => {
  it.each(CHAT_REPORT_CASES)('$name', async (c) => {
    await db.query(`INSERT INTO "Report" ("id","userId","alsoReportedBy") VALUES (1,$1,$2)`, [
      c.reporter,
      c.alsoReportedBy ?? [],
    ]);
    await db.query(`INSERT INTO "ChatReport" ("reportId","chatId") VALUES (1,1)`);
    for (const member of c.members)
      await db.query(`INSERT INTO "ChatMember" ("chatId","userId") VALUES (1,$1)`, [member]);

    for (const userId of chatReportCandidates(c))
      expect(await concerns(1, userId), `user ${userId}`).toBe(c.subjects.includes(userId));
  });
});
