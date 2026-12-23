import { Prisma } from '@prisma/client';

/**
 * Every analysis produced a result: an object slot with no non-null error key. Alias `r`. Never
 * NULL: a SQL NULL slot makes `jsonb_typeof` NULL, hence the outer coalesce.
 */
export const agentReportSectionsOkSql = Prisma.sql`coalesce((jsonb_typeof(r.code_review) = 'object'
  AND jsonb_typeof(r.security_audit) = 'object'
  AND jsonb_typeof(r.scope_verdicts) = 'object'
  AND coalesce(jsonb_typeof(r.code_review->'error'), 'null') = 'null'
  AND coalesce(jsonb_typeof(r.security_audit->'error'), 'null') = 'null'
  AND coalesce(jsonb_typeof(r.scope_verdicts->'error'), 'null') = 'null'), false)`;

/**
 * The lower-cased severity of every code-review and security-audit finding (the impersonation
 * check's are in the audit), NULL for one with none. Alias `r`. Tolerates malformed sections.
 */
export const agentReportSeveritiesSql = Prisma.sql`ARRAY(
    SELECT lower(f->>'severity')
    FROM jsonb_array_elements(
      (CASE WHEN jsonb_typeof(r.code_review->'findings') = 'array'
            THEN r.code_review->'findings' ELSE '[]'::jsonb END)
      || (CASE WHEN jsonb_typeof(r.security_audit->'findings') = 'array'
            THEN r.security_audit->'findings' ELSE '[]'::jsonb END)
    ) AS f
    WHERE jsonb_typeof(f) = 'object'
  )`;
