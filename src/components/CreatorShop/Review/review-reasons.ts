export type ReviewReason = { label: string; text: string };

export const reviewReasons: ReviewReason[] = [
  {
    label: 'Copyright / IP',
    // Quotes the rule in CreatorShopSubmitModal's warning alert; keep the two in sync.
    text: 'Copyright / IP - We explicitly state "All cosmetics must be ... your own original design. No characters, logos or symbols from brands or franchises you don\'t own, even redrawn."',
  },
  {
    label: 'Hexagonal',
    text: 'Not hexagonal - please review the standards. If you fail to abide by them, I will reject this.',
  },
  { label: 'Visual quality', text: 'Visual quality' },
  { label: 'NSFW', text: 'NSFW' },
];

/** Adds a reason's wording to the note, or takes it back out if it is already there. */
export function toggleReason(note: string, text: string) {
  if (note.includes(text))
    return note
      .replace(text, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  return note.trim() ? `${note.trim()} ${text}` : text;
}
