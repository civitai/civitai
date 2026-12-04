import { describe, expect, it } from 'vitest';
import {
  holdsDownloadGrant,
  isVersionDownloadableFor,
} from '~/shared/utils/model-version-download';
import { ModelUsageControl } from '~/shared/utils/prisma/enums';

describe('holdsDownloadGrant', () => {
  it.each([
    [3, true],
    [2, true],
    [1, false],
    [0, false],
    // hasEntityAccess's "no grant" sentinel has every bit set; it must never read as a grant.
    [-1, false],
  ])('permissions %i → %s', (permissions, expected) => {
    expect(holdsDownloadGrant(permissions)).toBe(expected);
  });
});

// Policy: civitai/civitai#11653 (past download buyers keep download on Generation-only).
describe('isVersionDownloadableFor', () => {
  const viewer = { isOwnerOrMod: false, holdsDownload: false };

  it('lets a download-grant holder download a Generation-only version', () => {
    expect(
      isVersionDownloadableFor({
        ...viewer,
        usageControl: ModelUsageControl.Generation,
        holdsDownload: true,
      })
    ).toBe(true);
  });

  it('refuses a viewer without the grant on a Generation-only version', () => {
    expect(
      isVersionDownloadableFor({ ...viewer, usageControl: ModelUsageControl.Generation })
    ).toBe(false);
  });

  it.each([ModelUsageControl.InternalGeneration, ModelUsageControl.ExternalGeneration])(
    'refuses a grant holder on %s',
    (usageControl) => {
      expect(isVersionDownloadableFor({ ...viewer, usageControl, holdsDownload: true })).toBe(
        false
      );
    }
  );

  it('lets the owner or a moderator download any usage control', () => {
    expect(
      isVersionDownloadableFor({
        ...viewer,
        usageControl: ModelUsageControl.InternalGeneration,
        isOwnerOrMod: true,
      })
    ).toBe(true);
  });
});
