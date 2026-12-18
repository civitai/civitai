import { orchestratorNsfwLevelLabel as levelLabel } from '@civitai/shared/orchestrator-nsfw-level';

export { levelLabel };

/**
 * Each disputed output's change, for the confirm step: "a.png: X → PG-13". The current level is the
 * blob record's; `undefined` when the record could not be read, `null` when it carries no rating.
 */
export const ratingChanges = (
  outputs: readonly { id: string }[],
  current: (id: string) => string | null | undefined,
  picks: Record<string, string | undefined>
): string[] =>
  outputs.map((o) => {
    const now = current(o.id);
    const from = now === undefined ? 'unknown' : levelLabel(now) ?? 'unrated';
    return `${o.id}: ${from} → ${levelLabel(picks[o.id]) ?? '?'}`;
  });
