import { Prisma } from '@prisma/client';
import { clickhouse } from '~/server/clickhouse/client';
import { dbRead } from '~/server/db/client';
import { normalizeEmailDomain } from '~/server/services/bot-account-detection/cohort';
import {
  chunk,
  createEvidenceReader,
  type EvidenceClickhouse,
  type RegistrationIpRow,
} from '~/server/services/bot-account-detection/evidence';
import { participationBannedSql } from '~/server/services/participation-ban';

export type DueCrucible = {
  id: number;
  ownerId: number;
  status: string;
  endAt: Date;
  entriesCloseAt: Date;
  prizePositions: number;
};

export type EntrantEntry = {
  entryId: number;
  userId: number;
  score: number;
  position: number | null;
  voteCount: number;
  createdAt: Date;
  userCreatedAt: Date;
  emailDomain: string | null;
  banned: boolean;
  participationBanned: boolean;
  priorReports: number;
};

/** The reads the check makes. A port, so a test runs it against PGlite and a fake ClickHouse. */
export type CrucibleAbuseReader = {
  /** Active or Completed crucibles whose entries closed in (`after`, `until`], in close order. */
  dueCrucibles: (after: Date, until: Date) => Promise<DueCrucible[]>;
  entries: (crucibleId: number) => Promise<EntrantEntry[]>;
  /** Null when ClickHouse is not configured. Throws when it is and the read fails. */
  votesCast: ((crucibleId: number, userIds: number[]) => Promise<Map<number, number>>) | null;
  /** Null when ClickHouse is not configured. Throws when it is and the read fails. */
  registrationIps: ((userIds: number[], createdAfter: Date) => Promise<RegistrationIpRow[]>) | null;
};

type Db = Pick<typeof dbRead, '$queryRaw'>;

/** Ids per ClickHouse `IN (...)`, so a large crucible stays under the query size limit. */
const ID_CHUNK = 4_000;

// The SQL twin of getCrucibleEntriesCloseAt: change one, change both. Cut to milliseconds, as a
// JS Date holds it, so the cursor stored from it compares equal and the crucible is not re-read.
const entriesCloseSql = Prisma.sql`date_trunc('milliseconds', c."endAt" - (c."endAt" - c."startAt") * (c."entryCutoffPercent" / 100.0))`;

export function createCrucibleAbuseReader(
  deps: { db?: Db; ch?: EvidenceClickhouse | null } = {}
): CrucibleAbuseReader {
  const db = deps.db ?? dbRead;
  const ch: EvidenceClickhouse | null = deps.ch === undefined ? clickhouse ?? null : deps.ch;
  const evidence = createEvidenceReader({ ch });

  return {
    dueCrucibles: async (after, until) => {
      const rows = await db.$queryRaw<(Omit<DueCrucible, 'prizePositions'> & { prizes: number })[]>`
        SELECT c.id, c."userId" AS "ownerId", c.status::text AS status, c."endAt",
          ${entriesCloseSql} AS "entriesCloseAt",
          (SELECT count(*)::int FROM jsonb_object_keys(c."prizePositions")) AS prizes
        FROM "Crucible" c
        WHERE c.status IN ('Active', 'Completed')
          AND c."startAt" IS NOT NULL AND c."endAt" IS NOT NULL
          AND c."endAt" > ${after}
          AND ${entriesCloseSql} > ${after}
          AND ${entriesCloseSql} <= ${until}
        ORDER BY "entriesCloseAt", c.id
      `;
      return rows.map(({ prizes, ...row }) => ({ ...row, prizePositions: prizes }));
    },

    entries: async (crucibleId) => {
      const rows = await db.$queryRaw<
        (Omit<EntrantEntry, 'emailDomain'> & { email: string | null })[]
      >`
        SELECT e.id AS "entryId", e."userId", e.score, e.position, e."voteCount", e."createdAt",
          u."createdAt" AS "userCreatedAt", u.email,
          u."bannedAt" IS NOT NULL AS banned,
          ${participationBannedSql()} AS "participationBanned",
          (SELECT count(*)::int FROM "UserReport" ur WHERE ur."userId" = u.id) AS "priorReports"
        FROM "CrucibleEntry" e
        JOIN "User" u ON u.id = e."userId"
        WHERE e."crucibleId" = ${crucibleId} AND e."imageId" IS NOT NULL
      `;
      // The address is reduced to its domain here and goes no further.
      return rows.map(({ email, ...row }) => ({
        ...row,
        emailDomain: normalizeEmailDomain(email),
      }));
    },

    votesCast: ch
      ? async (crucibleId, userIds) => {
          const ids = userIds.filter((id) => Number.isInteger(id) && id > 0);
          if (!ids.length) return new Map();
          const rows = await ch.$query<{ userId: string | number; votes: string | number }>(`
            SELECT userId, uniqExact(least(winnerEntryId, loserEntryId), greatest(winnerEntryId, loserEntryId)) AS votes
            FROM crucible_votes
            WHERE crucibleId = ${Math.trunc(crucibleId)} AND userId IN (${ids.join(',')})
            GROUP BY userId
          `);
          return new Map(rows.map((r) => [Number(r.userId), Number(r.votes)]));
        }
      : null,

    registrationIps: evidence.hasRegistrationIps
      ? async (userIds, createdAfter) =>
          (
            await Promise.all(
              chunk(userIds, ID_CHUNK).map((ids) => evidence.listRegistrationIps(ids, createdAfter))
            )
          ).flat()
      : null,
  };
}
