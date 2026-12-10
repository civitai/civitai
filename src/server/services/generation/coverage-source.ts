import { canPinGenerationFile } from '~/shared/form-graph/generation/pinned-file';
import { Prisma } from '@prisma/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import type { VersionReadiness } from '~/shared/generation/generator-readiness';
import { isGeneratorReady } from '~/shared/generation/generator-readiness';

/**
 * Which of `GenerationCoverage`'s two rules answers, for this request.
 *
 * Read it ONCE per request and pass the answer down: a value that changed mid-request would have one
 * reader covering a version another refused.
 */
/** Boost-to-load is the generator's opt-in only: API callers keep the members gate. */
export const generatorAcceptsBoostRequired = (value: unknown, ctx: { apiKeyId?: unknown }) =>
  value === true && ctx.apiKeyId == null;

export async function nextCoverageEnabled() {
  return isFlipt(FLIPT_FEATURE_FLAGS.GENERATION_COVERAGE_NEXT);
}

export type CoverageAudience = { next: boolean; member: boolean; boostAdmits?: boolean };

/**
 * The coverage rule AND the audience for it, resolved once per request.
 *
 * `member` reads true while the expansion is off, where it is meaningless: every consumer takes
 * the live rule regardless.
 */
export async function coverageAudience(
  user?: {
    id?: number;
    tier?: string;
    isModerator?: boolean;
  },
  /**
   * The generator's opt-in to boost-to-load: a non-member may then start a cold expansion
   * checkpoint's download by paying for a Download Boost. Leave unset on every non-generator surface.
   */
  { acceptBoostRequired = false }: { acceptBoostRequired?: boolean } = {}
): Promise<CoverageAudience> {
  const next = await nextCoverageEnabled();
  if (!next) return { next, member: true };
  const entity = String(user?.id ?? 0);
  const openToAll = await isFlipt(FLIPT_FEATURE_FLAGS.GENERATION_LOADING_OPEN_TO_ALL, entity);
  // Moderators keep it whatever their tier, matching `isGatedFor.members` in gates.ts.
  const member = openToAll || !!user?.isModerator || (user?.tier ?? 'free') !== 'free';
  if (member || !acceptBoostRequired || !user?.id) return { next, member };
  const boostAdmits = await isFlipt(FLIPT_FEATURE_FLAGS.GENERATION_LOADING_BOOST_FOR_FREE, entity);
  return { next, member, boostAdmits };
}

export function coverageColumn(next: boolean) {
  return next ? 'coveredNext' : 'covered';
}

type CoverageColumns = { covered?: boolean | null; coveredNext?: boolean | null };

/**
 * Every read goes through here rather than restating `next ? coveredNext : covered`, so switching
 * the flag cannot leave one surface answering under the other rule; `no-divergent-coverage-read`
 * keeps the ternary out of the rest of `src/`.
 */
export function pickCovered(
  row: CoverageColumns | null | undefined,
  next: boolean
): boolean | null {
  return (next ? row?.coveredNext : row?.covered) ?? null;
}

/**
 * Whether THIS user may generate with the row, once the expansion is on.
 *
 * A non-member reads the live rule, plus an expansion CHECKPOINT that is already READY — resident,
 * or externally served. There is no download left for them to start, which is the only thing the
 * expansion costs. The non-checkpoint half is file-format support, not download cost, so it is
 * never gated.
 */
export function coveredForUser(
  row: (CoverageColumns & VersionReadiness) | null | undefined,
  next: boolean,
  audience: { member: boolean; isCheckpoint: boolean; boostAdmits?: boolean }
): boolean | null {
  if (!next || audience.member || !audience.isCheckpoint) return pickCovered(row, next);
  const live = pickCovered(row, false);
  if (live) return true;
  if (row?.coveredNext && (isGeneratorReady(row) || audience.boostAdmits)) return true;
  return live;
}

/**
 * Whether this user may pick which of the version's files the generator loads: the ecosystem must
 * pin (`canPinGenerationFile`) and the version be covered for them. Picking starts that file's own
 * download, so a non-member on an expansion checkpoint is held to live coverage, not to a ready
 * default or a boost: that is the download the members gate refuses.
 */
export function canPickGenerationFile(
  version: CoverageColumns & { id: number; baseModel: string },
  next: boolean,
  audience: { member: boolean; isCheckpoint: boolean }
) {
  if (!canPinGenerationFile(version)) return false;
  if (!next || audience.member || !audience.isCheckpoint) return !!pickCovered(version, next);
  return !!pickCovered(version, false);
}

/**
 * True when `coveredForUser` admits the row ONLY because of `boostAdmits`: a cold expansion
 * checkpoint a non-member may load by paying for a boost. That submit must then go out boosted.
 */
export function boostRequiredFor(
  row: (CoverageColumns & VersionReadiness) | null | undefined,
  next: boolean,
  audience: { member: boolean; isCheckpoint: boolean; boostAdmits?: boolean }
) {
  if (!audience.boostAdmits) return false;
  return (
    !coveredForUser(row, next, { ...audience, boostAdmits: false }) &&
    !!coveredForUser(row, next, audience)
  );
}

/**
 * The SQL form of `coveredForUser`, as a predicate over a `GenerationCoverage` row.
 *
 * Self-contained: the residency and type facts live on `ModelVersion`/`Model`, and the callers
 * that need this are filtering `GenerationCoverage` alone, so it carries its own EXISTS rather
 * than making every call site add two joins.
 */
export function coveredForUserSql(
  audience: { next: boolean; member: boolean },
  coverageAlias = '"GenerationCoverage"'
): Prisma.Sql {
  const gc = Prisma.raw(coverageAlias);
  const column = Prisma.raw(`"${coverageColumn(audience.next)}"`);
  if (!audience.next || audience.member) return Prisma.sql`${gc}.${column}`;
  return Prisma.sql`(
    ${gc}."covered"
    OR (
      ${gc}."coveredNext"
      AND EXISTS (
        SELECT 1 FROM "ModelVersion" mv_cov
        JOIN "Model" m_cov ON m_cov.id = mv_cov."modelId"
        WHERE mv_cov.id = ${gc}."modelVersionId"
          AND (
            m_cov.type <> 'Checkpoint'::"ModelType"
            OR mv_cov."generatorLoaded"
            OR mv_cov."usageControl" = 'ExternalGeneration'::"ModelUsageControl"
          )
      )
    )
  )`;
}

type WithCoverage = {
  generationCoverage: { covered: boolean; coveredNext: boolean } | null;
};

export function coveredBy(version: WithCoverage, next: boolean) {
  return pickCovered(version.generationCoverage, next) ?? undefined;
}

/** `coveredForUser` over a version carrying its coverage as a relation. */
export function coveredByForUser(
  /**
   * `generatorLoaded` is required, not `VersionReadiness`-optional: a select that omits it would
   * otherwise compile and read as cold, quietly refusing a non-member a version that IS resident.
   */
  version: WithCoverage & { generatorLoaded: boolean | null; usageControl?: string | null },
  next: boolean,
  audience: { member: boolean; isCheckpoint: boolean }
) {
  return (
    coveredForUser(
      version.generationCoverage
        ? {
            ...version.generationCoverage,
            generatorLoaded: version.generatorLoaded,
            usageControl: version.usageControl,
          }
        : null,
      next,
      audience
    ) ?? undefined
  );
}

/**
 * Both answers `isGenerationEligible` needs, from one row.
 *
 * It takes the audience-gated answer AND the live one, and the two have the same type — so passing
 * the flag-picked value for both silently disables the model-locked rule, with nothing to fail.
 * Resolving the pair here makes a mismatched pair unexpressible, which is the shape that bit twice
 * while this was being written: once through a `gate as unknown as` cast and once through a
 * destructured `generationCoverage`.
 *
 * Both coerce to `false`, unlike `pickCovered`'s `null`: a gate bag's absent-row answer is pinned as
 * `false` by `workflow.service`'s tests, and every consumer treats the three as equal anyway.
 */
export function coveragePair(row: CoverageColumns | null | undefined, next: boolean) {
  return {
    covered: pickCovered(row, next) ?? false,
    coveredLive: pickCovered(row, false) ?? false,
  };
}

/**
 * `coveragePair` where the audience gate applies, for coverage columns whose readiness was read
 * separately. No readiness reads as cold. The row's own coverage wins over any the readiness
 * source also carries.
 */
export function coveragePairWithReadiness(
  row: CoverageColumns,
  readiness: VersionReadiness | undefined,
  next: boolean,
  audience: { member: boolean; isCheckpoint: boolean }
) {
  return {
    covered: coveredForUser({ ...readiness, ...row }, next, audience) ?? false,
    coveredLive: pickCovered(row, false) ?? false,
  };
}

/** `coveragePair` where the audience gate applies and coverage arrives as a relation. */
export function coveragePairForUser(
  version: Parameters<typeof coveredByForUser>[0],
  next: boolean,
  audience: { member: boolean; isCheckpoint: boolean }
) {
  return {
    covered: coveredByForUser(version, next, audience) ?? false,
    coveredLive: coveredBy(version, false) ?? false,
  };
}
