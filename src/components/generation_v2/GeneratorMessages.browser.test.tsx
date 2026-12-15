import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { GeneratorMessageAlert } from '~/components/generation_v2/GeneratorMessages';
import { generatorMessageSchema } from '~/shared/generation/messages';

const message = (link?: { url: string; label?: string }) =>
  generatorMessageSchema.parse({
    id: 'm1',
    kind: 'info',
    message: 'Prices change on the 15th.',
    dismissible: false,
    link,
  });

describe('GeneratorMessageAlert link', () => {
  test('renders no anchor without a link', async () => {
    renderWithProviders(<GeneratorMessageAlert message={message()} />);
    await expect.element(page.getByText('Prices change on the 15th.')).toBeInTheDocument();
    expect(document.querySelectorAll('a')).toHaveLength(0);
  });

  test('a root-relative link defaults its label and stays in the tab', async () => {
    renderWithProviders(<GeneratorMessageAlert message={message({ url: '/pricing' })} />);
    const anchor = page.getByRole('link', { name: 'Learn more' });
    await expect.element(anchor).toHaveAttribute('href', '/pricing');
    expect(document.querySelector('a')?.getAttribute('target')).toBeNull();
  });

  test('an absolute link uses its label and opens with rel=noopener', async () => {
    renderWithProviders(
      <GeneratorMessageAlert
        message={message({ url: 'https://civitai.com/articles/1', label: 'Read why' })}
      />
    );
    const anchor = page.getByRole('link', { name: 'Read why' });
    await expect.element(anchor).toHaveAttribute('href', 'https://civitai.com/articles/1');
    await expect.element(anchor).toHaveAttribute('rel', 'noopener');
  });
});
