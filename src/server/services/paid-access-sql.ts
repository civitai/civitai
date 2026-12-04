import { Prisma } from '@prisma/client';

/**
 * "This gate is live right now" — `isPaidAccessActive` from @civitai/buzz expressed in SQL, plus the
 * published-version scope every model-level consumer needs. Assumes the query joins `PaidAccess pa`
 * to `ModelVersion mv`.
 *
 * ONE copy, deliberately, and a leaf so wanting the predicate does not drag a service's import graph
 * along with it. This rule was written out four separate times across two services before 868m1r2u7,
 * and the guard meant to stop a fifth could not see two of them: it exempted a whole file by name and
 * counted one table alias. Interpolate this instead of restating it — then there is no copy to miss.
 *
 * 🔴 What this does NOT close: whether this SQL still agrees with `isPaidAccessActive`, the TypeScript
 * predicate the same rule is evaluated by elsewhere. Extraction makes the SQL sites agree by
 * construction; SQL-vs-TS is now the only way the paid filter and the paid badge can disagree, and
 * nothing in the unit suite executes SQL. Change one, re-read the other.
 */
export const paidAccessLiveSql = Prisma.sql`pa."entityType" = 'ModelVersion'
      AND (pa."endsAt" IS NULL OR pa."endsAt" > NOW())
      AND mv.status = 'Published'::"ModelStatus"`;

/**
 * The model in `modelId` has a Published version with no live gate: what Hide Paid keeps a model for.
 * `publicOnly` also requires that version be Public, for feeds that drop every other availability.
 * Interpolate a column reference, e.g. `Prisma.sql\`m.id\``. The inner `pa`/`mv` aliases shadow any outer ones,
 * so the caller's own `mv` is safe to pass in.
 */
export const freePublishedVersionExistsSql = (
  modelId: Prisma.Sql,
  { publicOnly = false }: { publicOnly?: boolean } = {}
) => Prisma.sql`EXISTS (
      SELECT 1 FROM "ModelVersion" fv
      WHERE fv."modelId" = ${modelId}
        AND fv.status = 'Published'::"ModelStatus"
        ${publicOnly ? Prisma.sql`AND fv.availability = 'Public'::"Availability"` : Prisma.empty}
        AND NOT EXISTS (
          SELECT 1 FROM "PaidAccess" pa
          JOIN "ModelVersion" mv ON mv.id = pa."entityId"
          WHERE ${paidAccessLiveSql}
            AND mv.id = fv.id
        )
    )`;

/**
 * `accessPrice` from @civitai/buzz in SQL: the download price, else the generation price unless the
 * grant is a free one (`'free' in terms.generation`). Assumes the query joins `PaidAccess pa`.
 * `jsonb_typeof` guards each cast, as saleEligibleSqlText (apps/creator-studio, sale-eligibility.ts)
 * does: `->>'price'` on a string is still text, and casting it would hard-error the whole query
 * instead of skipping the row. `::numeric`, never `::int`, because the write path has never rejected
 * a fractional price.
 */
export const paidAccessPriceSql = Prisma.sql`COALESCE(
      CASE WHEN jsonb_typeof(pa.terms->'download'->'price') = 'number'
        THEN (pa.terms->'download'->>'price')::numeric END,
      CASE WHEN pa.terms->'generation'->'free' IS NULL
        AND jsonb_typeof(pa.terms->'generation'->'price') = 'number'
        THEN (pa.terms->'generation'->>'price')::numeric END)`;
