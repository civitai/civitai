import type { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { chunk } from 'lodash-es';
import { nonCommercialBaseModels } from '~/server/common/constants';

/**
 * Sets a partner's run URLs, keeping only the versions whose license lets a partner rent or sell
 * them: the model allows Rent or Sell, and the version is not on a non-commercial base model
 * (getEffectiveCommercialUse turns those into [None], as the version's page shows).
 */
export async function upsertPartnerRunStrategies(
  db: Pick<PrismaClient, '$executeRaw'>,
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
        AND NOT (mv."baseModel" = ANY(ARRAY[${Prisma.join(nonCommercialBaseModels)}]::text[]))
      ON CONFLICT ("partnerId", "modelVersionId") DO UPDATE SET "url" = excluded."url"
    `;
  }
}
