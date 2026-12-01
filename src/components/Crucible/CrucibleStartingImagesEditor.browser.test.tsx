import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { CrucibleStartingImagesEditor } from '~/components/Crucible/CrucibleStartingImagesEditor';

const images = [{ id: 1, url: 'uuid-1', width: 512, height: 512 }];

const editor = (props: { started: boolean; isModerator: boolean }) => (
  <ScriptedTrpcNetwork answer={() => undefined}>
    <FeatureFlagsProvider flags={{} as FeatureAccess}>
      <BrowserSettingsProvider>
        <CrucibleStartingImagesEditor crucibleId={1} images={images} mode="flag" {...props} />
      </BrowserSettingsProvider>
    </FeatureFlagsProvider>
  </ScriptedTrpcNetwork>
);

describe('CrucibleStartingImagesEditor', () => {
  test('lets an owner of a started crucible see but not change them', async () => {
    renderWithProviders(editor({ started: true, isModerator: false }));

    await expect
      .element(page.getByText("These can't change once the crucible has started."))
      .toBeVisible();
    expect(page.getByRole('button', { name: 'Save starting images' }).elements()).toHaveLength(0);
  });

  test('offers a moderator save only after a change', async () => {
    renderWithProviders(editor({ started: true, isModerator: true }));

    const save = page.getByRole('button', { name: 'Save starting images' });
    await expect.element(save).toBeDisabled();
    await page.getByRole('button', { name: 'Remove starting image' }).click();
    await expect.element(save).toBeEnabled();
  });
});
