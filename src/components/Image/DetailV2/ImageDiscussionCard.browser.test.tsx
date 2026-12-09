import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, type ScriptedAnswer } from '../../../../test/scriptedTrpcNetwork';
import { BrowserRouterProvider } from '~/components/BrowserRouter/BrowserRouterProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ImageDiscussionCard } from '~/components/Image/DetailV2/ImageDiscussionCard';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { EMPTY_HIDDEN_CACHE } from '~/shared/hidden-preferences/compact';

const IMAGE_ID = 321;
const OWNER = 9;

let calls: { path: string; input: unknown }[] = [];
const answer: ScriptedAnswer = (path, input) => {
  calls.push({ path, input });
  if (path === 'reaction.getImageReactors')
    return [
      {
        userId: 30,
        username: 'reactor-a',
        deletedAt: null,
        profilePicture: null,
        reactions: ['Like'],
      },
    ];
  if (path === 'hiddenPreferences.getHidden') return EMPTY_HIDDEN_CACHE;
  // The comment section's own reads stay unanswered: these tests only need it mounted.
  return undefined;
};
const reactorReads = () => calls.filter((call) => call.path === 'reaction.getImageReactors');

function Card({ likedBy, linkedTo }: { likedBy: boolean; linkedTo?: number }) {
  return (
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={{ canViewNsfw: true } as unknown as FeatureAccess}>
        <BrowserSettingsProvider>
          <HiddenPreferencesProvider>
            <BrowserRouterProvider>
              <div style={{ width: 450 }}>
                <ImageDiscussionCard
                  imageId={IMAGE_ID}
                  userId={OWNER}
                  likedBy={likedBy}
                  linkedTo={linkedTo}
                />
              </div>
            </BrowserRouterProvider>
          </HiddenPreferencesProvider>
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}
const render = (props: { likedBy: boolean; linkedTo?: number }) =>
  renderWithProviders(<Card {...props} />, { user: { id: OWNER, username: 'owner' } as never });

const tab = (name: string) => page.getByRole('tab', { name });
const commentsPanel = () =>
  document.querySelector<HTMLElement>('[role="tabpanel"][id$="-panel-comments"]');
const header = () => page.getByRole('button', { name: /(Collapse|Expand) Discussion/ });

beforeEach(() => {
  calls = [];
  localStorage.clear();
});

describe('Discussion with a Liked by tab (the owner, flag on)', () => {
  test('opens on Comments, and reads who reacted only once Liked by is picked', async () => {
    render({ likedBy: true });
    await expect.element(tab('Comments')).toHaveAttribute('aria-selected', 'true');
    expect(reactorReads()).toHaveLength(0);

    await tab('Liked by').click();
    await expect.element(page.getByText('reactor-a')).toBeVisible();
    expect(reactorReads()).toEqual([
      { path: 'reaction.getImageReactors', input: { id: IMAGE_ID } },
    ]);
  });

  test('never remembers Liked by: the next page opens on Comments, with no read', async () => {
    const first = await render({ likedBy: true });
    await tab('Liked by').click();
    await expect.element(page.getByText('reactor-a')).toBeVisible();
    await first.unmount();
    calls = [];

    render({ likedBy: true });
    await expect.element(tab('Comments')).toHaveAttribute('aria-selected', 'true');
    expect(reactorReads()).toHaveLength(0);
  });

  test('keeps the comments mounted while Liked by is shown, so a draft survives', async () => {
    render({ likedBy: true });
    await expect.element(tab('Comments')).toBeVisible();
    // The comment section itself, which holds any draft.
    const section = commentsPanel()?.firstElementChild;
    expect(section).toBeTruthy();

    await tab('Liked by').click();
    await expect.element(page.getByText('reactor-a')).toBeVisible();
    expect(section!.isConnected).toBe(true);

    await tab('Comments').click();
    expect(commentsPanel()?.firstElementChild).toBe(section);
  });

  test('a comment link opens the folded card on Comments', async () => {
    localStorage.setItem('image-detail-section:discussion', 'false');
    const screen = await render({ likedBy: true });
    await expect.element(header()).toHaveAttribute('aria-expanded', 'false');

    await screen.rerender(<Card likedBy linkedTo={777} />);
    await expect.element(header()).toHaveAttribute('aria-expanded', 'true');
    await expect.element(tab('Comments')).toHaveAttribute('aria-selected', 'true');
  });

  test('a comment link while Liked by is shown brings the card back to Comments', async () => {
    const screen = await render({ likedBy: true, linkedTo: 1 });
    await tab('Liked by').click();
    await expect.element(tab('Liked by')).toHaveAttribute('aria-selected', 'true');

    await screen.rerender(<Card likedBy linkedTo={2} />);
    await expect.element(tab('Comments')).toHaveAttribute('aria-selected', 'true');
  });
});

describe("everyone else: today's Discussion card", () => {
  test('the comments, with no tabs and no read of who reacted', async () => {
    render({ likedBy: false });
    await expect.element(header()).toHaveAttribute('aria-expanded', 'true');
    // The comments rendered: the card's body, below its header, is not empty.
    await expect
      .poll(() => !!document.querySelector('.mantine-Card-root > div:last-child *'))
      .toBe(true);
    expect(page.getByRole('tablist').query()).toBeNull();
    expect(page.getByRole('tab', { name: 'Liked by' }).query()).toBeNull();
    expect(reactorReads()).toHaveLength(0);
  });

  test('a comment link opens the folded card', async () => {
    localStorage.setItem('image-detail-section:discussion', 'false');
    const screen = await render({ likedBy: false });
    await expect.element(header()).toHaveAttribute('aria-expanded', 'false');
    await screen.rerender(<Card likedBy={false} linkedTo={777} />);
    await expect.element(header()).toHaveAttribute('aria-expanded', 'true');
  });
});
