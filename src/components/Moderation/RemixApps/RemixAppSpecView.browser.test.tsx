import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { RemixAppSpecView } from '~/components/Moderation/RemixApps/RemixAppSpecView';
import { DEFAULT_ENGINE } from '~/shared/constants/remix-apps.constants';
import type { RemixDeclarativeSpec } from '~/shared/remix-apps/row.schema';
import { renderWithProviders } from '../../../../test/component-setup';

/**
 * The spec form stands in for the module when a mod approves on it, so everything that changes
 * what the app sends to the engine has to be on it.
 */
const SPEC: RemixDeclarativeSpec = {
  icon: 'pencil',
  engine: DEFAULT_ENGINE,
  asks: [
    { id: 'note', kind: 'text', prompt: 'Anything to add?', maxLength: 80 },
    { id: 'outfit', kind: 'image', prompt: 'An outfit to copy?' },
    {
      id: 'mood',
      kind: 'choice',
      prompt: 'Which mood?',
      options: [
        { value: 'calm', label: 'Calm', fragments: { tone: 'soft light' } },
        { value: 'bold', label: 'Bold', fragments: { tone: 'hard light' } },
      ],
    },
  ],
  steps: [
    {
      kind: 'image',
      prompt: 'Redraw it in {{tone}}. {{note}}',
      aspectRatio: 'source',
      quantity: 1,
      input: 'source',
      references: ['outfit'],
    },
  ],
};

describe('RemixAppSpecView', () => {
  test('shows which ask fills each placeholder, its limit, and every image sent beside the input', async () => {
    await renderWithProviders(<RemixAppSpecView spec={SPEC} />);
    await expect.element(page.getByText('{{note}}', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText('up to 80 characters')).toBeInTheDocument();
    await expect.element(page.getByText('· {{tone}} = soft light')).toBeInTheDocument();
    await expect
      .element(page.getByText('Also sent to the engine: the images from outfit'))
      .toBeInTheDocument();
  });
});
