/**
 * App release notes ("What's new"): which text a version shows. Client-safe (no zod, Prisma or
 * server imports): the store page, the review screens and the server all read this one rule.
 */

/** The most characters either text may have: the off-site changelog's bound, shared. */
export const OFFSITE_CHANGELOG_MAX = 2000;

/**
 * The text with NUL characters removed. Postgres text refuses them, so one reaching a write is a
 * 500 for the whole submit; they come from a notes file saved as UTF-16 and read as UTF-8.
 */
export function stripNulChars(text: string): string {
  return text.split('\u0000').join('');
}

export type ReleaseNotesSource = 'developer' | 'generated';

export type ReleaseNotesTexts = {
  developerNotes: string | null | undefined;
  generatedNotes: string | null | undefined;
};

export type PickedReleaseNotes = { text: string; source: ReleaseNotesSource };

/** The developer's notes when they wrote any, else the generated ones, else nothing. */
export function pickReleaseNotes(notes: ReleaseNotesTexts): PickedReleaseNotes | null {
  const developer = notes.developerNotes?.trim();
  if (developer) return { text: developer, source: 'developer' };
  const generated = notes.generatedNotes?.trim();
  if (generated) return { text: generated, source: 'generated' };
  return null;
}
