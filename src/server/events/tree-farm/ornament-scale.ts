import { z } from 'zod';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { readKeyValueViaKysely } from '~/server/services/hot-reads-5.reads';
import { createTtlMemo } from '~/server/utils/ttl-memoize';
import type { TreeOrnamentScale } from '~/shared/constants/treefarm2026.constants';
import {
  TREE_ORNAMENT_SCALE,
  TREE_ORNAMENT_SCALE_KEY,
} from '~/shared/constants/treefarm2026.constants';
import {
  STICKER_MAX_SCALE_KEY,
  STICKER_PLACEMENT_MIN_SCALE,
  scaleForContent,
  stickerMaxScale,
} from '~/shared/utils/sticker-placement';
import { parseStickerContentScale } from '~/shared/utils/sticker-anchor';

const storedSchema = z.object({ default: z.number().optional(), max: z.number().optional() });

/**
 * Clamped rather than trusted, like every sticker ceiling: the row is hand-edited JSON. The max
 * stays inside the global sticker bounds, and the default inside the floor and that max.
 */
export function resolveOrnamentScale(value: unknown): TreeOrnamentScale {
  const parsed = storedSchema.safeParse(value ?? {});
  const stored = parsed.success ? parsed.data : {};
  const max = stickerMaxScale({ [STICKER_MAX_SCALE_KEY]: stored.max ?? TREE_ORNAMENT_SCALE.max });
  const wanted = stored.default ?? TREE_ORNAMENT_SCALE.default;
  return { default: Math.min(Math.max(wanted, STICKER_PLACEMENT_MIN_SCALE), max), max };
}

/** One ornament's ceiling: the tree's max divided by its art's contentScale, as the client's cap is. */
export const ornamentMaxScaleFor = (max: number, cosmeticData: unknown) =>
  scaleForContent(max, parseStickerContentScale(cosmeticData));

// Per pod for a minute: getLine is polled by every viewer, and a size change can wait that long.
const memo = createTtlMemo(async () => {
  const { kyselyRead } = await loadKyselyDb();
  const row = await readKeyValueViaKysely(kyselyRead, TREE_ORNAMENT_SCALE_KEY);
  return resolveOrnamentScale(row?.value);
}, 60_000);

/** The compiled sizes when the row cannot be read: hanging stays up on a failed config read. */
export const getOrnamentScale = () => memo().catch(() => resolveOrnamentScale(undefined));
