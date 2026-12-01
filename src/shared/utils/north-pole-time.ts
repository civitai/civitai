/**
 * "North Pole time": the Tree Farm's day and night follow Boise. Each tree's sky is generated for
 * the band it will be staged in. Client-safe (the page clock reads it too).
 */
export const NORTH_POLE_TIME_ZONE = 'America/Boise';

export const SKY_BANDS = ['dawn', 'day', 'dusk', 'night'] as const;
export type SkyBand = (typeof SKY_BANDS)[number];

/**
 * Local start of each band in minutes after midnight, in cycle order; a band runs until the next
 * starts. The one source for the tree recipe and the page. Set from Boise's December sun (MST all
 * month): sunrise 7:58 (Dec 1) to 8:18 (Dec 31), sunset 5:06-5:18 PM (timeanddate.com,
 * sunrise-sunset.org). Dawn opens about 45 min before sunrise; night falls about 45 min after sunset.
 */
const BAND_STARTS: { band: SkyBand; minute: number }[] = [
  { band: 'dawn', minute: 7 * 60 + 15 },
  { band: 'day', minute: 8 * 60 + 45 },
  { band: 'dusk', minute: 16 * 60 + 45 },
  { band: 'night', minute: 18 * 60 },
];

/** Hours and minutes on the North Pole clock. */
export function northPoleClock(at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: NORTH_POLE_TIME_ZONE,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return { hour, minute };
}

export function skyBandAt(at = new Date()): SkyBand {
  const { hour, minute } = northPoleClock(at);
  const now = hour * 60 + minute;
  let band: SkyBand = 'night';
  for (const start of BAND_STARTS) if (now >= start.minute) band = start.band;
  return band;
}

/** Bands ordered by distance from `band` around the cycle: itself, then next, previous, opposite. */
export function bandsNearest(band: SkyBand): SkyBand[] {
  const i = SKY_BANDS.indexOf(band);
  const n = SKY_BANDS.length;
  return [band, SKY_BANDS[(i + 1) % n], SKY_BANDS[(i + n - 1) % n], SKY_BANDS[(i + 2) % n]];
}

const DAY_MINUTES = 24 * 60;

/** Each band's keyframe: the midpoint of the band, in minutes after local midnight (night wraps). */
const BAND_MIDPOINTS = BAND_STARTS.map(({ band, minute }, i) => {
  const next = BAND_STARTS[(i + 1) % BAND_STARTS.length].minute;
  const length = (next - minute + DAY_MINUTES) % DAY_MINUTES;
  return { band, minute: (minute + length / 2) % DAY_MINUTES };
}).sort((a, b) => a.minute - b.minute);

/**
 * Where the sky is, for a page that keeps moving: each band is a keyframe at its midpoint, and the
 * sky blends linearly from one keyframe to the next, `from` → `to` at `blend` 0..1.
 */
export function skyBlendAt(at = new Date()): { from: SkyBand; to: SkyBand; blend: number } {
  const { hour, minute } = northPoleClock(at);
  const now = hour * 60 + minute + at.getUTCSeconds() / 60;
  const n = BAND_MIDPOINTS.length;
  for (let i = 0; i < n; i++) {
    const from = BAND_MIDPOINTS[i];
    const to = BAND_MIDPOINTS[(i + 1) % n];
    const span = (to.minute - from.minute + DAY_MINUTES) % DAY_MINUTES;
    const into = (now - from.minute + DAY_MINUTES) % DAY_MINUTES;
    if (into < span) return { from: from.band, to: to.band, blend: into / span };
  }
  return { from: BAND_MIDPOINTS[0].band, to: BAND_MIDPOINTS[0].band, blend: 1 };
}
