package hydrate

import "strings"

// linkedTargetListableSQL is linkedTargetListableSql (src/server/services/linked-component-sql.ts)
// with its interpolations written out: the version in __VERSION_ID__ may be shown as a linked
// component in a listing, because a signed-out visitor could download it. 128 is
// ModelVersionFlag.WeightsLocked. linked-component-listable.pglite.test.ts pins this text to the app's.
const linkedTargetListableSQL = `EXISTS (
      SELECT 1 FROM "ModelVersion" lv
      JOIN "Model" lm ON lm.id = lv."modelId"
      WHERE lv.id = __VERSION_ID__
        AND lv.status = 'Published'::"ModelStatus"
        AND lm.status = 'Published'::"ModelStatus"
        AND lv.availability IN ('Public'::"Availability", 'Unsearchable'::"Availability")
        AND lm.availability IN ('Public'::"Availability", 'Unsearchable'::"Availability")
        AND lm.mode IS NULL
        AND lm.poi = false
        AND lv."usageControl" = 'Download'::"ModelUsageControl"
        AND NOT ((lv.flags & 128) <> 0)
        AND NOT EXISTS (
          SELECT 1 FROM "PaidAccess" pa
          JOIN "ModelVersion" mv ON mv.id = pa."entityId"
          WHERE pa."entityType" = 'ModelVersion'
      AND (pa."endsAt" IS NULL OR pa."endsAt" > NOW())
      AND mv.status = 'Published'::"ModelStatus"
            AND mv.id = lv.id
        )
    )`

// LinkedTargetListable is linkedTargetListableSQL for the version id in the SQL expression `versionID`.
func LinkedTargetListable(versionID string) string {
	return strings.Replace(linkedTargetListableSQL, "__VERSION_ID__", versionID, 1)
}
