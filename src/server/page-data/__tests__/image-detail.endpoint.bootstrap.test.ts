import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { sessionCookieName } from '@civitai/auth';
import type * as AnnouncementService from '~/server/services/announcement.service';
import type * as ContentService from '~/server/services/content.service';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import type * as NavBannerService from '~/server/services/nav-banner.service';
import type * as SiteAlertService from '~/server/services/site-alert.service';
import type * as RedisCaches from '~/server/redis/caches';
import type * as ServerDomain from '~/server/utils/server-domain';
import type * as SystemCache from '~/server/services/system-cache';
import type * as UserService from '~/server/services/user.service';
import { fakeResponse, USERS } from '~/server/page-data/__tests__/image-detail.fixtures';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * How `GET /api/page-data/images/[imageId]` builds the request its settings bootstrap reads. Here
 * the bootstrap is NOT mocked — only the session store and the bootstrap's data sources are — so
 * what is pinned is the request the real bootstrap code sees:
 *
 *  - the session comes from the viewer's cookies, never from a `?token=` on the endpoint URL, as a
 *    server render's does;
 *  - the bootstrap's data is read for the same hosts a server render reads it for (the internal
 *    bootstrap host for ToS, see `bootstrapHost`; the viewer's for announcements), so the ToS and
 *    announcement seeds match the page;
 *  - the session cookie still rolls on the REAL response, for the viewer's own host;
 *  - with the flag off, nothing past the session lookup runs.
 */

const BOOTSTRAP_BASE_URL = 'http://bootstrap.test:3000';
const BOOTSTRAP_HOST = 'bootstrap.test:3000';
const PUBLIC_HOST = 'civitai.com';

const h = vi.hoisted(() => ({
  flagOn: { current: true },
  hostsSeen: [] as (string | undefined)[],
  hubSession: vi.fn(),
  roll: vi.fn(async () => undefined),
  bearer: vi.fn(async () => null as unknown),
  settings: vi.fn(async () => ({ features: {}, chat: undefined })),
  // Every seed answers with a value, not `undefined`: the body is JSON on the wire, which drops an
  // undefined member, and the keys test below checks the endpoint sends every seed.
  tosMeta: vi.fn(async (_args: unknown) => ({} as unknown)),
  // One announcement, so the viewer's site-announcements switch is read and answered too.
  announcements: vi.fn(async (_args: unknown) => [{ id: 41 }] as unknown[]),
}));

vi.mock('~/server/auth/bearer-token', () => ({ getSessionFromBearerToken: h.bearer }));
vi.mock('~/server/auth/session-client', () => ({
  getHubSession: h.hubSession,
  maybeRollHubCookie: h.roll,
  sessionClient: { getSessionUserById: vi.fn(async () => null) },
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlagsAsync: vi.fn(async () => ({ shellImages: h.flagOn.current ? true : undefined })),
  getFliptGatedEligibility: vi.fn(() => ({})),
}));
vi.mock('~/server/routers', async () => {
  const { buildFixtureRouter } = await import('~/server/page-data/__tests__/image-detail.fixtures');
  return { appRouter: await buildFixtureRouter() };
});
// Pass-through: records which host each caller derived its domain from.
vi.mock('~/server/utils/server-domain', async (importOriginal) => {
  const actual = await importOriginal<typeof ServerDomain>();
  return {
    ...actual,
    getRequestDomainColor: ((req: { headers?: { host?: string } }) => {
      h.hostsSeen.push(req?.headers?.host);
      return actual.getRequestDomainColor(req as never);
    }) as typeof actual.getRequestDomainColor,
  };
});
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  getUserContentSettings: h.settings,
}));
vi.mock('~/server/services/content.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ContentService>()),
  getTosMeta: h.tosMeta,
}));
vi.mock('~/server/services/announcement.service', async (importOriginal) => ({
  ...(await importOriginal<typeof AnnouncementService>()),
  getCurrentAnnouncements: h.announcements,
}));
vi.mock('~/server/services/nav-banner.service', async (importOriginal) => ({
  ...(await importOriginal<typeof NavBannerService>()),
  getNavBanners: vi.fn(async () => []),
}));
vi.mock('~/server/services/event-seeds.service', () => ({
  getEventSeeds: vi.fn(async () => [{ event: 'fixture', access: 'open' }]),
}));
vi.mock('~/server/services/site-alert.service', async (importOriginal) => ({
  ...(await importOriginal<typeof SiteAlertService>()),
  getActiveSiteAlerts: vi.fn(async () => ({ version: 2, alerts: [] })),
}));
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof RedisCaches>()),
  getUserFollows: vi.fn(async () => []),
}));
vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof SystemCache>()),
  getBrowsingSettingAddons: vi.fn(async () => []),
  getLiveNow: vi.fn(async () => false),
}));

const handler = (await import('~/pages/api/page-data/images/[imageId]')).default;
const { resolveSettingsBootstrapForRender, resolveSettingsBootstrapSeeds } = await import(
  '~/server/services/settings-bootstrap.service'
);

const OWNER_TOKEN = 'owner-cookie-token';
const cookies = () => ({ [sessionCookieName()]: OWNER_TOKEN });

async function fetchPageData(query = '') {
  const req = {
    method: 'GET',
    url: `/api/page-data/images/101${query}`,
    headers: { host: PUBLIC_HOST },
    cookies: cookies(),
    query: { imageId: '101', ...Object.fromEntries(new URLSearchParams(query)) },
  };
  const res = fakeResponse();
  await handler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return { res, body: res.body as { session?: { user?: { id?: number } } | null } | undefined };
}

let previousBaseUrl: string | undefined;
beforeAll(() => {
  previousBaseUrl = process.env.NEXTAUTH_URL_INTERNAL;
  process.env.NEXTAUTH_URL_INTERNAL = BOOTSTRAP_BASE_URL;
});
afterAll(() => {
  if (previousBaseUrl === undefined) delete process.env.NEXTAUTH_URL_INTERNAL;
  else process.env.NEXTAUTH_URL_INTERNAL = previousBaseUrl;
});
beforeEach(() => {
  vi.clearAllMocks();
  h.flagOn.current = true;
  h.hostsSeen.length = 0;
  h.hubSession.mockImplementation(async (req: { cookies?: Record<string, string> }) =>
    req.cookies?.[sessionCookieName()] === OWNER_TOKEN ? { user: USERS.owner } : null
  );
  // Any bearer credential would resolve to a moderator.
  h.bearer.mockImplementation(async () => ({ user: USERS.moderator }));
});

describe('the page-data endpoint’s settings bootstrap request', () => {
  it('ignores a ?token= on the endpoint URL: the viewer is the cookie’s', async () => {
    const { res, body } = await fetchPageData('?token=someone-elses-key');
    expect(res.statusCode).toBe(200);
    expect(body?.session?.user?.id).toBe(USERS.owner.id);
    expect(h.bearer).not.toHaveBeenCalled();
  });

  it('control: without the query token the same viewer is read', async () => {
    const { body } = await fetchPageData();
    expect(body?.session?.user?.id).toBe(USERS.owner.id);
  });

  it('reads the bootstrap data for the host a server render reads it for', async () => {
    await resolveSettingsBootstrapForRender({
      headers: { host: PUBLIC_HOST },
      cookies: cookies(),
      url: '/images/101',
    } as never);
    const renderHosts = [...h.hostsSeen];
    // Positive control: the render's bootstrap derives the ToS domain from the internal bootstrap
    // host, and the announcements domain from the viewer's.
    expect(renderHosts).toEqual([BOOTSTRAP_HOST, PUBLIC_HOST]);
    const renderTos = h.tosMeta.mock.calls.map(([args]) => args);
    const renderAnnouncements = h.announcements.mock.calls.map(([args]) => args);

    h.hostsSeen.length = 0;
    h.tosMeta.mockClear();
    h.announcements.mockClear();
    await fetchPageData();
    // The endpoint's bootstrap read uses the same hosts; the page's own tRPC context keeps the
    // viewer's host, as a server render's does.
    expect(h.hostsSeen).toContain(BOOTSTRAP_HOST);
    expect(h.tosMeta.mock.calls.map(([args]) => args)).toEqual(renderTos);
    expect(h.announcements.mock.calls.map(([args]) => args)).toEqual(renderAnnouncements);
  });

  it('rolls the session cookie on the real response, for the viewer’s host', async () => {
    const { res } = await fetchPageData();
    expect(h.roll).toHaveBeenCalledTimes(1);
    const [token, , rollRes, host] = h.roll.mock.calls[0] as unknown as [
      string,
      unknown,
      unknown,
      string
    ];
    expect(token).toBe(OWNER_TOKEN);
    expect(rollRes).toBe(res);
    expect(host).toBe(PUBLIC_HOST);
  });

  // The keys come from the real bootstrap, so a seed it gains later fails here until the
  // endpoint sends it too.
  it('answers with every seed the settings bootstrap gives a server render', async () => {
    const seeds = await resolveSettingsBootstrapSeeds(
      { headers: { host: PUBLIC_HOST }, cookies: cookies(), url: '/images/101' } as never,
      { user: USERS.owner } as never,
      {}
    );
    const { res, body } = await fetchPageData();
    expect(res.statusCode).toBe(200);
    // Control: the bootstrap really produced its seeds, so an empty difference means something.
    expect(Object.keys(seeds)).toEqual(expect.arrayContaining(['session', 'settings', 'tosMeta']));
    expect(Object.keys(seeds).filter((key) => !(key in (body as object)))).toEqual([]);
  });

  it('with the flag off, reads the session and nothing else of the bootstrap', async () => {
    h.flagOn.current = false;
    const { res } = await fetchPageData();
    expect(res.statusCode).toBe(404);
    // Control: the session lookup did run, so the absences below are the gate's doing.
    expect(h.hubSession).toHaveBeenCalled();
    expect(h.settings).not.toHaveBeenCalled();
    expect(h.tosMeta).not.toHaveBeenCalled();
  });
});

/**
 * `siteAnnouncementsOff`: the header bell's "Site announcements" switch, read by the bootstrap so
 * the bell does not fetch the viewer's whole notification-settings list on every page load. One
 * point read on the `(userId, type)` unique key, only for a signed-in viewer with an announcement
 * to hide; it reaches the shell through the page data, and a full render through `_app`.
 */
describe('the site-announcements switch in the bootstrap', () => {
  const findUnique = () => dbMock.dbRead.userNotificationSettings.findUnique;
  const ownerSeeds = (session: unknown = { user: USERS.owner }) =>
    resolveSettingsBootstrapSeeds(
      { headers: { host: PUBLIC_HOST }, cookies: cookies(), url: '/images/101' } as never,
      session as never,
      {}
    );

  beforeEach(() => {
    h.announcements.mockImplementation(async () => [{ id: 41 }]);
    findUnique().mockReset();
  });

  it('is true for a viewer with the opt-out row, read on its unique key', async () => {
    findUnique().mockResolvedValue({ id: 3 });
    expect((await ownerSeeds()).siteAnnouncementsOff).toBe(true);
    expect(findUnique()).toHaveBeenCalledTimes(1);
    expect(findUnique()).toHaveBeenCalledWith({
      where: { userId_type: { userId: USERS.owner.id, type: 'site-announcement' } },
      select: { id: true },
    });
  });

  it('is false for a viewer without it', async () => {
    findUnique().mockResolvedValue(null);
    expect((await ownerSeeds()).siteAnnouncementsOff).toBe(false);
    expect(findUnique()).toHaveBeenCalledTimes(1);
  });

  it('is not read when there is no announcement to hide', async () => {
    h.announcements.mockImplementation(async () => []);
    findUnique().mockResolvedValue({ id: 3 });
    expect((await ownerSeeds()).siteAnnouncementsOff).toBeUndefined();
    expect(findUnique()).not.toHaveBeenCalled();
  });

  it('is not read for a signed-out viewer', async () => {
    findUnique().mockResolvedValue({ id: 3 });
    const seeds = await ownerSeeds(null);
    // Control: there was an announcement, so the absence is the session's doing.
    expect(seeds.announcements).toEqual([{ id: 41 }]);
    expect(seeds.siteAnnouncementsOff).toBeUndefined();
    expect(findUnique()).not.toHaveBeenCalled();
  });

  it('is unknown, not false, when the read fails', async () => {
    findUnique().mockRejectedValue(new Error('read failed'));
    expect((await ownerSeeds()).siteAnnouncementsOff).toBeUndefined();
  });

  it('reaches the shell in the page data, and a full render in its bootstrap', async () => {
    findUnique().mockResolvedValue({ id: 3 });
    const { res, body } = await fetchPageData();
    expect(res.statusCode).toBe(200);
    expect((body as { siteAnnouncementsOff?: unknown }).siteAnnouncementsOff).toBe(true);

    const render = (await resolveSettingsBootstrapForRender({
      headers: { host: PUBLIC_HOST },
      cookies: cookies(),
      url: '/images/101',
    } as never)) as { siteAnnouncementsOff?: unknown };
    expect(render.siteAnnouncementsOff).toBe(true);
  });
});
