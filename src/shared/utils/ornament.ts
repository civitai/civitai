import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';

/**
 * Whether a Sticker cosmetic's `data` marks it a Tree Farm ornament. Ornaments hang on trees only,
 * so every other sticker surface refuses them (image placement, comment spans, chat).
 */
export function isOrnamentData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return d.event === TREE_FARM_2026_EVENT && d.ornament === true;
}
