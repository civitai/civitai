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
  songId: null,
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
      <SpotlightCardForm surface="Models" card={card} submitLabel="Save" onSubmit={onSubmit} />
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
      <SpotlightCardForm
        surface="Models"
        card={{ ...card, cover: null }}
        submitLabel="Save"
        onSubmit={onSubmit}
      />
    );

    await page.getByRole('button', { name: 'Save' }).click();

    await expect.element(page.getByText('Upload a cover.')).toBeVisible();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  test('a Music card takes its song as an id or an /images/ link, and clears it when emptied', async () => {
    const onSubmit = vi.fn(async () => true);
    await renderWithProviders(
      <SpotlightCardForm
        surface="Music"
        card={{ ...card, songId: 11 }}
        submitLabel="Save"
        onSubmit={onSubmit}
      />
    );
    const song = page.getByRole('textbox', { name: 'Song' });
    await expect.element(song).toHaveValue('11');

    await song.fill('https://civitai.com/images/123?postId=4');
    await page.getByRole('button', { name: 'Save' }).click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]).toEqual([expect.objectContaining({ songId: 123 })]);

    await song.fill('456');
    await page.getByRole('button', { name: 'Save' }).click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1]).toEqual([expect.objectContaining({ songId: 456 })]);

    await song.fill('');
    await page.getByRole('button', { name: 'Save' }).click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(3));
    expect(onSubmit.mock.calls[2]).toEqual([expect.objectContaining({ songId: null })]);
  });

  test('refuses a song that is neither an id nor an /images/ link', async () => {
    const onSubmit = vi.fn(async () => true);
    await renderWithProviders(
      <SpotlightCardForm surface="Music" card={card} submitLabel="Save" onSubmit={onSubmit} />
    );
    await page.getByRole('textbox', { name: 'Song' }).fill('/models/5');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.element(page.getByText("Enter the song's id or its /images/ link.")).toBeVisible();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  test('a Models card offers no song', async () => {
    await renderWithProviders(
      <SpotlightCardForm surface="Models" card={card} submitLabel="Save" onSubmit={vi.fn()} />
    );
    await expect.element(page.getByRole('textbox', { name: 'Title' })).toBeVisible();
    expect(page.getByRole('textbox', { name: 'Song' }).elements()).toHaveLength(0);
  });
});
