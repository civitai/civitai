import { Prisma } from '@prisma/client';
import { isEqual } from 'lodash-es';
import type { Tracker } from '~/server/clickhouse/client';
import { dbWrite } from '~/server/db/client';
import { cosmeticCache } from '~/server/redis/caches';
import type { PatchCosmeticInput } from '~/server/schema/cosmetic.schema';
import {
  getCosmeticArtworkUrl,
  queueCosmeticPerceptualHash,
} from '~/server/services/cosmetic-phash.service';
import {
  asObject,
  assertCatalogMayEdit,
  isCreatorShopCosmeticSql,
  mergedCosmeticDataSql,
  isWornOnContent,
  refreshCosmeticWearers,
  validateStickerCosmetic,
} from '~/server/services/cosmetic.service';
import { assertCosmeticArtworkUpload } from '~/server/services/creator-shop.service';
import {
  bustDefaultCosmeticsCache,
  DEFAULT_COSMETIC_TYPE,
} from '~/server/services/default-cosmetics.service';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';

type Row = {
  id: number;
  name: string;
  description: string | null;
  data: Prisma.JsonValue;
  availableStart: Date | null;
  availableEnd: Date | null;
};

/** `timestamp without time zone` holds UTC wall time here; read it back as that instant. */
const utcIso = (value: Date | null) => value?.toISOString() ?? null;

/**
 * A moderator's edit of one cosmetic from the cosmetic editor. `data` merges key by key in SQL, so every
 * key the form does not name (an event's `rung`, a legacy `offset`) is kept. The type is checked in the
 * same statement, and a creator's shop cosmetic takes its window only, there too.
 */
export async function patchCosmetic(
  input: PatchCosmeticInput,
  {
    userId,
    track,
    checkArtwork = assertCosmeticArtworkUpload,
    queueHash = queueCosmeticPerceptualHash,
  }: {
    userId: number;
    track?: Tracker;
    checkArtwork?: typeof assertCosmeticArtworkUpload;
    queueHash?: typeof queueCosmeticPerceptualHash;
  }
) {
  const { id, type, data } = input;
  const [current] = await dbWrite.$queryRaw<(Row & { type: string })[]>`
    SELECT id, name, description, data, type, "availableStart", "availableEnd"
    FROM "Cosmetic" WHERE id = ${id}
  `;
  if (!current) throw throwNotFoundError(`No cosmetic ${id}`);
  if (current.type !== type)
    throw throwBadRequestError(`Cosmetic ${id} is a ${current.type}, not a ${type}`);

  const stored = asObject(current.data);
  const set = Object.fromEntries(
    Object.entries(data?.set ?? {}).filter(([key, value]) => !isEqual(stored[key], value))
  );
  const unset = (data?.unset ?? []).filter((key) => key in stored);
  const fields = {
    name: input.name !== undefined && input.name !== current.name ? input.name : undefined,
    description:
      input.description !== undefined && input.description !== current.description
        ? input.description
        : undefined,
    availableStart:
      input.availableStart !== undefined &&
      !sameInstant(input.availableStart, current.availableStart)
        ? input.availableStart
        : undefined,
    availableEnd:
      input.availableEnd !== undefined && !sameInstant(input.availableEnd, current.availableEnd)
        ? input.availableEnd
        : undefined,
  };
  const changed = [
    ...Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key),
    ...(Object.keys(set).length || unset.length ? ['data'] : []),
  ];
  if (!changed.length) return current;

  await assertCatalogMayEdit(id, changed);
  if (changed.includes('data'))
    await validateStickerCosmetic({ id, type, data: { ...stored, ...set } });

  const oldUrl = getCosmeticArtworkUrl(current.data);
  const newUrl = 'url' in set ? (set.url as string) : unset.includes('url') ? undefined : oldUrl;
  if ('url' in set && newUrl !== oldUrl)
    await checkArtwork({ imageUrl: newUrl as string, type, userId, cosmeticId: id });

  const touchesData = changed.includes('data');
  const locked = changed.some((key) => key !== 'availableStart' && key !== 'availableEnd');
  const [updated] = await dbWrite.$transaction(async (tx) => {
    // A shop item's foreign key shares this row lock, so one created now waits for this save.
    await tx.$queryRaw`SELECT id FROM "Cosmetic" WHERE id = ${id} FOR UPDATE`;
    return tx.$queryRaw<Row[]>`
    UPDATE "Cosmetic" c
    SET data = CASE WHEN ${touchesData}
          THEN ${mergedCosmeticDataSql(Prisma.raw('c.data'), set, unset)}
          ELSE c.data END,
        name = COALESCE(${fields.name ?? null}, c.name),
        description = CASE WHEN ${fields.description !== undefined}
          THEN ${fields.description ?? null} ELSE c.description END,
        "availableStart" = CASE WHEN ${fields.availableStart !== undefined}
          THEN ${fields.availableStart ?? null}::timestamptz AT TIME ZONE 'UTC'
          ELSE c."availableStart" END,
        "availableEnd" = CASE WHEN ${fields.availableEnd !== undefined}
          THEN ${fields.availableEnd ?? null}::timestamptz AT TIME ZONE 'UTC'
          ELSE c."availableEnd" END,
        "updatedAt" = now()
    WHERE c.id = ${id}
      AND c.type::text = ${type}
      -- An event hat's data has its own editor. A row without these keys reads NULL here, hence COALESCE.
      AND NOT (${touchesData} AND COALESCE(
        jsonb_typeof(c.data->'event') = 'string' AND c.data->>'type' = 'hat', false))
      AND NOT (${locked} AND ${isCreatorShopCosmeticSql})
    RETURNING c.id, c.name, c.description, c.data, c."availableStart", c."availableEnd"
  `;
  });
  if (!updated) throw throwBadRequestError(`Cosmetic ${id} cannot take this edit`);

  await cosmeticCache.refresh([id]);
  if (type === DEFAULT_COSMETIC_TYPE) await bustDefaultCosmeticsCache();
  if (isWornOnContent(type, updated.data)) await refreshCosmeticWearers(id, updated.data);
  const url = getCosmeticArtworkUrl(updated.data);
  if (url && url !== oldUrl) queueHash({ id, url });

  void track?.retoolAudit({
    action: 'cosmetic.edit',
    privileged: false,
    outcome: 'ok',
    payload: {
      changed: changed.filter((key) => key !== 'data'),
      dataKeys: { set: Object.keys(set), unset },
      ...(fields.name !== undefined && { name: { old: current.name, new: updated.name } }),
      ...(url !== oldUrl && { url: { old: oldUrl ?? null, new: url ?? null } }),
      ...((fields.availableStart !== undefined || fields.availableEnd !== undefined) && {
        window: {
          old: [utcIso(current.availableStart), utcIso(current.availableEnd)],
          new: [utcIso(updated.availableStart), utcIso(updated.availableEnd)],
        },
      }),
    },
    affected: { cosmeticIds: [id] },
  });

  return updated;
}

function sameInstant(iso: string | null, stored: Date | null) {
  if (iso === null || stored === null) return iso === stored;
  return new Date(iso).getTime() === stored.getTime();
}
