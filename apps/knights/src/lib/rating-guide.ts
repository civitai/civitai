import { browsingLevelExamples, NsfwLevel } from '@civitai/shared';

const NAMES: Record<string, string> = {
  PG: 'Safe for all',
  'PG-13': 'Suggestive',
  R: 'Mature',
  X: 'Explicit',
  XXX: 'Hardcore',
  Blocked: 'Not allowed: report it',
};

/** The short name shown above a level's description in the rating guide, keyed by the level's label. */
export const levelName = (label: string): string | null => NAMES[label] ?? null;

const LEVELS: Record<string, number> = {
  PG: NsfwLevel.PG,
  'PG-13': NsfwLevel.PG13,
  R: NsfwLevel.R,
  X: NsfwLevel.X,
  XXX: NsfwLevel.XXX,
};

/** The examples listed for a level in the rating guide, keyed by the level's label; none for Blocked or an unknown label. */
export const levelExamples = (label: string): string[] => {
  const level = LEVELS[label] as keyof typeof browsingLevelExamples | undefined;
  return level ? [...browsingLevelExamples[level]] : [];
};

/** The prohibited-content list in the main site's Terms of Service, for the Blocked entry. */
export const prohibitedContentUrl = (civitaiUrl: string) =>
  `${civitaiUrl}/content/tos#tos-prohibited-content`;
