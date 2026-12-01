import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { useState } from 'react';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { StartingImageInput } from '~/server/schema/crucible.schema';
import type { CrucibleStartingImageMode } from '~/shared/constants/crucible.constants';
import { CrucibleStartingImagesFields } from '~/components/Crucible/CrucibleStartingImagesFields';

const image = (n: number): StartingImageInput => ({
  id: n,
  url: `uuid-${n}`,
  width: 512,
  height: 512,
});

function Harness({ initial }: { initial: StartingImageInput[] }) {
  const [images, setImages] = useState(initial);
  const [mode, setMode] = useState<CrucibleStartingImageMode>('flag');
  return (
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={{} as FeatureAccess}>
        <BrowserSettingsProvider>
          <CrucibleStartingImagesFields
            images={images}
            mode={mode}
            onImagesChange={setImages}
            onModeChange={setMode}
            disabledModes={['enforce']}
          />
          <output data-testid="count">{images.length}</output>
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

describe('CrucibleStartingImagesFields', () => {
  test('asks nothing about misses while there is no image to miss', async () => {
    renderWithProviders(<Harness initial={[]} />);
    await expect.element(page.getByText('Starting images', { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toMatch(/doesn't edit one of them/);
  });

  test('asks what to do on a miss once there is an image', async () => {
    renderWithProviders(<Harness initial={[image(1)]} />);
    await expect.element(page.getByText("When an entry doesn't edit one of them")).toBeVisible();
  });

  test('removes an image, and stops offering the dropzone only at the maximum', async () => {
    renderWithProviders(<Harness initial={[1, 2, 3, 4].map(image)} />);
    await expect.element(page.getByText('4 is the most. Remove one to add another.')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Drag & drop starting images/);

    await page.getByRole('button', { name: 'Remove starting image' }).first().click();
    await expect.element(page.getByTestId('count')).toHaveTextContent('3');
    await expect
      .element(page.getByText('Drag & drop starting images here or click to browse'))
      .toBeVisible();
  });
});
