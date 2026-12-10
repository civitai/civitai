import type { ReviewKind } from '~/components/CreatorShop/Review/review.constants';
import { STICKER_SIZE } from '~/shared/utils/sticker-token';

export type ReviewReason = { label: string; text: string };

const copyright: ReviewReason = {
  label: 'Copyright / IP',
  // Quotes the rule in CreatorShopSubmitModal's warning alert; keep the two in sync.
  text: 'Copyright / IP - We explicitly state "All cosmetics must be ... your own original design. No characters, logos or symbols from brands or franchises you don\'t own, even redrawn."',
};
const visualQuality: ReviewReason = { label: 'Visual quality', text: 'Visual quality' };
const nsfw: ReviewReason = { label: 'NSFW', text: 'NSFW' };

const packReasons: ReviewReason[] = [
  copyright,
  { label: 'Cover', text: 'Cover' },
  { label: 'Pricing', text: 'Pricing' },
  nsfw,
];

const reasonsByKind: Record<ReviewKind, ReviewReason[]> = {
  badge: [
    copyright,
    {
      label: 'Not hexagonal',
      text: 'Not hexagonal - please review the standards. If you fail to abide by them, I will reject this.',
    },
    visualQuality,
    nsfw,
  ],
  frame: [
    copyright,
    {
      label: 'Covers the avatar',
      text: 'Covers too much of the avatar - at least 50% of it has to stay visible. Frame the image, do not cover the center.',
    },
    visualQuality,
    nsfw,
  ],
  profileBackground: [
    copyright,
    {
      label: 'Too much text',
      text: 'Too much text - keep it light on text. One piece of large text is fine; small text meant to be read is not.',
    },
    visualQuality,
    nsfw,
  ],
  sidebarBackground: [
    copyright,
    {
      label: 'Has text',
      text: 'Has text - please avoid text. It sits behind the username and profile details.',
    },
    {
      label: 'Busy centre',
      text: 'Busy centre - keep the centre calm enough that the avatar stays easy to see.',
    },
    visualQuality,
    nsfw,
  ],
  sticker: [
    copyright,
    {
      label: `Unreadable at ${STICKER_SIZE.inline}px`,
      text: `Unreadable at ${STICKER_SIZE.inline}px - stickers mostly show inline with text at ${STICKER_SIZE.inline}px, and the detail here disappears at that size.`,
    },
    { label: 'Slug', text: 'Slug - please pick a slug people will actually type.' },
    visualQuality,
    nsfw,
  ],
  pack: packReasons,
  mysteryPack: packReasons,
  other: [copyright, visualQuality, nsfw],
};

/** The quick reasons a moderator can drop into the note, for what they are reviewing. */
export const reviewReasonsFor = (kind: ReviewKind) => reasonsByKind[kind];

/** Adds a reason's wording to the note, or takes it back out if it is already there. */
export function toggleReason(note: string, text: string) {
  if (note.includes(text))
    return note
      .replace(text, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  return note.trim() ? `${note.trim()} ${text}` : text;
}
