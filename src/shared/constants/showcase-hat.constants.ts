import {
  BIRTHDAY_2026_ENDS_AT,
  BIRTHDAY_2026_EVENT,
  BIRTHDAY_2026_STARTS_AT,
} from '~/shared/constants/birthday2026.constants';

import {
  TREE_FARM_2026_EVENT,
  TREE_FARM_CLAIM_END,
} from '~/shared/constants/treefarm2026.constants';

// The event whose hats can be showcased on avatars (src/server/events/showcase-hat.ts). Shared by the
// server and the roster cards, which draw nothing showcase-specific outside this window.
// shortcut: avatar hats are one event, by constant; the cache and avatar draw read only this one.
export const SHOWCASE_EVENT = {
  name: BIRTHDAY_2026_EVENT,
  startDate: BIRTHDAY_2026_STARTS_AT,
  endDate: BIRTHDAY_2026_ENDS_AT,
} as const;

// An event whose showcase pick is an ornament (a Sticker), never drawn on an avatar. The pick sits in
// the same User.settings key as a hat's, per event.
// shortcut: one event per kind, by constant. Make the showcase config a field on the event definition
// when a second event wants it.
export const SHOWCASE_ORNAMENT_EVENT = TREE_FARM_2026_EVENT;

// Ornament picks outlive the event: the boards that show them refresh until milestone claims close.
export const canPickShowcaseOrnament = (now = new Date()) => now < TREE_FARM_CLAIM_END;

export const isShowcaseLive = (now = new Date()) =>
  now >= SHOWCASE_EVENT.startDate && now < SHOWCASE_EVENT.endDate;
