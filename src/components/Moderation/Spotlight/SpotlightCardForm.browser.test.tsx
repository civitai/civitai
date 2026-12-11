import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { SpotlightCardForm } from '~/components/Moderation/Spotlight/SpotlightCardForm';
import type { SpotlightCardRow } from '~/components/Moderation/Spotlight/spotlight-card.api';

const card: SpotlightCardRow = {
  id: 7,
  position: 1,
  enabled: false,
  title: 'Launch week',
  hook: null,
  href: '/models/1',
  buttons: [],
  badges: [],
  color: 'indigo',
  cover: { id: 42, url: '0b9f4c3e-8d2a-4b6e-9f1a-2c3d4e5f6a7b', type: 'image' },
  updatedAt: '2026-12-08T10:00:00.000Z',
  skipReason: null,
  heroPosition: null,
  live: false,
};

describe('SpotlightCardForm', () => {
  test('sends the panel colour picked, with the card and its cover', async () => {
    const onSubmit = vi.fn(async () => true);
    await renderWithProviders(
      <SpotlightCardForm card={card} submitLabel="Save" onSubmit={onSubmit} />
    );

    await page.getByRole('textbox', { name: 'Panel colour' }).click();
    await page.getByRole('option', { name: 'teal' }).click();
    await page.getByRole('button', { name: 'Save' }).click();

    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]).toEqual([
      expect.objectContaining({
        title: 'Launch week',
        href: '/models/1',
        color: 'teal',
        cover: expect.objectContaining({ id: 42 }),
      }),
    ]);
  });

  test('asks for a cover and sends nothing without one', async () => {
    const onSubmit = vi.fn(async () => true);
    await renderWithProviders(
      <SpotlightCardForm card={{ ...card, cover: null }} submitLabel="Save" onSubmit={onSubmit} />
    );

    await page.getByRole('button', { name: 'Save' }).click();

    await expect.element(page.getByText('Upload a cover.')).toBeVisible();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
