import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { FormProvider, useForm } from 'react-hook-form';
import { ModelListingTabs } from '~/components/Resource/Forms/ModelListingTabs';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../../test/scriptedTrpcNetwork';

function Harness({ sfwName }: { sfwName: string | null }) {
  const form = useForm({
    defaultValues: {
      name: 'My model',
      description: '',
      sfwName,
      sfwDescription: sfwName == null ? null : '',
      nsfw: false,
    },
  });
  return (
    <FormProvider {...form}>
      <ModelListingTabs redFields={<label>Name field</label>} />
    </FormProvider>
  );
}

function renderOnGreen(sfwName: string | null) {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={{ isGreen: true } as FeatureAccess}>
        <Harness sfwName={sfwName} />
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

const tab = (site: 'civitai.com' | 'civitai.red') =>
  page.getByRole('tab', { name: new RegExp(site.replace('.', '\\.')) });

// Creators on civitai.com landed on a .com tab with no title field and could not find where to
// name their model. Without a .com override the title lives only on the .red tab.
test('on civitai.com a model with no .com override opens on the civitai.red tab', async () => {
  renderOnGreen(null);
  await expect.element(tab('civitai.red')).toHaveAttribute('aria-selected', 'true');
  await expect.element(tab('civitai.com')).toHaveAttribute('aria-selected', 'false');
});

test('on civitai.com a model with its own .com card opens on the civitai.com tab', async () => {
  renderOnGreen('Clean title');
  await expect.element(tab('civitai.com')).toHaveAttribute('aria-selected', 'true');
});

test('the not-customized civitai.com tab points to the civitai.red tab for the title', async () => {
  renderOnGreen(null);
  await userEvent.click(tab('civitai.com'));
  await expect
    .element(page.getByText('The title and description come from the civitai.red tab.'))
    .toBeVisible();
});
