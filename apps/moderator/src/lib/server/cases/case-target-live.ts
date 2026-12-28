import { MOD_PUBLISH_ONLY_STATUSES } from '@civitai/shared/model-status';
import { dbRead } from '../db';
import { getVersions, resolveModelRef } from '../model-lookup.service';
import { getReportedModelStates, metaString } from '../reports.service';
import { casesDb } from './cases.db';
import { targetEntityType } from './cases-tables';

/**
 * Where the live site says the target is. `removedAt` is the main app's own unpublish or takedown time,
 * offered as the default acted time. `ownerStatus` is the status of an item off the site but not in a
 * moderator-only status; the status alone can't say who set it.
 */
export type TargetLive =
  | { kind: 'down'; removedAt: string | null; source: string | null }
  | { kind: 'up'; ownerStatus: string | null }
  | { kind: 'unreadable' };

type LiveTarget = { url: string; entity_type: string | null; entity_id: number | null };

const MODEL_DOWN_SOURCE = { takenDownAt: 'model takedown', unpublishedAt: 'model unpublish' };
const MOD_ONLY_STATUSES: ReadonlySet<string> = new Set(MOD_PUBLISH_ONLY_STATUSES);

/**
 * Reads the main site. Down is only what the owner can't undo: a model taken down, deleted or in a
 * moderator-only status, or a url-pinned version in one (a version unpublish leaves the model
 * Published). An image is down when its row is gone or Blocked, except AiNotVerified, which
 * re-verification lifts. Anything else can't be read here.
 */
export async function readTargetLive(t: LiveTarget): Promise<TargetLive> {
  const type = targetEntityType(t.entity_type);
  if (t.entity_id == null) return { kind: 'unreadable' };
  if (type === 'Image') {
    const img = await dbRead
      .selectFrom('Image')
      .select(['ingestion', 'blockedFor'])
      .where('id', '=', t.entity_id)
      .executeTakeFirst();
    if (!img || (img.ingestion === 'Blocked' && img.blockedFor !== 'AiNotVerified'))
      return { kind: 'down', removedAt: null, source: null };
    return { kind: 'up', ownerStatus: img.blockedFor === 'AiNotVerified' ? 'AiNotVerified' : null };
  }
  if (type !== 'Model') return { kind: 'unreadable' };

  const [model] = await getReportedModelStates([t.entity_id]);
  if (!model) return { kind: 'down', removedAt: null, source: null };
  // A taken-down model can still read Published: mode sits on top of status.
  const takenDown = model.mode === 'TakenDown' || model.takenDownAt != null;
  if (takenDown || model.deleted || MOD_ONLY_STATUSES.has(model.status)) {
    const key = model.takenDownAt ? 'takenDownAt' : model.unpublishedAt ? 'unpublishedAt' : null;
    return {
      kind: 'down',
      removedAt: key ? model[key] : null,
      source: key ? MODEL_DOWN_SOURCE[key] : null,
    };
  }
  const ref = resolveModelRef(t.url);
  const pinned = ref?.kind === 'model' && ref.modelId === t.entity_id ? ref.versionId : null;
  const version =
    pinned == null ? undefined : (await getVersions(t.entity_id)).find((v) => v.id === pinned);
  if (version && MOD_ONLY_STATUSES.has(version.status)) {
    const at = metaString(version.meta, 'unpublishedAt');
    return { kind: 'down', removedAt: at, source: at ? 'version unpublish' : null };
  }
  const status = version && version.status !== 'Published' ? version.status : model.status;
  return { kind: 'up', ownerStatus: status === 'Published' ? null : status };
}

/**
 * Each Pending target's live read, for the page to offer before the action. A failed read is null, so
 * the page still loads and the action reads again.
 */
export async function peekPendingTargets(publicRef: string, { db = casesDb() } = {}) {
  const rows = await db
    .selectFrom('case_target as t')
    .innerJoin('case_record as c', 'c.id', 't.case_id')
    .select(['t.id', 't.url', 't.entity_type', 't.entity_id'])
    .where('c.public_ref', '=', publicRef)
    .where('t.state', '=', 'Pending')
    .execute();
  const reads = await Promise.all(
    rows.map(async (t) => [Number(t.id), await readTargetLive(t).catch(() => null)] as const)
  );
  return Object.fromEntries(reads) as Record<number, TargetLive | null>;
}
