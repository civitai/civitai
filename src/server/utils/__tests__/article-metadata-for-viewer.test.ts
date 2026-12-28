import { describe, expect, it } from 'vitest';
import type { ArticleMetadata } from '~/server/schema/article.schema';
import { articleMetadataForViewer } from '~/server/utils/article-metadata-for-viewer';

const MODERATOR_ID = 77;
const stamp = {
  theme: 'x',
  unpublishedAt: '2026-12-01T00:00:00.000Z',
  unpublishedBy: MODERATOR_ID,
  statusBeforeViolation: 'Published',
} satisfies ArticleMetadata;

const owner = { isOwner: true };
const reader = { isOwner: false };

describe('articleMetadataForViewer', () => {
  it("never sends the author the moderator's id or the block's bookkeeping", () => {
    const shown = articleMetadataForViewer({ ...stamp, unpublishedReason: 'spam' }, owner);
    expect(shown).not.toHaveProperty('unpublishedBy');
    expect(shown).not.toHaveProperty('statusBeforeViolation');
    expect(shown).toMatchObject({ theme: 'x', unpublishedReason: 'spam' });
  });

  it('sends the author the note a moderator wrote for "other", which the banner shows', () => {
    const shown = articleMetadataForViewer(
      { ...stamp, unpublishedReason: 'other', customMessage: 'Please credit the source.' },
      owner
    );
    expect(shown).toMatchObject({
      unpublishedReason: 'other',
      customMessage: 'Please credit the source.',
    });
  });

  // The picker labels the note "internal" for every reason but `other`.
  it('keeps the internal note of any other reason from the author', () => {
    const shown = articleMetadataForViewer(
      { ...stamp, unpublishedReason: 'spam', customMessage: 'internal note' },
      owner
    );
    expect(shown).not.toHaveProperty('customMessage');
  });

  it('sends the author a reason the banner has no words for as a Terms of Service takedown', () => {
    const general = articleMetadataForViewer(
      { ...stamp, unpublishedReason: 'terms-of-service' },
      owner
    );
    const unknown = articleMetadataForViewer(
      { ...stamp, unpublishedReason: 'made-up-reason', customMessage: 'internal note' },
      owner
    );
    expect(unknown).toEqual(general);
  });

  it('leaves an article with no reason without one', () => {
    expect(articleMetadataForViewer({ ...stamp }, owner)).not.toHaveProperty('unpublishedReason');
  });

  // The record stays on an article published again, where anyone can read it.
  it('sends anyone else none of the unpublish record', () => {
    expect(
      articleMetadataForViewer(
        { ...stamp, unpublishedReason: 'other', customMessage: 'note' },
        reader
      )
    ).toEqual({ theme: 'x' });
  });

  it('sends a moderator all of it', () => {
    const metadata = { ...stamp, unpublishedReason: 'made-up-reason', customMessage: 'note' };
    expect(articleMetadataForViewer(metadata, { isOwner: false, isModerator: true })).toBe(
      metadata
    );
  });
});
