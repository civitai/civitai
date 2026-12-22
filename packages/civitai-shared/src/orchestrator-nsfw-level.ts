// The orchestrator's scan rating (`NsfwLevel` in @civitai/orchestration-client), read by both the
// main app and Training Studio. `na` is unrated: it has no place in the order and is never mature.

/** Rated levels, mildest first. */
export const ORCHESTRATOR_NSFW_LEVELS = ['pg', 'pg13', 'r', 'x', 'xxx'] as const;
export type OrchestratorNsfwLevel = (typeof ORCHESTRATOR_NSFW_LEVELS)[number];

const MATURE_LEVELS: ReadonlySet<string> = new Set<OrchestratorNsfwLevel>(['r', 'x', 'xxx']);

export function isMatureOrchestratorNsfwLevel(level: string | null | undefined): boolean {
  return !!level && MATURE_LEVELS.has(level);
}

export const ORCHESTRATOR_NSFW_LEVEL_LABELS: Record<OrchestratorNsfwLevel, string> = {
  pg: 'PG',
  pg13: 'PG-13',
  r: 'R',
  x: 'X',
  xxx: 'XXX',
};

/**
 * A level as moderators read it ("PG-13"), case-insensitively (the manager API writes `PG13`); null
 * when unrated (none, or `na`). A code this list does not know is shown as written.
 */
export const orchestratorNsfwLevelLabel = (level: string | null | undefined): string | null => {
  const key = level?.toLowerCase();
  if (!level || !key || key === 'na') return null;
  return (ORCHESTRATOR_NSFW_LEVEL_LABELS as Record<string, string>)[key] ?? level;
};

/** Where `level` sits in the order, case-insensitively (the manager API writes `PG13`); -1 when unrated. */
export const orchestratorNsfwSeverity = (level: string | null | undefined): number =>
  level ? (ORCHESTRATOR_NSFW_LEVELS as readonly string[]).indexOf(level.toLowerCase()) : -1;
