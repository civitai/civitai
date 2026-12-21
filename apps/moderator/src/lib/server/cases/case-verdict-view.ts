import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import type { MediaType } from '$lib/media/edge-url';
import { isOpenForVerdict, type TargetVerdict } from './case-verdict';

type Target = {
  id: number;
  state: string;
  url: string | null;
  entityType: string | null;
  entityId: number | null;
};

export type VerdictTargetView = {
  /** Whether the verdict form shows: the server's own rule, so the form never offers a refused verdict. */
  open: boolean;
  withheld: boolean;
  media: { id: number; url: string; type: MediaType } | null;
  verdict: TargetVerdict | null;
};

const imageId = (t: Target) =>
  t.entityType?.toLowerCase() === 'image' && t.entityId != null ? t.entityId : null;

/**
 * What the verdict column shows per target. Media comes from the Image row, never the claimant's url.
 * A withheld image (`withheldIds`, the moderator media rule) gets no media, and its row loses its url
 * and id in place, so nothing on the page links to it. If the main DB can't be read, every image is
 * treated as withheld: the page still loads, and fails closed.
 */
export async function verdictTargetViews<T extends Target>(
  targets: T[],
  {
    verdicts,
    decided,
    copyVerdicts,
  }: { verdicts: Record<number, TargetVerdict>; decided: boolean; copyVerdicts: boolean },
  {
    mainDb,
    withheldIds,
  }: { mainDb: Kysely<DB>; withheldIds: (ids: number[]) => Promise<Set<number>> }
) {
  const ids = targets.map(imageId).filter((id): id is number => id != null);
  const read = ids.length
    ? await Promise.all([
        withheldIds(ids),
        // The thumbnail is for comparing against the claimed work; on an intimate-image or likeness
        // case it would put the claimant's own image on the page.
        copyVerdicts
          ? mainDb
              .selectFrom('Image')
              .select(['id', 'url', 'type'])
              .where('id', 'in', ids)
              .execute()
          : [],
      ]).catch(() => null)
    : ([new Set<number>(), []] as const);
  const [withheld, media] = read ?? [new Set(ids), []];
  const mediaById = new Map(media.map((m) => [m.id, m]));
  const views: Record<number, VerdictTargetView> = {};
  for (const t of targets) {
    const id = imageId(t);
    const held = id != null && withheld.has(id);
    const m = id != null && !held ? mediaById.get(id) : undefined;
    const verdict = verdicts[t.id] ?? null;
    views[t.id] = {
      open: copyVerdicts && !decided && isOpenForVerdict(t.state),
      withheld: held,
      media: m ? { id: m.id, url: m.url, type: m.type as MediaType } : null,
      verdict,
    };
    if (held) Object.assign(t, { url: null, entityId: null });
  }
  return views;
}
