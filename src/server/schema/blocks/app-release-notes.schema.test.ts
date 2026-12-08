import { describe, expect, it } from 'vitest';
import { updateReleaseNotesSchema } from '~/server/schema/blocks/app-release-notes.schema';
import { submitListingRevisionSchema } from '~/server/schema/blocks/offsite-listing.schema';

// A notes file saved as UTF-16 and read as UTF-8 carries NULs, and a Postgres text column refuses
// them: the write would 500. Every input that stores release-notes text strips them.
describe('release-notes text inputs strip NUL characters', () => {
  it('the off-site revision changelog', () => {
    const parsed = submitListingRevisionSchema.parse({
      shadowId: 'apl_shadow_1',
      changelog: 'S\u0000c\u0000o\u0000p\u0000e\u0000s',
    });
    expect(parsed.changelog).toBe('Scopes');
  });

  it("a moderator's edit of either text", () => {
    const parsed = updateReleaseNotesSchema.parse({
      publishRequestId: 'pubreq_1',
      developerNotes: 'D\u0000ev',
      generatedNotes: '\u0000Gen\u0000',
    });
    expect(parsed).toEqual({
      publishRequestId: 'pubreq_1',
      developerNotes: 'Dev',
      generatedNotes: 'Gen',
    });
  });
});
