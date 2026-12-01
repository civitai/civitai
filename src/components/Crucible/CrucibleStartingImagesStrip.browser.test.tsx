import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import type { ReactNode } from 'react';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { CrucibleStartingImagesStrip } from '~/components/Crucible/CrucibleStartingImagesStrip';

let startingImages: { images: Record<string, unknown>[]; hiddenCount: number };

function Network({ children }: { children: ReactNode }) {
  return (
    <ScriptedTrpcNetwork
      answer={(path) =>
        path === 'crucible.getStartingImages'
          ? startingImages
          : path === 'generation.getResourceDataByIds'
          ? []
          : undefined
      }
    >
      <FeatureFlagsProvider flags={{} as FeatureAccess}>
        <BrowserSettingsProvider>{children}</BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

const image = (id: number) => ({
  id,
  url: `uuid-${id}`,
  type: 'image',
  width: 512,
  height: 512,
  nsfwLevel: 1,
});
const strip = (canEdit: boolean) => (
  <Network>
    <CrucibleStartingImagesStrip crucibleId={1} canEdit={canEdit} requiredVersionIds={[]} />
  </Network>
);

describe('CrucibleStartingImagesStrip', () => {
  test('offers each image to edit, and says how many are hidden at the viewer’s level', async () => {
    startingImages = { images: [image(1), image(2)], hiddenCount: 3 };
    renderWithProviders(strip(true));

    await expect.element(page.getByText('3 hidden at your browsing level')).toBeVisible();
    expect(page.getByRole('button', { name: 'Edit this image' }).elements()).toHaveLength(2);
  });

  test('shows the images without edit buttons when the viewer cannot enter', async () => {
    startingImages = { images: [image(1)], hiddenCount: 0 };
    renderWithProviders(strip(false));

    await expect.element(page.getByText('Your entry must edit one of these')).toBeVisible();
    expect(page.getByRole('button', { name: 'Edit this image' }).elements()).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/hidden at your browsing level/);
  });

  test('renders nothing when the crucible has no starting images', async () => {
    startingImages = { images: [], hiddenCount: 0 };
    renderWithProviders(strip(true));

    expect(document.body.textContent).not.toMatch(/Starting Images/);
  });
});
