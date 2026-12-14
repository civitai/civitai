import * as z from 'zod';
import { OFFSITE_CHANGELOG_MAX, stripNulChars } from '~/shared/utils/app-release-notes';

export const getPublicReleaseNotesSchema = z.object({
  slug: z.string().min(1).max(64),
});

export const releaseNotesRequestSchema = z.object({
  publishRequestId: z.string().min(1).max(64),
});

/** A moderator's correction of either text; empty or `null` clears it. */
export const updateReleaseNotesSchema = releaseNotesRequestSchema.extend({
  developerNotes: z.string().max(OFFSITE_CHANGELOG_MAX).transform(stripNulChars).nullable(),
  generatedNotes: z.string().max(OFFSITE_CHANGELOG_MAX).transform(stripNulChars).nullable(),
});

export type UpdateReleaseNotesInput = z.infer<typeof updateReleaseNotesSchema>;
