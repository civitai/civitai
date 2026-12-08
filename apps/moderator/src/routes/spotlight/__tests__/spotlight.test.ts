import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The spotlight editor over `/api/mod/landing-spotlight/*`. The main app owns every rule; this page
 * reads the rows in order, sends only the fields the row's surface takes, sends `enable` the
 * `updatedAt` the moderator saw, and shows what the main app refused.
 */

vi.mock('$lib/server/db', async () => {
  const { capturingDb } = await import('../../../test/capture-sql');
  return { dbRead: capturingDb([], []), dbWrite: capturingDb([], []) };
});
vi.mock('$env/dynamic/private', () => ({ env: { CIVITAI_APP_URL: 'https://civitai.com' } }));
vi.mock('$app/server', () => ({
  getRequestEvent: () => ({
    locals: {},
    request: { headers: new Headers({ cookie: 'civ-token=the-moderators-session' }) },
  }),
}));

const { load, actions } = await import('../+page.server');

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let respond: (url: string) => Response;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  vi.unstubAllGlobals();
  calls = [];
  respond = () => json({ id: 1, affected: {} });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Promise.resolve(respond(String(url)));
  });
});

const row = (over: Record<string, unknown>) => ({
  id: 1,
  position: 0,
  enabled: false,
  title: 'Flux 3',
  hook: null,
  isLaunch: false,
  entityType: 'Model',
  entityId: 100,
  modelVersionId: null,
  articleId: null,
  coverImageId: 500,
  createdById: 4,
  updatedAt: '2026-12-08T10:00:00.123Z',
  skipReason: null,
  ...over,
});

type LoadEvent = Parameters<typeof load>[0];
type LoadResult = {
  surface: string;
  rows: { id: number; skipReason: string | null; updatedAt: string }[];
  loadError: string | null;
};
const runLoad = async (search: string) =>
  (await load({
    url: new URL(`http://mod.test/spotlight${search}`),
  } as unknown as LoadEvent)) as LoadResult;

type ActionName = keyof typeof actions;
type Refusal = { status: number; data: { error: string } };
const act = async (name: ActionName, fields: Record<string, string>) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  const event = {
    request: new Request('http://mod.test/spotlight', { method: 'POST', body }),
    locals: { user: { id: 4 } },
  };
  return (await actions[name](event as never)) as unknown;
};

describe('loading the spotlight rows', () => {
  it('reads the chosen surface and lists its rows in position order, with why a row would not show', async () => {
    respond = () =>
      json({
        items: [
          row({ id: 3, position: 2, entityType: 'Image', entityId: 30, coverImageId: null }),
          row({ id: 1, position: 0, entityType: 'Image', entityId: 10, coverImageId: null }),
          row({
            id: 2,
            position: 1,
            entityType: 'Image',
            entityId: 20,
            coverImageId: null,
            skipReason: 'song not public',
          }),
        ],
      });
    const data = await runLoad('?surface=Music');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe('https://civitai.com/api/mod/landing-spotlight/list?surface=Music');
    expect(data.surface).toBe('Music');
    expect(data.loadError).toBeNull();
    expect(data.rows.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(data.rows.map((r) => r.skipReason)).toEqual([null, 'song not public', null]);
  });

  it('shows Models when the surface is missing or unknown', async () => {
    respond = () => json({ items: [] });
    expect((await runLoad('')).surface).toBe('Models');
    expect((await runLoad('?surface=Videos')).surface).toBe('Models');
    expect(calls.map((c) => c.url)).toEqual([
      'https://civitai.com/api/mod/landing-spotlight/list?surface=Models',
      'https://civitai.com/api/mod/landing-spotlight/list?surface=Models',
    ]);
  });

  it("shows the main app's refusal instead of an empty list", async () => {
    respond = () => json({ error: 'Forbidden: moderators only.' }, 403);
    const data = await runLoad('');
    expect(data.rows).toEqual([]);
    expect(data.loadError).toContain('Forbidden: moderators only.');
  });
});

describe('enabling a row', () => {
  it('sends the updatedAt the moderator loaded, unchanged', async () => {
    expect(await act('enable', { id: '7', updatedAt: '2026-12-08T10:00:00.123Z' })).toEqual({
      success: true,
    });
    expect(calls).toEqual([
      {
        url: 'https://civitai.com/api/mod/landing-spotlight/enable',
        method: 'POST',
        body: { id: 7, updatedAt: '2026-12-08T10:00:00.123Z' },
      },
    ]);
  });

  it('turns a CONFLICT into the reload message', async () => {
    respond = () =>
      json({ error: 'Spotlight 7 changed since you loaded it; reload and review it again.' }, 409);
    const refused = (await act('enable', {
      id: '7',
      updatedAt: '2026-12-08T10:00:00.123Z',
    })) as Refusal;
    expect(refused.status).toBe(409);
    expect(refused.data.error).toBe(
      'This row changed since you loaded it; reload and review it again.'
    );
  });

  it('refuses without an updatedAt, before calling the main app', async () => {
    const refused = (await act('enable', { id: '7' })) as Refusal;
    expect(refused.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('shows any other refusal as the main app wrote it', async () => {
    respond = () => json({ error: 'The row has no cover; set coverImageId.' }, 400);
    const refused = (await act('enable', {
      id: '7',
      updatedAt: '2026-12-08T10:00:00.123Z',
    })) as Refusal;
    expect(refused.status).toBe(400);
    expect(refused.data.error).toContain('The row has no cover; set coverImageId.');
  });
});

const everyField = {
  title: '  Flux 3  ',
  hook: 'Out now',
  entityId: '100',
  modelVersionId: '101',
  coverImageId: '500',
  articleId: '',
  isLaunch: 'true',
};

describe('creating a row', () => {
  it('sends a Models row its model fields, a blank optional id as null', async () => {
    await act('create', { surface: 'Models', ...everyField });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://civitai.com/api/mod/landing-spotlight/create');
    expect(calls[0].body).toEqual({
      surface: 'Models',
      entityType: 'Model',
      title: 'Flux 3',
      hook: 'Out now',
      entityId: 100,
      modelVersionId: 101,
      coverImageId: 500,
      articleId: null,
      isLaunch: true,
    });
  });

  it('sends a Music row only the song fields, whatever else the form held', async () => {
    await act('create', { surface: 'Music', ...everyField, hook: '' });
    expect(calls[0].body).toEqual({
      surface: 'Music',
      entityType: 'Image',
      title: 'Flux 3',
      hook: null,
      entityId: 100,
    });
  });

  it('refuses a Models row without a cover, before calling the main app', async () => {
    const refused = (await act('create', {
      surface: 'Models',
      ...everyField,
      coverImageId: '',
    })) as Refusal;
    expect(refused.status).toBe(400);
    expect(refused.data.error).toBe('Cover image id is required.');
    expect(calls).toEqual([]);
  });

  it("shows the main app's refusal", async () => {
    respond = () => json({ error: 'The model is not owned by the official account.' }, 400);
    const refused = (await act('create', { surface: 'Models', ...everyField })) as Refusal;
    expect(refused.status).toBe(400);
    expect(refused.data.error).toContain('The model is not owned by the official account.');
  });
});

describe('editing a row', () => {
  it('sends a Music row only the song fields', async () => {
    await act('update', { id: '9', surface: 'Music', ...everyField });
    expect(calls[0].url).toBe('https://civitai.com/api/mod/landing-spotlight/update');
    expect(calls[0].body).toEqual({ id: 9, title: 'Flux 3', hook: 'Out now', entityId: 100 });
  });

  it('sends a Models row every model field, unchecked launch as false', async () => {
    await act('update', { id: '9', surface: 'Models', ...everyField, isLaunch: '' });
    expect(calls[0].body).toEqual({
      id: 9,
      title: 'Flux 3',
      hook: 'Out now',
      entityId: 100,
      modelVersionId: 101,
      coverImageId: 500,
      articleId: null,
      isLaunch: false,
    });
  });
});

describe('disabling, deleting and reordering', () => {
  it('disables and deletes by id', async () => {
    await act('disable', { id: '5' });
    await act('delete', { id: '6' });
    expect(calls.map((c) => [c.url, c.body])).toEqual([
      ['https://civitai.com/api/mod/landing-spotlight/disable', { id: 5 }],
      ['https://civitai.com/api/mod/landing-spotlight/delete', { id: 6 }],
    ]);
  });

  it('sends the new order for the surface', async () => {
    await act('reorder', { surface: 'Music', orderedIds: '3,1,2' });
    expect(calls[0].url).toBe('https://civitai.com/api/mod/landing-spotlight/reorder');
    expect(calls[0].body).toEqual({ surface: 'Music', orderedIds: [3, 1, 2] });
  });
});
