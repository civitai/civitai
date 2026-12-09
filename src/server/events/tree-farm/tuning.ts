import * as z from 'zod';
import { dbKV } from '~/server/db/db-helpers';
import { DEFAULT_PACE_KNOBS, type PaceKnobs } from '~/server/events/tree-farm/milestone-pace';
import { logToAxiom } from '~/server/logging/client';
import { createTtlMemo } from '~/server/utils/ttl-memoize';
import {
  TREE_FARM_2026_EVENT,
  TREE_LINE_SLOTS,
  TREE_LINE_SLOTS_KEY,
  TREE_LINE_SLOTS_MAX,
  TREE_LOAD_IN_SECONDS,
  TREE_LOAD_IN_SECONDS_KEY,
  TREE_LOAD_IN_SECONDS_MAX,
} from '~/shared/constants/treefarm2026.constants';

/** The row is hand-editable JSON: anything but a whole number in range falls back to the default. */
export function resolveLineSlots(value: unknown) {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= TREE_LINE_SLOTS_MAX
    ? value
    : TREE_LINE_SLOTS;
}

// Per pod for a minute: staging runs every minute from the job and up to every 3 s from page polling.
const lineSlotsMemo = createTtlMemo(
  async () => resolveLineSlots(await dbKV.get<unknown>(TREE_LINE_SLOTS_KEY)),
  60_000
);

/** Falls back to the compiled size so a failed config read never stops staging. */
export const getLineSlots = () => lineSlotsMemo().catch(() => TREE_LINE_SLOTS);

/** Hand-editable like the line size: anything but a whole number in range falls back to the default. */
export function resolveLoadInSeconds(value: unknown) {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= TREE_LOAD_IN_SECONDS_MAX
    ? value
    : TREE_LOAD_IN_SECONDS;
}

// Per pod for a minute, like the line size: shipping runs every minute and on page polls.
const loadInMemo = createTtlMemo(
  async () => resolveLoadInSeconds(await dbKV.get<unknown>(TREE_LOAD_IN_SECONDS_KEY)),
  60_000
);

/** How long a full tree waits before it ships, in ms. A failed config read falls back to the default. */
export const getLoadInMs = async () =>
  (await loadInMemo().catch(() => TREE_LOAD_IN_SECONDS)) * 1000;

export const PACE_KNOBS_KEY = `${TREE_FARM_2026_EVENT}:pace-knobs`;

export const paceKnobsSchema = z.object({
  windowHours: z
    .number()
    .int()
    .min(1)
    .max(14 * 24),
  capGapMultiplier: z.number().positive().max(100),
  floorMargin: z.number().int().min(0).max(10_000),
  roundingSteps: z
    .array(z.object({ below: z.number().positive(), step: z.number().int().positive() }))
    .min(1)
    .max(10)
    .refine((steps) => steps.every((s, i) => i === 0 || s.below > steps[i - 1].below), {
      message: 'roundingSteps must be ascending by `below`',
    }),
});
const paceKnobFields = paceKnobsSchema.shape;

/** The row's valid fields only, so a hand-edited row with one bad field keeps the others. */
function storedPaceOverrides(value: unknown): Partial<PaceKnobs> {
  const stored = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const overrides: Partial<Record<keyof PaceKnobs, unknown>> = {};
  for (const key of Object.keys(paceKnobFields) as (keyof PaceKnobs)[]) {
    const parsed = paceKnobFields[key].safeParse(stored[key]);
    if (parsed.success) overrides[key] = parsed.data;
  }
  return overrides as Partial<PaceKnobs>;
}

/** Each knob falls back to its compiled default when the row lacks it or holds an invalid value. */
export const resolvePaceKnobs = (value: unknown): PaceKnobs => ({
  ...DEFAULT_PACE_KNOBS,
  ...storedPaceOverrides(value),
});

const paceKnobsMemo = createTtlMemo(
  async () => resolvePaceKnobs(await dbKV.get<unknown>(PACE_KNOBS_KEY)),
  60_000
);

export const getPaceKnobs = () => paceKnobsMemo().catch(() => DEFAULT_PACE_KNOBS);

export function __clearTuningMemosForTests() {
  lineSlotsMemo.clear();
  paceKnobsMemo.clear();
  loadInMemo.clear();
}

/**
 * Moderator tuning without a deploy; other pods pick a change up within a minute. Lowering the line
 * size never pulls a tree; the dropped slots are just not refilled.
 */
export async function setTreeFarmTuning({
  lineSlots,
  loadInSeconds,
  pace,
  moderatorId,
}: {
  lineSlots?: number;
  /** A tree already full ships on the new wait, counted from when it filled, once each pod's memo expires (≤60 s). */
  loadInSeconds?: number;
  pace?: Partial<PaceKnobs>;
  moderatorId: number;
}) {
  if (lineSlots !== undefined) {
    const previous = resolveLineSlots(await dbKV.get<unknown>(TREE_LINE_SLOTS_KEY));
    await dbKV.set(TREE_LINE_SLOTS_KEY, lineSlots);
    lineSlotsMemo.clear();
    logToAxiom({
      type: 'info',
      name: 'tree-farm-tuning-set',
      payload: { key: TREE_LINE_SLOTS_KEY, value: lineSlots, previous, moderatorId },
    });
  }
  if (loadInSeconds !== undefined) {
    const previous = resolveLoadInSeconds(await dbKV.get<unknown>(TREE_LOAD_IN_SECONDS_KEY));
    await dbKV.set(TREE_LOAD_IN_SECONDS_KEY, loadInSeconds);
    loadInMemo.clear();
    logToAxiom({
      type: 'info',
      name: 'tree-farm-tuning-set',
      payload: { key: TREE_LOAD_IN_SECONDS_KEY, value: loadInSeconds, previous, moderatorId },
    });
  }
  if (pace && Object.keys(pace).length > 0) {
    const stored = await dbKV.get<unknown>(PACE_KNOBS_KEY);
    const previous = resolvePaceKnobs(stored);
    // Only overrides are stored: the default steps end in Infinity, which JSON cannot hold.
    const value = paceKnobsSchema.partial().parse({ ...storedPaceOverrides(stored), ...pace });
    await dbKV.set(PACE_KNOBS_KEY, value);
    paceKnobsMemo.clear();
    logToAxiom({
      type: 'info',
      name: 'tree-farm-tuning-set',
      payload: { key: PACE_KNOBS_KEY, value, previous, moderatorId },
    });
  }
  return {
    lineSlots: await getLineSlots(),
    loadInSeconds: (await getLoadInMs()) / 1000,
    pace: await getPaceKnobs(),
  };
}
