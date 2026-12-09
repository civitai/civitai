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
