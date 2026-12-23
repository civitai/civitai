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

/** How long after a report completes its impersonation check may still be writing. The check makes
 *  one model call with a 45 s timeout, plus image fetches. */
export const IMPERSONATION_CHECK_WAIT_MINUTES = 5;

/**
 * The report's `AgentReviewImpersonationState`. Alias `r`. A targeted re-run carries the previous
 * audit forward with its old record, so a record counts only when the check ran at or after this
 * report completed. `ranAt` is an ISO UTC string, compared as text so a malformed one cannot throw.
 */
export const agentReportImpersonationSql = Prisma.sql`(CASE
    WHEN r.status <> 'complete' THEN NULL
    WHEN r.security_audit->'impersonationCheck'->>'ranAt'
         >= to_char(r.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      THEN (CASE WHEN r.security_audit->'impersonationCheck'->>'status' = 'complete'
                 THEN 'complete' ELSE 'failed' END)
    WHEN r.completed_at > now() - make_interval(mins => ${IMPERSONATION_CHECK_WAIT_MINUTES}::int)
      THEN 'pending'
    ELSE 'missing' END)`;
