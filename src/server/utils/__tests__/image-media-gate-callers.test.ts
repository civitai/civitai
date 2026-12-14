import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * `viewerCanSeeImageMedia` leaves a moderator the media of any row it is handed: what the CSAM review
 * withholds from moderators is dropped earlier, by the row's own read through
 * `imageVisibilityConditions`. A new caller must read its row that way too; add it here once it does.
 */
const CALLERS = [
  'src/server/controllers/image.controller.ts', // getImage
  'src/server/services/blocks/image-app-chip.service.ts', // assertImageVisibleToViewer
  'src/server/services/generation/generation.service.ts', // assertImageVisibleToViewer
  'src/server/services/image.service.ts', // getImageGenerationData: assertImageVisibleToViewer
];

describe('viewerCanSeeImageMedia callers', () => {
  it('are the reads whose row comes through imageVisibilityConditions', () => {
    const files = execFileSync(
      'git',
      ['grep', '--untracked', '-l', 'viewerCanSeeImageMedia(', '--', 'src', ':!**/__tests__/**'],
      { encoding: 'utf8' }
    )
      .split('\n')
      .filter((file) => file && file !== 'src/server/utils/image-media-visibility.ts');
    expect(files.sort()).toEqual(CALLERS);
  });
});
