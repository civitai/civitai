import { isMatureOrchestratorNsfwLevel, orchestratorNsfwSeverity } from './orchestrator-nsfw-level';

/**
 * Whether an output's own rating keeps it from its owner, before any domain decides how that reads.
 * The one rule behind the generator's `BlobData`, Mods Studio's withheld-output reader and the dispute
 * queue's "what the user will get" line, so the three cannot drift:
 *
 * - `privateGen`: a private generation shows only PG and PG-13 (`na` is the provider's own moderation,
 *   so it passes; if the orchestrator ever writes `na` for a failed scan, this lets unscanned private
 *   output through). Checked first: a private submit always carries a PG-13 cap, and this names its
 *   cause.
 * - `nsfwCapped`: rated above the request's cap.
 * - `mature`: rated R or above. Whether that blocks is the caller's (the domain being viewed, the
 *   request's `allowMatureContent`).
 *
 * Levels compare case-insensitively (the manager API writes `PG13`); an unrated level blocks nothing.
 */
export type RatingBlock = 'privateGen' | 'nsfwCapped' | 'mature';

export function ratingBlock({
  nsfwLevel,
  nsfwCap,
  privateGeneration = false,
}: {
  nsfwLevel: string | null | undefined;
  nsfwCap?: string | null;
  privateGeneration?: boolean;
}): RatingBlock | null {
  const level = nsfwLevel?.toLowerCase();
  if (!level) return null;
  if (privateGeneration && level !== 'na' && level !== 'pg' && level !== 'pg13')
    return 'privateGen';
  const cap = orchestratorNsfwSeverity(nsfwCap);
  const rank = orchestratorNsfwSeverity(level);
  if (cap >= 0 && rank > cap) return 'nsfwCapped';
  if (isMatureOrchestratorNsfwLevel(level)) return 'mature';
  return null;
}

/**
 * Whether an output rated `nsfwLevel` is withheld from its owner by its rating alone, on a request that
 * allows mature content or not (the orchestrator's `MatureContent` rule: every green-paid request
 * disallows it).
 */
export const withheldByRating = (args: {
  nsfwLevel: string | null | undefined;
  nsfwCap?: string | null;
  privateGeneration?: boolean;
  allowMatureContent: boolean;
}): RatingBlock | null => {
  const block = ratingBlock(args);
  return block === 'mature' && args.allowMatureContent ? null : block;
};
