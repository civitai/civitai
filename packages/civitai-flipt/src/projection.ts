// Which inputs a boolean flag's answer can depend on, read from the evaluation snapshot the engine
// holds. The eval cache keys every result on (flag, entityId, whole context), so a flag whose answer
// is the same for everyone (no rollouts) still gets one entry per user, and with many processes
// each serving a slice of users those entries are mostly cold: the engine runs anyway. Keyed on the
// inputs the flag actually reads, such a flag has one entry per process.
//
// The engine's boolean evaluation (Flipt's, which the wasm engine implements) reads, in rank order:
//   - a THRESHOLD rollout: a hash of `entityId + flagKey`;
//   - a SEGMENT rollout: each segment's constraints, where an ENTITY_ID constraint reads `entityId`
//     and every other constraint type reads `context[property]`;
// and answers the flag's `enabled` when none matches. It reads nothing else: no clock, no other
// context property, no rules (those belong to variant flags). So the answer is a function of
// `entityId` (when a threshold rollout or an ENTITY_ID constraint exists) and of the context
// properties the constraints name, and of nothing else.
//
// Anything this module does not recognise (a flag type, rollout type or constraint type it has no
// rule for, a missing or mistyped field) leaves that flag OUT of the result, and a flag left out is
// keyed as before, on everything. A body it cannot read at all yields `null`: nothing is projected.

/** The inputs one boolean flag's answer depends on. */
export type BooleanFlagInputs = {
  /** The answer depends on `entityId`. */
  entity: boolean;
  /** The context properties the answer depends on, sorted, without duplicates. */
  properties: readonly string[];
};

const ENTITY_CONSTRAINT = 'ENTITY_ID_CONSTRAINT_COMPARISON_TYPE';
const CONTEXT_CONSTRAINTS = new Set([
  'STRING_CONSTRAINT_COMPARISON_TYPE',
  'NUMBER_CONSTRAINT_COMPARISON_TYPE',
  'BOOLEAN_CONSTRAINT_COMPARISON_TYPE',
  'DATETIME_CONSTRAINT_COMPARISON_TYPE',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One flag's inputs, or `null` when anything in it is not recognised. */
function readBooleanFlag(flag: Record<string, unknown>): BooleanFlagInputs | null {
  if (flag.type !== 'BOOLEAN_FLAG_TYPE' || typeof flag.enabled !== 'boolean') return null;
  const rollouts = flag.rollouts ?? [];
  if (!Array.isArray(rollouts)) return null;
  let entity = false;
  const properties = new Set<string>();
  for (const rollout of rollouts) {
    if (!isRecord(rollout)) return null;
    // The engine evaluates whichever of `threshold` / `segment` a rollout carries, whatever its
    // `type` says, so a rollout carrying the other kind's object is not recognised.
    if (rollout.type === 'THRESHOLD_ROLLOUT_TYPE') {
      if (!isRecord(rollout.threshold) || rollout.segment != null) return null;
      entity = true;
    } else if (rollout.type === 'SEGMENT_ROLLOUT_TYPE') {
      if (rollout.threshold != null) return null;
      const segment = rollout.segment;
      if (!isRecord(segment) || !Array.isArray(segment.segments)) return null;
      for (const s of segment.segments) {
        if (!isRecord(s)) return null;
        const constraints = s.constraints ?? [];
        if (!Array.isArray(constraints)) return null;
        for (const c of constraints) {
          if (!isRecord(c)) return null;
          if (c.type === ENTITY_CONSTRAINT) entity = true;
          else if (typeof c.type === 'string' && CONTEXT_CONSTRAINTS.has(c.type)) {
            if (typeof c.property !== 'string') return null;
            properties.add(c.property);
          } else return null;
        }
      }
    } else return null;
  }
  return { entity, properties: [...properties].sort() };
}

/**
 * Every boolean flag in an evaluation snapshot body (`GET /internal/v1/evaluation/snapshot/...`)
 * whose inputs could be read, by key. `null` when the body has no `flags` array.
 */
export function readBooleanFlagInputs(data: unknown): Map<string, BooleanFlagInputs> | null {
  if (!isRecord(data) || !Array.isArray(data.flags)) return null;
  const out = new Map<string, BooleanFlagInputs>();
  const seen = new Set<string>();
  for (const flag of data.flags) {
    if (!isRecord(flag) || typeof flag.key !== 'string') continue;
    // A key listed twice: which entry the engine uses is not this module's to guess.
    if (seen.has(flag.key)) {
      out.delete(flag.key);
      continue;
    }
    seen.add(flag.key);
    const inputs = readBooleanFlag(flag);
    if (inputs) out.set(flag.key, inputs);
  }
  return out;
}

export type FliptFlagType = 'boolean' | 'variant';

/**
 * Each flag's type in a snapshot body, by key. A flag listed twice, or of a type this module does
 * not know, is left out.
 */
export function readFlagTypes(data: unknown): Map<string, FliptFlagType> {
  const out = new Map<string, FliptFlagType>();
  if (!isRecord(data) || !Array.isArray(data.flags)) return out;
  const seen = new Set<string>();
  for (const flag of data.flags) {
    if (!isRecord(flag) || typeof flag.key !== 'string') continue;
    if (seen.has(flag.key)) {
      out.delete(flag.key);
      continue;
    }
    seen.add(flag.key);
    if (flag.type === 'BOOLEAN_FLAG_TYPE') out.set(flag.key, 'boolean');
    else if (flag.type === 'VARIANT_FLAG_TYPE') out.set(flag.key, 'variant');
  }
  return out;
}

/**
 * The context part of a projected key: each property's value, in `properties` order, or a marker
 * for an absent property. Values are URI-encoded, so `&`, `=` and `!` inside one cannot alias
 * another key.
 */
export function projectedContextPart(
  properties: readonly string[],
  context: Record<string, string>
): string {
  let out = '';
  for (const p of properties) {
    out += Object.prototype.hasOwnProperty.call(context, p)
      ? `&=${encodeURIComponent(context[p])}`
      : '&!';
  }
  return out;
}
