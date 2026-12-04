import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';

const { HiddenTagsSection } = await import('~/components/Image/AsPosts/GalleryModerationModal');

// The model gallery's Hidden Tags search hides gallery images, so it may only offer tags that can be
// on an image. A tag whose target is Model or Article alone can be saved but never hides anything.

let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({
    'tag.getAll': (input) =>
      (input as { query?: string }).query
        ? { items: [{ id: 1, name: 'graphic male nudity' }] }
        : { items: [] },
    'model.getGallerySettings': () => ({ hiddenTags: [], hiddenUsers: [], hiddenImages: [] }),
  });
});
afterEach(() => wire.restore());

describe('model gallery Hidden Tags search', () => {
  test('asks only for tags that can be on an image, moderation aliases included', async () => {
    renderWithTrpcWire(<HiddenTagsSection modelId={7} />, {
      viewer: { id: 1, username: 'viewer' },
      flags: {},
    });
    await userEvent.type(page.getByPlaceholder('Search tags to hide'), 'explicit');

    await expect
      .element(page.getByRole('option', { name: 'Explicit Male Nudity · moderation' }))
      .toBeVisible();
    const searches = wire.calls.filter(
      (c) => c.path === 'tag.getAll' && (c.input as { query?: string }).query === 'explicit'
    );
    expect(searches.length).toBeGreaterThan(0);
    for (const { input } of searches)
      expect(input).toMatchObject({ entityType: ['Image'], includeModerationAliases: true });
  });
});
