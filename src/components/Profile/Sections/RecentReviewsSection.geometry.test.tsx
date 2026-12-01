import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import { box, renderAtViewport } from '../../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import type { ProfileSectionProps } from '~/components/Profile/ProfileSection';
import sectionClasses from '~/components/Profile/ProfileSection.module.css';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { RecentReviewsSection } from './RecentReviewsSection';

afterEach(() => cleanup());

const review = {
  id: 1,
  user: { id: 2, username: 'reviewer', image: null, deletedAt: null, cosmetics: [] },
  recommended: true,
  createdAt: '2026-11-01T00:00:00Z',
  details: '<p>Great model, works well.</p>',
  model: { id: 3, name: 'Some model' },
  modelVersion: { id: 4 },
};

async function renderSection(profileRedesign: boolean) {
  await renderAtViewport(
    <ScriptedTrpcNetwork
      answer={(path) =>
        path === 'resourceReview.getInfinite'
          ? { items: [review, { ...review, id: 2, details: '<p>Second.</p>' }], nextCursor: null }
          : undefined
      }
    >
      <FeatureFlagsProvider flags={{ profileRedesign } as FeatureAccess}>
        <FixedSessionProvider user={{ id: 1, username: 'me' }}>
          <BrowserSettingsProvider>
            <IntersectionObserverProvider id="reviews-geometry">
              {/* The overview's redesign panel layout (pages/user/[username]/index.tsx). */}
              <div className={profileRedesign ? sectionClasses.panelLayout : undefined}>
                <div className={sectionClasses.panelCell}>
                  <RecentReviewsSection
                    user={{ id: 1, username: 'owner' } as ProfileSectionProps['user']}
                  />
                </div>
              </div>
            </IntersectionObserverProvider>
          </BrowserSettingsProvider>
        </FixedSessionProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    { width: 1280, height: 900 }
  );
  await expect.element(page.getByText('Great model, works well.')).toBeVisible();
  const panel = document.querySelector(`.${sectionClasses.profileSection}`)!;
  const card = document.querySelector('.mantine-Paper-root')!;
  const heading = page.getByText('Recent Reviews').element().closest('.mantine-Group-root')!
    .parentElement!;
  return { panel, card, heading };
}

describe('Recent Reviews on a redesigned profile panel', () => {
  test('a review has no fill or inset of its own: its text lines up with the heading', async () => {
    const { panel, card, heading } = await renderSection(true);
    const text = page.getByText('Great model, works well.').element();

    expect(getComputedStyle(card).backgroundColor).toBe('rgba(0, 0, 0, 0)');
    // The panel's own fill is what shows behind the review.
    expect(getComputedStyle(panel).backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
    expect(box(card).left).toBe(box(heading).left);
    expect(box(card).width).toBe(box(heading).width);
    expect(box(text).left).toBe(box(heading).left);
    // Reviews are told apart by a divider instead of a card.
    const second = document.querySelectorAll('.mantine-Paper-root')[1];
    expect(getComputedStyle(card).borderTopWidth).toBe('0px');
    expect(getComputedStyle(second).borderTopWidth).toBe('1px');
  });

  test('control: the legacy layout keeps its filled card at two thirds width', async () => {
    const { card, heading } = await renderSection(false);

    expect(getComputedStyle(card).backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
    expect(box(card).width).toBeLessThan(box(heading).width * 0.75);
  });
});
