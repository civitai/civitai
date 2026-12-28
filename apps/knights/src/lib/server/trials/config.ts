export type RetireConfig = {
  freshMaxAgeDays: number;
  /** Reference ids per image-gate read when retiring. */
  retireGateChunk: number;
};

export const HARVEST: RetireConfig = {
  freshMaxAgeDays: 60,
  retireGateChunk: 1000,
};

/** The `KnightsHarvestCursor` row each completed harvest run stamps; the last-run gauge reads it. */
export const HARVEST_JOB_MARKER = 'job';
