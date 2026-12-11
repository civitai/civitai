import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import type { MediaType } from '$lib/media/edge-url';
import type { TargetVerdict } from './case-verdict';

type Target = {
  id: number;
  url: string | null;
  entityType: string | null;
  entityId: number | null;
};

export type VerdictTargetView = {
  withheld: boolean;
  media: { id: number; url: string; type: MediaType } | null;
  verdict: TargetVerdict | null;
};

const imageId = (t: Target) =>
  t.entityType?.toLowerCase() === 'image' && t.entityId != null ? t.entityId : null;

/**
 * What the verdict column shows per target. Media comes from the Image row, never the claimant's url.
 * A withheld image (`withheldIds`, the moderator media rule) gets no media, and its row loses its url
 * and id in place, so nothing on the page links to it.
 */
export async function verdictTargetViews<T extends Target>(
  targets: T[],
  verdicts: Record<number, TargetVerdict>,
  {
    mainDb,
    withheldIds,
  }: { mainDb: Kysely<DB>; withheldIds: (ids: number[]) => Promise<Set<number>> }
) {
  const ids = targets.map(imageId).filter((id): id is number => id != null);
  const [withheld, media] = ids.length
    ? await Promise.all([
        withheldIds(ids),
        mainDb.selectFrom('Image').select(['id', 'url', 'type']).where('id', 'in', ids).execute(),
      ])
    : [new Set<number>(), []];
  const mediaById = new Map(media.map((m) => [m.id, m]));
  const views: Record<number, VerdictTargetView> = {};
  for (const t of targets) {
    const id = imageId(t);
    const held = id != null && withheld.has(id);
    const m = id != null && !held ? mediaById.get(id) : undefined;
    views[t.id] = {
      withheld: held,
      media: m ? { id: m.id, url: m.url, type: m.type as MediaType } : null,
      verdict: verdicts[t.id] ?? null,
    };
    if (held) Object.assign(t, { url: null, entityId: null });
  }
  return views;
}
