import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpotlightCardRow } from '~/components/Moderation/Spotlight/spotlight-card.api';
import {
  SPOTLIGHT_CARD_CONFLICT_MESSAGE,
  enableSpotlightCard,
  moveSpotlightCard,
} from '~/components/Moderation/Spotlight/spotlight-card.api';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify({ id: 1 }), { status: 200 })
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function sent(call = 0) {
  const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return { url, method: init.method, body: JSON.parse(String(init.body)) };
}

const row = (id: number): SpotlightCardRow => ({
  id,
  position: id,
  enabled: false,
  title: `Card ${id}`,
  color: 'indigo',
  songId: null,
  hook: null,
  href: null,
  buttons: [],
  badges: [],
  cover: null,
  updatedAt: `2026-12-08T10:00:0${id}.123Z`,
  skipReason: null,
  heroPosition: null,
  live: false,
});

describe('enable', () => {
  it("sends the list card's updatedAt as loaded", async () => {
    await enableSpotlightCard(row(3));
    expect(sent()).toEqual({
      url: '/api/mod/landing-spotlight-card/enable',
      method: 'POST',
      body: { id: 3, updatedAt: '2026-12-08T10:00:03.123Z' },
    });
  });

  it('maps a 409 to the reload message, and any other refusal to the API message', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Card 3 changed' }), { status: 409 })
    );
    await expect(enableSpotlightCard(row(3))).rejects.toThrow(SPOTLIGHT_CARD_CONFLICT_MESSAGE);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'The cover is not public' }), { status: 400 })
    );
    await expect(enableSpotlightCard(row(3))).rejects.toThrow('The cover is not public');

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'Invalid request',
          issues: [{ path: ['updatedAt'], message: 'Invalid date' }],
        }),
        { status: 400 }
      )
    );
    await expect(enableSpotlightCard(row(3))).rejects.toThrow(
      'Invalid request: updatedAt: Invalid date'
    );
  });
});

describe('move', () => {
  const rows = [row(1), row(2), row(3)];

  it('sends every id of the surface in the new order', async () => {
    await moveSpotlightCard('Models', rows, 3, 'up');
    expect(sent()).toEqual({
      url: '/api/mod/landing-spotlight-card/reorder',
      method: 'POST',
      body: { surface: 'Models', orderedIds: [1, 3, 2] },
    });

    await moveSpotlightCard('Music', rows, 1, 'down');
    expect(sent(1).body).toEqual({ surface: 'Music', orderedIds: [2, 1, 3] });
  });

  it('does nothing past either end', async () => {
    await moveSpotlightCard('Models', rows, 1, 'up');
    await moveSpotlightCard('Models', rows, 3, 'down');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
