/** One stored entry of a panel's `candidateImages`: a bare key string on older rows, else an object. */
type StoredCandidate = {
  key: string | null;
  locked: boolean;
  blockedReason: string | null;
  nsfwLevel: number | null;
  outputId: string | null;
};

function parseStoredCandidate(entry: unknown): StoredCandidate | null {
  if (typeof entry === 'string') {
    return entry
      ? { key: entry, locked: false, blockedReason: null, nsfwLevel: null, outputId: null }
      : null;
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { key, requiresUnlock, blockedReason, nsfwLevel, outputId } = entry as Record<
    string,
    unknown
  >;
  const locked = !!requiresUnlock;
  const storedKey = typeof key === 'string' && key ? key : null;
  if (!locked && !storedKey) return null;
  return {
    key: storedKey,
    locked,
    blockedReason: locked
      ? typeof blockedReason === 'string'
        ? blockedReason
        : 'canUpgrade'
      : null,
    nsfwLevel: typeof nsfwLevel === 'number' ? nsfwLevel : null,
    outputId: typeof outputId === 'string' && outputId ? outputId : null,
  };
}

export type CandidateEntry =
  | { key: string; nsfwLevel?: number; outputId?: string }
  | {
      requiresUnlock: true;
      blockedReason: string;
      nsfwLevel?: number;
      outputId?: string;
      /** Kept only when matched by output id, so the slot needs no new download once unblocked. */
      key?: string;
      /** The slot could not be matched to an output; unlocking cannot release it. */
      unmatched?: true;
    };

export type CandidateOutput = {
  id?: string | null;
  url?: string | null;
  blockedReason?: string | null;
};

/** The stricter of two levels: a fresh rating never lowers a stored one. */
export function stricterLevel(stored: number | null | undefined, fresh: number | null | undefined) {
  if (stored == null) return fresh ?? undefined;
  if (fresh == null) return stored;
  return Math.max(stored, fresh);
}

type NewSlot = {
  outputId?: string;
  nsfwLevel?: number;
  /** What the slot held before, kept when there is nothing new to store for it. */
  previous?: CandidateEntry;
};

export type CandidateSlotPlan =
  | { kind: 'locked'; entry: CandidateEntry }
  | { kind: 'reuse'; entry: CandidateEntry }
  | ({ kind: 'missing' } & NewSlot)
  | ({ kind: 'download' } & NewSlot);

/**
 * What to store for each output of a multi-image generation, given what is stored now. An output
 * carrying a block is locked before any stored key is looked at. A stored key is reused from the
 * entry with the same output id; entries stored before ids were match by position only when the
 * batch has the same length, and are locked as unmatched otherwise.
 */
export function planCandidateSlots(
  outputs: (CandidateOutput | null | undefined)[],
  storedValue: unknown,
  freshLevels: (number | null | undefined)[]
): CandidateSlotPlan[] {
  const stored = Array.isArray(storedValue) ? storedValue.map(parseStoredCandidate) : [];
  const positionMatch = stored.length === outputs.length;

  return outputs.map((out, i) => {
    const outputId = typeof out?.id === 'string' && out.id ? out.id : undefined;
    const byId = outputId ? stored.find((entry) => entry?.outputId === outputId) : undefined;
    const legacy = !byId && stored[i] && !stored[i]?.outputId ? stored[i] : undefined;
    const previous = byId ?? legacy ?? null;
    const nsfwLevel = stricterLevel(previous?.nsfwLevel, freshLevels[i]);
    const level = nsfwLevel != null ? { nsfwLevel } : {};
    const id = outputId ? { outputId } : {};

    if (out?.blockedReason) {
      return {
        kind: 'locked',
        entry: {
          requiresUnlock: true,
          blockedReason: out.blockedReason,
          ...level,
          ...id,
          ...(byId?.key ? { key: byId.key } : {}),
        },
      };
    }
    if (legacy?.key && !legacy.locked && !positionMatch) {
      return {
        kind: 'locked',
        entry: {
          requiresUnlock: true,
          blockedReason: 'canUpgrade',
          unmatched: true,
          ...level,
          ...id,
        },
      };
    }
    const reusable = byId ?? (positionMatch ? legacy : undefined);
    if (reusable?.key && (!reusable.locked || byId)) {
      return { kind: 'reuse', entry: { key: reusable.key, ...level, ...id } };
    }
    const kept: CandidateEntry | undefined =
      previous?.locked && (byId || positionMatch)
        ? {
            requiresUnlock: true,
            blockedReason: previous.blockedReason ?? 'canUpgrade',
            ...level,
            ...id,
          }
        : undefined;
    const slot: NewSlot = { outputId, nsfwLevel, previous: kept };
    return out?.url ? { kind: 'download', ...slot } : { kind: 'missing', ...slot };
  });
}
