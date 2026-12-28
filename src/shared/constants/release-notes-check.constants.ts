/**
 * The agent review's RELEASE NOTES section: whether a version's "What's new" (the developer's
 * typed notes and the generated ones) matches what its diff actually changed.
 *
 * Unlike the three runner-written analyses (`agent-review-section.constants.ts`), Civitai runs
 * this check itself once the runner's report lands, in both lanes, and stores it against that
 * report (`app-release-notes.service.ts`, `runReleaseNotesCheck`). The panel renders it in its
 * own block, so nothing the runner emits can sit inside it.
 *
 * Client-safe: no zod, Prisma or React.
 */

export const RELEASE_NOTES_CHECK_SECTION = 'releaseNotes' as const;

export const RELEASE_NOTES_CHECK_LABEL = 'Release notes';

/** `unsupported`: the diff does not show it; `contradicted`: the diff shows otherwise;
 *  `missing`: a significant change the developer's notes leave out. */
export const RELEASE_NOTES_CHECK_PROBLEMS = ['unsupported', 'contradicted', 'missing'] as const;

export type ReleaseNotesCheckProblem = (typeof RELEASE_NOTES_CHECK_PROBLEMS)[number];

export const RELEASE_NOTES_CHECK_PROBLEM_LABELS: Record<ReleaseNotesCheckProblem, string> = {
  unsupported: 'Not in the diff',
  contradicted: 'Contradicted by the diff',
  missing: 'Change not mentioned',
};

export type ReleaseNotesCheckFinding = {
  /** Which text the claim is from. */
  notes: 'developer' | 'generated';
  problem: ReleaseNotesCheckProblem;
  claim: string;
  detail: string | null;
};

export type ReleaseNotesCheckView = {
  status: 'complete' | 'failed';
  /** The texts that were checked, so a later edit is visible against them. */
  checked: { developer: string | null; generated: string | null };
  findings: ReleaseNotesCheckFinding[];
  summary: string | null;
  reason?: string;
};
