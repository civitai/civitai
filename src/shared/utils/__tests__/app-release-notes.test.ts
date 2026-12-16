import { describe, expect, it } from 'vitest';
import { pickReleaseNotes } from '~/shared/utils/app-release-notes';

// The display rule the operator chose: the developer's notes when they wrote any, else the
// generated ones, else nothing.
describe('pickReleaseNotes', () => {
  it("shows the developer's notes over the generated ones", () => {
    expect(
      pickReleaseNotes({
        developerNotes: 'Added a dark theme.',
        generatedNotes: '- New colour settings.',
      })
    ).toEqual({ text: 'Added a dark theme.', source: 'developer' });
  });

  it('falls back to the generated notes when the developer wrote none', () => {
    expect(
      pickReleaseNotes({ developerNotes: null, generatedNotes: '- Faster gallery loading.' })
    ).toEqual({ text: '- Faster gallery loading.', source: 'generated' });
  });

  it('treats blank developer notes as none, and trims what it shows', () => {
    expect(
      pickReleaseNotes({ developerNotes: ' \n\t ', generatedNotes: '  - Fixed sharing.  ' })
    ).toEqual({ text: '- Fixed sharing.', source: 'generated' });
  });

  it('shows nothing when neither text has any', () => {
    expect(pickReleaseNotes({ developerNotes: '', generatedNotes: undefined })).toBeNull();
    expect(pickReleaseNotes({ developerNotes: undefined, generatedNotes: '   ' })).toBeNull();
  });
});
