// Page-local: the picker renders these, and a component importing `$lib/server/*` would drag the
// database client into the client bundle.
import { browsingLevelDescriptions, NsfwLevel } from '@civitai/shared';

export const SWEEP_ORDERS = ['newest', 'reactions'] as const;
export const SWEEP_MEDIA = ['image', 'video'] as const;
export type SweepMediaParam = (typeof SWEEP_MEDIA)[number];

/** The route segment is user input; this is the guard that turns it into the union. */
export const isSweepMedia = (value: string | undefined): value is SweepMediaParam =>
  (SWEEP_MEDIA as readonly string[]).includes(value ?? '');

export const ORDER_LABELS: Record<(typeof SWEEP_ORDERS)[number], string> = {
  newest: 'Newest first',
  reactions: 'Most reacted this week',
};

export const MEDIA_LABELS: Record<SweepMediaParam, string> = {
  image: 'Images',
  video: 'Videos',
};

/**
 * PG and PG-13 on both tabs — the two ratings things slip through as, and the sweep the mod team
 * actually runs (ClickUp 868kn82bf). Per media type rather than one constant because the two tabs are
 * separate sweeps with separate resume points, so this is where they would diverge if they ever did.
 */
export const DEFAULT_LEVELS: Record<SweepMediaParam, number[]> = {
  image: [NsfwLevel.PG, NsfwLevel.PG13],
  video: [NsfwLevel.PG, NsfwLevel.PG13],
};

/**
 * The ratings a sweep can target. `Blocked` is absent: it is a TOS action, not a rating, and an image
 * carrying it is not on the front page to audit.
 *
 * Confirmed against a screenshot of the live app (2026-08-09): its rating bar and filter offer exactly
 * PG / PG-13 / R / X / XXX. No re-extract needed.
 */
// Descriptions are the site-wide level lines, shown as tooltips on the rating buttons: the wording a moderator
// calibrates against, which a bare letter does not carry.
export const SWEEP_LEVELS = (
  [
    [NsfwLevel.PG, 'PG'],
    [NsfwLevel.PG13, 'PG-13'],
    [NsfwLevel.R, 'R'],
    [NsfwLevel.X, 'X'],
    [NsfwLevel.XXX, 'XXX'],
  ] as const
).map(([value, label]) => ({ value, label, description: browsingLevelDescriptions[value] }));
