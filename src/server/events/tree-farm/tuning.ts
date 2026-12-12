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

/** A row is hand-editable JSON: anything but a whole number in 1..max falls back to the default. */
const wholeInRange = (value: unknown, max: number, fallback: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
    ? value
    : fallback;

export const resolveLineSlots = (value: unknown) =>
  wholeInRange(value, TREE_LINE_SLOTS_MAX, TREE_LINE_SLOTS);

// Per pod for a minute: staging runs every minute from the job and up to every 3 s from page polling.
const lineSlotsMemo = createTtlMemo(
  async () => resolveLineSlots(await dbKV.get<unknown>(TREE_LINE_SLOTS_KEY)),
  60_000
);

/** Falls back to the compiled size so a failed config read never stops staging. */
export const getLineSlots = () => lineSlotsMemo().catch(() => TREE_LINE_SLOTS);

const resolveLoadInSeconds = (value: unknown) =>
  wholeInRange(value, TREE_LOAD_IN_SECONDS_MAX, TREE_LOAD_IN_SECONDS);

// Per pod for a minute: shipping runs every minute from the job and up to every 3 s from page polling.
const loadInMemo = createTtlMemo(
  async () => resolveLoadInSeconds(await dbKV.get<unknown>(TREE_LOAD_IN_SECONDS_KEY)),
  60_000
);

/** How long a full tree waits before it ships, in ms. A failed config read falls back to the default. */
export const getLoadInMs = async () =>
  (await loadInMemo().catch(() => TREE_LOAD_IN_SECONDS)) * 1000;

export const PRIVATE_PLANTS_PER_DAY_KEY = `${TREE_FARM_2026_EVENT}:private-plants-per-day`;
/** Private plants a day across all players, so private trees never starve the public line. */
export const PRIVATE_PLANTS_PER_DAY = 250;
export const PRIVATE_PLANTS_PER_DAY_MAX = 1000;

export const resolvePrivatePlantsPerDay = (value: unknown) =>
  wholeInRange(value, PRIVATE_PLANTS_PER_DAY_MAX, PRIVATE_PLANTS_PER_DAY);

const privatePlantsPerDayMemo = createTtlMemo(
  async () => resolvePrivatePlantsPerDay(await dbKV.get<unknown>(PRIVATE_PLANTS_PER_DAY_KEY)),
  60_000
);

/** A failed config read falls back to the default, so planting never stops on it. */
export const getPrivatePlantsPerDay = () =>
  privatePlantsPerDayMemo().catch(() => PRIVATE_PLANTS_PER_DAY);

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

/** The valid fields of a stored row, each parsed alone, so one bad field never drops the rest. */
function storedOverrides<T extends Record<string, z.ZodType>>(shape: T, value: unknown) {
  const stored = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const overrides: Record<string, unknown> = {};
  for (const key of Object.keys(shape)) {
    const parsed = shape[key].safeParse(stored[key]);
    if (parsed.success) overrides[key] = parsed.data;
  }
  return overrides as { [K in keyof T]?: z.output<T[K]> };
}
const storedPaceOverrides = (value: unknown) => storedOverrides(paceKnobFields, value);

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

export const AUTO_HANG_KNOBS_KEY = `${TREE_FARM_2026_EVENT}:auto-hang`;

/** Civchan's behaviour (auto-hang.service.ts), tuned live from one KeyValue row. */
export const autoHangKnobsSchema = z.object({
  /** Ends a tick before any candidate read. */
  paused: z.boolean(),
  /** Bot hangs per UTC clock hour. 0 until a moderator sets it, so a deploy hangs nothing by itself. */
  perHourMax: z.number().int().min(0).max(10_000),
  /** A tick's budget grows by one hang per this many opted-in players. */
  playersPerHangPerTick: z.number().int().min(1).max(1_000),
  /** Hard cap on one tick's budget. */
  maxPerTick: z.number().int().min(0).max(1_000),
  /** A tick stops here, before the next one starts. */
  wallMs: z.number().int().min(5_000).max(50_000),
  /** How often tree state is re-read during a tick; 0 re-reads it before every hang. */
  refetchMs: z.number().int().min(0).max(50_000),
  /** The tree a tick starts on. */
  treeOrder: z.enum(['fullest', 'most-room']),
  /** Where she goes when her tree fills. */
  nextTree: z.enum(['nearest-slot', 'fullest']),
  /** Wanted distance (fractions of the tree) between her ornament and the nearest one on it. */
  spotMinGap: z.number().min(0).max(0.5),
  /** She stops this long before the event ends, clear of the end ship. */
  stopBeforeEndMs: z.number().int().min(0).max(3_600_000),
  /** A player a tick finds unhangable is left out of ticks for this long; 0 re-checks every tick. */
  skipUnhangableMs: z.number().int().min(0).max(86_400_000),
});
export type AutoHangKnobs = z.infer<typeof autoHangKnobsSchema>;

export const DEFAULT_AUTO_HANG_KNOBS: AutoHangKnobs = {
  paused: false,
  perHourMax: 0,
  playersPerHangPerTick: 5,
  maxPerTick: 200,
  wallMs: 45_000,
  refetchMs: 10_000,
  treeOrder: 'fullest',
  nextTree: 'nearest-slot',
  spotMinGap: 0.08,
  stopBeforeEndMs: 120_000,
  skipUnhangableMs: 900_000,
};

const storedAutoHangOverrides = (value: unknown) =>
  storedOverrides(autoHangKnobsSchema.shape, value);

export const resolveAutoHangKnobs = (value: unknown): AutoHangKnobs => ({
  ...DEFAULT_AUTO_HANG_KNOBS,
  ...storedAutoHangOverrides(value),
});

/**
 * Read fresh, not memoised: the job reads it once a tick, so a change applies at the next tick. A
 * failed read is the defaults, whose `perHourMax` of 0 hangs nothing.
 */
export const getAutoHangKnobs = async () =>
  resolveAutoHangKnobs(await dbKV.get<unknown>(AUTO_HANG_KNOBS_KEY).catch(() => null));

export function __clearTuningMemosForTests() {
  lineSlotsMemo.clear();
  paceKnobsMemo.clear();
  loadInMemo.clear();
  privatePlantsPerDayMemo.clear();
}

/**
 * Moderator tuning without a deploy; other pods pick a change up within a minute. Lowering the line
 * size never pulls a tree; the dropped slots are just not refilled.
 */
export async function setTreeFarmTuning({
  lineSlots,
  loadInSeconds,
  privatePlantsPerDay,
  pace,
  autoHang,
  moderatorId,
}: {
  lineSlots?: number;
  /** A tree already full ships on the new wait, counted from when it filled, once each pod's memo expires (≤60 s). */
  loadInSeconds?: number;
  privatePlantsPerDay?: number;
  pace?: Partial<PaceKnobs>;
  autoHang?: Partial<AutoHangKnobs>;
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
  if (privatePlantsPerDay !== undefined) {
    const previous = resolvePrivatePlantsPerDay(
      await dbKV.get<unknown>(PRIVATE_PLANTS_PER_DAY_KEY)
    );
    await dbKV.set(PRIVATE_PLANTS_PER_DAY_KEY, privatePlantsPerDay);
    privatePlantsPerDayMemo.clear();
    logToAxiom({
      type: 'info',
      name: 'tree-farm-tuning-set',
      payload: {
        key: PRIVATE_PLANTS_PER_DAY_KEY,
        value: privatePlantsPerDay,
        previous,
        moderatorId,
      },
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
  if (autoHang && Object.keys(autoHang).length > 0) {
    const stored = await dbKV.get<unknown>(AUTO_HANG_KNOBS_KEY);
    const previous = resolveAutoHangKnobs(stored);
    const value = autoHangKnobsSchema
      .partial()
      .parse({ ...storedAutoHangOverrides(stored), ...autoHang });
    await dbKV.set(AUTO_HANG_KNOBS_KEY, value);
    logToAxiom({
      type: 'info',
      name: 'tree-farm-tuning-set',
      payload: { key: AUTO_HANG_KNOBS_KEY, value, previous, moderatorId },
    });
  }
  return {
    lineSlots: await getLineSlots(),
    loadInSeconds: (await getLoadInMs()) / 1000,
    privatePlantsPerDay: await getPrivatePlantsPerDay(),
    pace: await getPaceKnobs(),
    autoHang: await getAutoHangKnobs(),
  };
}
