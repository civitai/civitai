import { z } from 'zod';

/**
 * `/api/mod/remove-images` takes a violation ENUM plus a details string and forwards both onto the
 * ClickHouse `DeleteTOS` event. Sending only free text leaves a removal classified as nothing.
 * Mirrors `ViolationType` in the main app's `server/common/enums.ts`.
 */
export const VIOLATION_TYPES = [
  'realPerson',
  'realPersonNsfw',
  'realisticMinor',
  'realisticMinorNsfw',
  'animatedMinorNsfw',
  'schoolNsfw',
  'minorViolence',
  'bestiality',
  'sexualViolence',
  'mindAlteredNsfw',
  'fecalMatter',
  'gore',
  'diaper',
  'anorexia',
  'bodilyFluids',
  'incest',
  'hate',
  'non-ai',
  'spam',
  'likenessRequest',
  'other',
] as const;

/** The moderator-facing wording, mirroring the main app's `TOS_REASONS`. A `Record` over the union so
 *  a value added above without a label fails the build rather than rendering as its enum key. */
export const VIOLATION_LABELS: Record<(typeof VIOLATION_TYPES)[number], string> = {
  realPerson: 'Depicting Real People',
  realPersonNsfw: 'Depicting Real People in Mature Context',
  realisticMinor: 'Realistic Minor',
  realisticMinorNsfw: 'Realistic Minor in Mature Context',
  animatedMinorNsfw: 'Illustrated Minor in Mature Context',
  schoolNsfw: 'NSFW Minor in School Environment',
  minorViolence: 'Minor with Violence',
  bestiality: 'Bestiality',
  sexualViolence: 'Sex Violence',
  mindAlteredNsfw: 'Mind-Altered NSFW',
  fecalMatter: 'Scat/Fecal Matter',
  gore: 'Graphic Violence/Gore',
  diaper: 'Diapers',
  anorexia: 'Anorexia',
  bodilyFluids: 'Prohibited Bodily Fluids',
  incest: 'Incest',
  hate: 'Hate Speech/Extreme Political',
  'non-ai': 'Non-AI Content',
  spam: 'Spam',
  likenessRequest: 'Likeness/DMCA request',
  other: 'Other',
};

// Mirrors the main app's `tosReasonUserMessage`: labels that would misstate the removal if shown to its
// owner. No trailing period — the notification template appends one.
const USER_FACING_REASONS: Partial<Record<(typeof VIOLATION_TYPES)[number], string>> = {
  schoolNsfw:
    'School settings are moderated more strictly, and this was removed under that stricter standard',
  minorViolence: 'Violence against, or implied harm to, characters who appear young is not allowed',
  // Covers likeness and copyright requests alike, so it names the rule and not who asked.
  likenessRequest:
    "The image uses a real person's likeness or other protected content without the rights our rules require (Terms of Service, sections 9.3 and 9.6)",
};

export function violationUserMessage(violationType: string): string {
  return (
    USER_FACING_REASONS[violationType as keyof typeof USER_FACING_REASONS] ??
    VIOLATION_LABELS[violationType as keyof typeof VIOLATION_LABELS] ??
    violationType
  );
}

/**
 * The pair every removal action posts. `violationType` is an enum at `/api/mod/remove-images`, so an
 * unrecognised value is refused rather than forwarded as free text — a removal filed under nothing is
 * indistinguishable from one nobody classified.
 */
const emptyToUndefined = (v: unknown) => (v === '' ? undefined : v);

export const violationInputSchema = z.object({
  violationType: z.preprocess(emptyToUndefined, z.enum(VIOLATION_TYPES).optional()),
  violationDetails: z.preprocess(emptyToUndefined, z.string().trim().max(1000).optional()),
});
