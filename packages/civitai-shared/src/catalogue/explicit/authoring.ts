/**
 * A family is base models whose add-ons work on each other fully in both directions (SDXL 1.0
 * and its Lightning, Hyper and LCM builds). Their rows to everyone else must match, or one
 * sibling quietly offers what another refuses. `addLike` writes a new sibling's rows from an
 * existing member; `familyDrift` reports any member whose rows differ from a sibling's.
 */
import type { BaseModelSupportRow, FitRow, Level, ModelType, Tables } from './model';

type Profile = Map<string, Level>;

const generationTypes = (t: Tables, id: number): ModelType[] =>
  t.baseModelSupport.find((r) => r.baseModelId === id && r.support === 'generation')?.modelTypes ??
  [];

/** Full both ways for every type both generate with; a pair full for one type only is not family. */
const fullBothWays = (t: Tables, a: number, b: number) => {
  const shared = generationTypes(t, a).filter((x) => generationTypes(t, b).includes(x));
  const full = (from: number, to: number, type: ModelType) =>
    t.fit.some(
      (f) =>
        f.fromBaseModelId === from &&
        f.toBaseModelId === to &&
        f.modelType === type &&
        f.level === 'full'
    );
  return (
    a !== b && shared.length > 0 && shared.every((type) => full(a, b, type) && full(b, a, type))
  );
};

/** The base models fully sharing add-ons with this one, both ways. */
export function familyOf(t: Tables, baseModelId: number): number[] {
  return t.baseModel.map((b) => b.id).filter((id) => fullBothWays(t, baseModelId, id));
}

/**
 * The rows a new base model needs to behave exactly like `likeId`: full both ways with
 * `likeId` and each of its family, and a copy of `likeId`'s rows with anyone outside the family.
 */
export function addLike(t: Tables, newId: number, likeId: number): FitRow[] {
  const family = new Set([likeId, ...familyOf(t, likeId)]);
  const rows: FitRow[] = [];
  for (const member of family)
    for (const modelType of generationTypes(t, member).filter((x) =>
      generationTypes(t, likeId).includes(x)
    ))
      rows.push(
        { fromBaseModelId: newId, toBaseModelId: member, modelType, level: 'full', note: null },
        { fromBaseModelId: member, toBaseModelId: newId, modelType, level: 'full', note: null }
      );
  for (const f of t.fit) {
    if (f.fromBaseModelId === likeId && !family.has(f.toBaseModelId))
      rows.push({ ...f, fromBaseModelId: newId });
    if (f.toBaseModelId === likeId && !family.has(f.fromBaseModelId))
      rows.push({ ...f, toBaseModelId: newId });
  }
  return rows;
}

function profile(t: Tables, id: number, direction: 'out' | 'in', exclude: Set<number>): Profile {
  const p: Profile = new Map();
  for (const f of t.fit) {
    const self = direction === 'out' ? f.fromBaseModelId : f.toBaseModelId;
    const other = direction === 'out' ? f.toBaseModelId : f.fromBaseModelId;
    if (self !== id || exclude.has(other)) continue;
    p.set(`${other}:${f.modelType}`, f.level);
  }
  return p;
}

const same = (a: Profile, b: Profile) =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

/** Pairs of family members whose rows to everyone else differ, by key. */
export function familyDrift(t: Tables): string[] {
  const name = (id: number) => t.baseModel.find((b) => b.id === id)?.key ?? String(id);
  const out: string[] = [];
  for (const a of t.baseModel)
    for (const bId of familyOf(t, a.id)) {
      if (bId < a.id) continue;
      const exclude = new Set([a.id, bId, ...familyOf(t, a.id)]);
      for (const direction of ['out', 'in'] as const)
        if (!same(profile(t, a.id, direction, exclude), profile(t, bId, direction, exclude)))
          out.push(
            `${a.key} and ${name(bId)} differ (${
              direction === 'out' ? 'their add-ons elsewhere' : "others' add-ons on them"
            })`
          );
    }
  return out;
}

/**
 * Support rows copied from `likeId`. A default checkpoint, its lock and `defaultFor` belong to
 * the one base model the checkpoint is filed under, so the copy names none.
 */
export function supportLike(t: Tables, newId: number, likeId: number): BaseModelSupportRow[] {
  return t.baseModelSupport
    .filter((r) => r.baseModelId === likeId)
    .map((r) =>
      r.support === 'generation'
        ? {
            ...r,
            baseModelId: newId,
            settings: {
              ...r.settings,
              defaultVersionId: null,
              modelLocked: false,
              defaultFor: undefined,
            },
          }
        : ({ ...r, baseModelId: newId } as BaseModelSupportRow)
    );
}
