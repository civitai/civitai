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

function Card({ linkedTo }: { linkedTo?: number }) {
  return (
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={{ canViewNsfw: true } as unknown as FeatureAccess}>
        <BrowserSettingsProvider>
          <HiddenPreferencesProvider>
            <BrowserRouterProvider>
              <div style={{ width: 450 }}>
                <ImageDiscussionCard imageId={IMAGE_ID} userId={OWNER} linkedTo={linkedTo} />
              </div>
            </BrowserRouterProvider>
          </HiddenPreferencesProvider>
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}
const render = (props: { linkedTo?: number } = {}) =>
  renderWithProviders(<Card {...props} />, { user: { id: OWNER, username: 'owner' } as never });

const header = () => page.getByRole('button', { name: /(Collapse|Expand) Discussion/ });

beforeEach(() => {
  calls = [];
  localStorage.clear();
});

describe('the Discussion card', () => {
  // Who reacted is on the reaction bar's hover card for the owner; a tab here repeated it.
  test('the comments, with no tabs and no read of who reacted', async () => {
    render();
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
    const screen = await render();
    await expect.element(header()).toHaveAttribute('aria-expanded', 'false');
    await screen.rerender(<Card linkedTo={777} />);
    await expect.element(header()).toHaveAttribute('aria-expanded', 'true');
  });
});
