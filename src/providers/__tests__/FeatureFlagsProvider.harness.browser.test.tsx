import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

function FlagReader() {
  const features = useFeatureFlags();
  return <p data-testid="flag">{features.imageSearchResources ? 'on' : 'off'}</p>;
}

// Wait for the reader, which renders either way, then read its text once: a dropped `flags`
// option fails here by name instead of as a polling timeout.
async function renderedFlag(...args: Parameters<typeof renderWithProviders>) {
  await renderWithProviders(...args);
  await expect.element(page.getByTestId('flag')).toBeInTheDocument();
  return page.getByTestId('flag').element().textContent;
}

describe('renderWithProviders feature flags', () => {
  test('a component that reads useFeatureFlags renders with every flag off by default', async () => {
    expect(await renderedFlag(<FlagReader />)).toBe('off');
  });

  test('the flags option turns a flag on', async () => {
    expect(await renderedFlag(<FlagReader />, { flags: { imageSearchResources: true } })).toBe(
      'on'
    );
  });
});
