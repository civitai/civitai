import { Prisma } from '@prisma/client';
import { chunk } from 'lodash-es';
import { nonCommercialBaseModels } from '~/server/common/constants';

type Db = Pick<Prisma.TransactionClient, '$executeRaw'>;

// Version `mv` is on a non-commercial base model: getEffectiveCommercialUse makes its license
// [None], as the version's page shows, whatever its model stores.
const onNonCommercialBase = Prisma.sql`mv."baseModel" = ANY(ARRAY[${Prisma.join(
  nonCommercialBaseModels
)}]::text[])`;

/**
 * Sets a partner's run URLs, keeping only the versions whose license lets a partner rent or sell
 * them: the model allows Rent or Sell, and the version is not on a non-commercial base model.
 */
export async function upsertPartnerRunStrategies(
  db: Db,
  partnerId: number,
  entries: { modelVersionId: number; runUrl: string }[]
) {
  for (const batch of chunk(entries, 1000)) {
    await db.$executeRaw`
      INSERT INTO "RunStrategy" ("modelVersionId", "url", "partnerId")
      SELECT "modelVersionId", "url", "partnerId"
      FROM (
        VALUES ${Prisma.join(
          batch.map(
            ({ modelVersionId, runUrl }) => Prisma.sql`(${modelVersionId}, ${runUrl}, ${partnerId})`
          )
        )}
      ) t ("modelVersionId", "url", "partnerId")
      JOIN "ModelVersion" mv ON mv.id = t."modelVersionId"
      JOIN "Model" m ON m.id = mv."modelId"
      WHERE m."allowCommercialUse" && ARRAY['Rent'::"CommercialUse", 'Sell'::"CommercialUse"]
        AND NOT ${onNonCommercialBase}
      ON CONFLICT ("partnerId", "modelVersionId") DO UPDATE SET "url" = excluded."url"
    `;
  }
}

/**
 * Brings on-demand partners' run URLs in line with the OnDemandRunStrategy view: adds the rows
 * changed since `since` and removes the ones the view no longer holds. The view checks the model's
 * stored license only, so a version on a non-commercial base is left out here too, and any
 * partner's existing row on one is removed, except for a personal partner, which the view already
 * lets through whatever the license.
 */
export async function syncOnDemandRunStrategies(db: Db, since: Date) {
  await db.$executeRaw`
    INSERT INTO "RunStrategy" ("partnerId", "modelVersionId", "url")
    SELECT s."partnerId", s."modelVersionId", s."url"
    FROM "OnDemandRunStrategy" s
    JOIN "Partner" p ON p.id = s."partnerId"
    JOIN "ModelVersion" mv ON mv.id = s."modelVersionId"
    WHERE (s."modelVersionLastUpdated" >= ${since} OR s."partnerCreatedAt" >= ${since})
      AND (p.personal OR NOT ${onNonCommercialBase})
    ON CONFLICT ("partnerId", "modelVersionId") DO UPDATE SET "url" = excluded."url"
  `;

  await db.$executeRaw`
    DELETE FROM "RunStrategy" t
    USING "Partner" p, "ModelVersion" mv
    WHERE p.id = t."partnerId"
      AND mv.id = t."modelVersionId"
      AND (
        (
          p."onDemand" = TRUE
          AND NOT EXISTS (
            SELECT 1 FROM "OnDemandRunStrategy"
            WHERE "modelVersionId" = t."modelVersionId" AND "partnerId" = t."partnerId"
          )
        )
        -- On-demand or not: rows written before the upsert skipped non-commercial bases remain.
        OR (NOT p.personal AND ${onNonCommercialBase})
      )
  `;
}
