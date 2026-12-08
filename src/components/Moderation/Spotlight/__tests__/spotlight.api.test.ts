import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SpotlightContent,
  SpotlightRow,
} from '~/components/Moderation/Spotlight/spotlight.api';
import {
  SPOTLIGHT_CONFLICT_MESSAGE,
  createSpotlight,
  enableSpotlight,
  moveSpotlight,
  resolveSpotlightLink,
  updateSpotlight,
} from '~/components/Moderation/Spotlight/spotlight.api';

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

const filled: SpotlightContent = {
  title: ' Flux 3 ',
  hook: '',
  entityId: 12,
  modelVersionId: 34,
  coverImageId: 56,
  articleId: null,
  isLaunch: true,
};

const row = (id: number, extra: Partial<SpotlightRow> = {}): SpotlightRow => ({
  id,
  position: id,
  enabled: false,
  title: `Row ${id}`,
  hook: null,
  isLaunch: false,
  entityType: 'Model',
  entityId: 100 + id,
  modelVersionId: null,
  articleId: null,
  coverImageId: 200 + id,
  createdById: 1,
  updatedAt: `2026-12-08T10:00:0${id}.123Z`,
  skipReason: null,
  heroPosition: null,
  thumbnail: null,
  ...extra,
});

describe('spotlight form payload per surface', () => {
  it('a Music form never sends the model fields, even when they hold values', async () => {
    await createSpotlight('Music', filled);
    expect(sent()).toEqual({
      url: '/api/mod/landing-spotlight/create',
      method: 'POST',
      body: { surface: 'Music', entityType: 'Image', title: 'Flux 3', hook: null, entityId: 12 },
    });

    await updateSpotlight(7, 'Music', filled);
    expect(sent(1).body).toEqual({ id: 7, title: 'Flux 3', hook: null, entityId: 12 });
  });

  it('a Models form sends its fields, and an optional id left out on edit as null so it clears', async () => {
    await createSpotlight('Models', filled);
    expect(sent().body).toEqual({
      surface: 'Models',
      entityType: 'Model',
      title: 'Flux 3',
      hook: null,
      entityId: 12,
      modelVersionId: 34,
      coverImageId: 56,
      articleId: null,
      isLaunch: true,
    });

    await updateSpotlight(7, 'Models', { ...filled, modelVersionId: undefined });
    expect(sent(1)).toEqual({
      url: '/api/mod/landing-spotlight/update',
      method: 'POST',
      body: {
        id: 7,
        title: 'Flux 3',
        hook: null,
        entityId: 12,
        modelVersionId: null,
        coverImageId: 56,
        articleId: null,
        isLaunch: true,
      },
    });
  });
});

describe('resolve', () => {
  it('sends the surface, the link and the target, and gives back the refusal the API names', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ kind: 'article' })));
    await resolveSpotlightLink('Models', 'https://civitai.com/articles/9?x=1', 'article');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('GET');
    expect(Object.fromEntries(new URL(url, 'http://x').searchParams)).toEqual({
      surface: 'Models',
      url: 'https://civitai.com/articles/9?x=1',
      target: 'article',
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Not a civitai song link.' }), { status: 400 })
    );
    await expect(resolveSpotlightLink('Music', 'hello')).rejects.toThrow(
      'Not a civitai song link.'
    );
  });
});

describe('enable', () => {
  it("sends the list row's updatedAt as loaded", async () => {
    await enableSpotlight(row(3));
    expect(sent()).toEqual({
      url: '/api/mod/landing-spotlight/enable',
      method: 'POST',
      body: { id: 3, updatedAt: '2026-12-08T10:00:03.123Z' },
    });
  });

  it('maps a 409 to the reload message, and any other refusal to the API message', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Row 3 changed' }), { status: 409 })
    );
    await expect(enableSpotlight(row(3))).rejects.toThrow(SPOTLIGHT_CONFLICT_MESSAGE);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'The cover is not public' }), { status: 400 })
    );
    await expect(enableSpotlight(row(3))).rejects.toThrow('The cover is not public');

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'Invalid request',
          issues: [{ path: ['updatedAt'], message: 'Invalid date' }],
        }),
        { status: 400 }
      )
    );
    await expect(enableSpotlight(row(3))).rejects.toThrow(
      'Invalid request: updatedAt: Invalid date'
    );
  });
});

describe('move', () => {
  const rows = [row(1), row(2), row(3)];

  it('sends every id of the surface in the new order', async () => {
    await moveSpotlight('Models', rows, 3, 'up');
    expect(sent()).toEqual({
      url: '/api/mod/landing-spotlight/reorder',
      method: 'POST',
      body: { surface: 'Models', orderedIds: [1, 3, 2] },
    });

    await moveSpotlight('Music', rows, 1, 'down');
    expect(sent(1).body).toEqual({ surface: 'Music', orderedIds: [2, 1, 3] });
  });

  it('does nothing past either end', async () => {
    await moveSpotlight('Models', rows, 1, 'up');
    await moveSpotlight('Models', rows, 3, 'down');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
