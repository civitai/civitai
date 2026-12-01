import { kohyaFamily } from '$lib/data/kohya';

export interface EtaRange {
  low: number;
  high: number;
  /** True when the centre comes from measured runs; false is the old flat rate with a wide band. */
  calibrated: boolean;
}

/**
 * Kohya SDXL-family wall-clock minutes = fixed overhead + per-step time. Measured on one NoobAI run
 * each: 2000 steps -> 80 min, 245 -> 21, 123 -> 17 (queue, data download and checkpoint saves are in
 * the overhead). The line gives 81 / 21 / 17.
 */
const KOHYA_SDXL_OVERHEAD_MIN = 13;
const KOHYA_SDXL_MIN_PER_STEP = 0.034;
const KOHYA_SDXL_BAND = [0.75, 1.35] as const;

/** Every other engine/model: the flat 18 min per 2,000 steps this app always showed, never measured,
 *  so the band is wide. */
const FLAT_MIN_PER_STEP = 18 / 2000;
const FLAT_BAND = [0.5, 2.5] as const;

export function trainingEtaRange(engine: string, ecosystem: string, steps: number): EtaRange {
  const calibrated = engine === 'kohya' && kohyaFamily(ecosystem) === 'sdxl';
  const centre = calibrated
    ? KOHYA_SDXL_OVERHEAD_MIN + steps * KOHYA_SDXL_MIN_PER_STEP
    : steps * FLAT_MIN_PER_STEP;
  const [lo, hi] = calibrated ? KOHYA_SDXL_BAND : FLAT_BAND;
  return {
    low: Math.max(1, Math.round(centre * lo)),
    high: Math.max(1, Math.ceil(centre * hi)),
    calibrated,
  };
}

/** The widest range across parallel runs (the batch finishes with its slowest). */
export function etaRangeLabel(ranges: EtaRange[]): string {
  const low = Math.max(...ranges.map((r) => r.low));
  const high = Math.max(...ranges.map((r) => r.high));
  const estimate = ranges.some((r) => !r.calibrated) ? ' (estimate)' : '';
  return `~${low === high ? low : `${low}–${high}`} min${estimate}`;
}
