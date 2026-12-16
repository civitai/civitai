import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ComponentProps } from 'react';
import { LOADABLE_IMAGE_DATA_URI, renderAtViewport } from '../../../../../test/geometry-setup';
import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ReviewStage, useStagePrefs } from '~/components/CreatorShop/Review/ReviewStage';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { ScriptedTrpcNetwork } from '../../../../../test/scriptedTrpcNetwork';

type StageProps = ComponentProps<typeof ReviewStage>;
const DESKTOP = { width: 1280, height: 800 } as const;

function Stage({ cosmetic }: { cosmetic: StageProps['cosmetic'] }) {
  return (
    <SignedOutSessionProvider>
      <ScriptedTrpcNetwork answer={() => undefined}>
        <FeatureFlagsProvider flags={{ profileRedesign: true } as FeatureAccess}>
          <AccountProvider>
            <BrowserSettingsProvider>
              <StageWithPrefs cosmetic={cosmetic} />
            </BrowserSettingsProvider>
          </AccountProvider>
        </FeatureFlagsProvider>
      </ScriptedTrpcNetwork>
    </SignedOutSessionProvider>
  );
}

function StageWithPrefs({ cosmetic }: { cosmetic: StageProps['cosmetic'] }) {
  const prefs = useStagePrefs();
  return (
    <ReviewStage
      kind="sidebarBackground"
      title="Sidebar art"
      artUrl={LOADABLE_IMAGE_DATA_URI}
      cosmetic={cosmetic}
      offsets={null}
      pickedMember={null}
      onPickMember={() => undefined}
      prefs={prefs}
    />
  );
}

const sidebarCosmetic = {
  id: 1,
  name: 'Sidebar art',
  type: 'SidebarBackground',
  data: { url: LOADABLE_IMAGE_DATA_URI, type: 'image' },
} as unknown as StageProps['cosmetic'];

describe('ReviewStage sidebar background', () => {
  beforeEach(() => localStorage.clear());

  test('the outline pill draws and hides the outlines in both views', async () => {
    await renderAtViewport(<Stage cosmetic={sidebarCosmetic} />, DESKTOP);
    const outline = page.getByTestId('sidebar-outline-art');
    await expect.element(page.getByTestId('profile-sidebar-preview')).toBeInTheDocument();
    await expect.element(outline).toBeInTheDocument();

    await userEvent.click(page.getByRole('button', { name: 'Artwork only' }));
    await expect.element(page.getByTestId('profile-sidebar-preview')).not.toBeInTheDocument();
    await expect.element(outline).toBeVisible();
    await expect.element(page.getByTestId('sidebar-outline-avatar')).toBeVisible();

    await userEvent.click(page.getByRole('button', { name: 'Art and avatar outline' }));
    await expect.element(outline).not.toBeInTheDocument();
    await userEvent.click(page.getByRole('button', { name: 'On a profile' }));
    await expect.element(page.getByTestId('profile-sidebar-preview')).toBeInTheDocument();
    await expect.element(outline).not.toBeInTheDocument();
  });

  test('without cosmetic data there is no art preview to outline, so no pill', async () => {
    await renderAtViewport(<Stage cosmetic={null} />, DESKTOP);
    await expect.element(page.getByRole('button', { name: 'Dark' })).toBeVisible();
    await expect
      .element(page.getByRole('button', { name: 'Art and avatar outline' }))
      .not.toBeInTheDocument();
  });
});
