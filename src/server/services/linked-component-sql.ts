import { Prisma } from '@prisma/client';
import { paidAccessLiveSql } from '~/server/services/paid-access-sql';
import { weightsLockedSql } from '~/server/utils/weights-locked-sql';

/**
 * The version in `versionId` may be shown as a linked component in a listing: a signed-out visitor
 * could download it. These are `resolveVersionDownloadAccess`' version gates as they apply to that
 * visitor, minus its sign-in requirement. Listings are cached across viewers, so the owner, a
 * moderator or a buyer of a gated target also gets the listing without it; the model page checks
 * the viewer instead.
 *
 * Mirrored in apps/feed-go/internal/hydrate/linkedlistable.go; linked-component-listable.pglite.test.ts pins
 * the two texts together.
 */
export const linkedTargetListableSql = (versionId: Prisma.Sql) => Prisma.sql`EXISTS (
      SELECT 1 FROM "ModelVersion" lv
      JOIN "Model" lm ON lm.id = lv."modelId"
      WHERE lv.id = ${versionId}
        AND lv.status = 'Published'::"ModelStatus"
        AND lm.status = 'Published'::"ModelStatus"
        AND lv.availability IN ('Public'::"Availability", 'Unsearchable'::"Availability")
        AND lm.availability IN ('Public'::"Availability", 'Unsearchable'::"Availability")
        AND lm.mode IS NULL
        AND lm.poi = false
        AND lv."usageControl" = 'Download'::"ModelUsageControl"
        AND NOT (${weightsLockedSql('lv')})
        AND NOT EXISTS (
          SELECT 1 FROM "PaidAccess" pa
          JOIN "ModelVersion" mv ON mv.id = pa."entityId"
          WHERE ${paidAccessLiveSql}
            AND mv.id = lv.id
        )
    )`;
