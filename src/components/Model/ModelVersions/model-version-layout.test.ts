import { describe, expect, it } from 'vitest';
import {
  getDownloadAvailability,
  getModelVersionActionLayout,
  showRequestReviewFor,
} from './model-version-layout';

// A downloadable version with visible files — the inputs that decide the branch are varied per test.
const downloadable = {
  showRequestReview: false,
  showPublishButton: false,
  hideDownload: false,
  isComponentOnlyModel: false,
  hasVisibleFiles: true,
};

describe('getModelVersionActionLayout', () => {
  describe('branch selection', () => {
    it('prefers request-review over publish-pending when both apply', () => {
      const { branch } = getModelVersionActionLayout({
        ...downloadable,
        showRequestReview: true,
        showPublishButton: true,
      });

      expect(branch).toBe('request-review');
    });

    it('routes an owner-or-moderator on an unpublished version to publish-pending', () => {
      const { branch } = getModelVersionActionLayout({ ...downloadable, showPublishButton: true });

      expect(branch).toBe('publish-pending');
    });

    it('falls back to default when neither publish nor review applies', () => {
      const { branch } = getModelVersionActionLayout(downloadable);

      expect(branch).toBe('default');
    });
  });

  describe('download availability', () => {
    // The regression this module exists for: the download card used to live inside the `default`
    // branch's JSX, so routing to publish-pending (owner or moderator, unpublished, has files +
    // posts) removed every download control — including for a moderator reviewing a takedown, who
    // the server already answers with a signed URL.
    it('keeps the download section in the publish-pending branch', () => {
      const { branch, showDownloadSection } = getModelVersionActionLayout({
        ...downloadable,
        showPublishButton: true,
      });

      expect(branch).toBe('publish-pending');
      expect(showDownloadSection).toBe(true);
    });

    it('keeps the download section in the default branch', () => {
      expect(getModelVersionActionLayout(downloadable).showDownloadSection).toBe(true);
    });

    it('drops the download section in the request-review branch', () => {
      const { showDownloadSection } = getModelVersionActionLayout({
        ...downloadable,
        showRequestReview: true,
      });

      expect(showDownloadSection).toBe(false);
    });

    it.each([
      ['downloads are disabled for the version', { hideDownload: true }],
      ['the model is component-only', { isComponentOnlyModel: true }],
      ['there are no visible files', { hasVisibleFiles: false }],
    ])('hides the download section when %s, even while publish-pending', (_label, overrides) => {
      const { showDownloadSection } = getModelVersionActionLayout({
        ...downloadable,
        showPublishButton: true,
        ...overrides,
      });

      expect(showDownloadSection).toBe(false);
    });
  });
});

describe('showRequestReviewFor', () => {
  const owner = { isOwner: true, isModerator: false, violation: true, underReview: false };

  it('offers the owner a review of a violation nobody is reviewing yet', () => {
    expect(showRequestReviewFor(owner)).toBe(true);
  });

  it('hides it while a review is already pending, such as a Model rules hold', () => {
    expect(showRequestReviewFor({ ...owner, underReview: true })).toBe(false);
  });

  it('never shows it to a moderator, a non-owner, or without a violation', () => {
    expect(showRequestReviewFor({ ...owner, isModerator: true })).toBe(false);
    expect(showRequestReviewFor({ ...owner, isOwner: false })).toBe(false);
    expect(showRequestReviewFor({ ...owner, violation: false })).toBe(false);
  });
});

describe('getDownloadAvailability', () => {
  const genOnly = { downloadsDisabled: true };

  it('keeps the download section for a moderator on a Generation-Only version, with the moderator notice', () => {
    expect(
      getDownloadAvailability({
        ...genOnly,
        isDownloadable: true,
        isOwner: false,
        isModerator: true,
      })
    ).toEqual({
      hideDownload: false,
      notice: 'moderator',
    });
  });

  it('keeps the download section for the owner, with the owner notice', () => {
    expect(
      getDownloadAvailability({
        ...genOnly,
        isDownloadable: true,
        isOwner: true,
        isModerator: false,
      })
    ).toEqual({
      hideDownload: false,
      notice: 'owner',
    });
  });

  it('keeps the download section for a past buyer, with the viewer notice', () => {
    expect(
      getDownloadAvailability({
        ...genOnly,
        isDownloadable: true,
        isOwner: false,
        isModerator: false,
      })
    ).toEqual({ hideDownload: false, notice: 'viewer' });
  });

  it('still hides it from a viewer who is not owner, moderator or buyer', () => {
    expect(
      getDownloadAvailability({
        ...genOnly,
        isDownloadable: false,
        isOwner: false,
        isModerator: false,
      })
    ).toEqual({
      hideDownload: true,
      notice: 'viewer',
    });
  });

  it('shows no notice on a downloadable version', () => {
    expect(
      getDownloadAvailability({
        downloadsDisabled: false,
        isDownloadable: true,
        isOwner: false,
        isModerator: false,
      })
    ).toEqual({ hideDownload: false, notice: null });
  });
});

describe('getDownloadAvailability on a weights-locked version', () => {
  it('hides the download from everyone and tells only the owner and moderators why', () => {
    const locked = { weightsLocked: true, isDownloadable: true, downloadsDisabled: false };
    expect(getDownloadAvailability({ ...locked, isOwner: true, isModerator: false })).toEqual({
      hideDownload: true,
      notice: 'locked',
    });
    expect(getDownloadAvailability({ ...locked, isOwner: false, isModerator: true })).toEqual({
      hideDownload: true,
      notice: 'locked',
    });
    expect(getDownloadAvailability({ ...locked, isOwner: false, isModerator: false })).toEqual({
      hideDownload: true,
      notice: null,
    });
  });
});
