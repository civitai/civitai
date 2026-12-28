import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * Who may call the scored-event routes. getMyCosmeticScores reads the caller's own scores and must
 * require a signed-in user; the standings and per-cosmetic scores are public.
 */

const { service } = vi.hoisted(() => ({
  service: {
    getEventStandings: vi.fn(async () => ({ teams: [] })),
    getMyEventCosmeticScores: vi.fn(async () => ({ points: 0, cosmetics: [] })),
    getEventCosmeticScores: vi.fn(async () => ({})),
    getViewerEventAccess: vi.fn(async () => 'open'),
    getMyEventHats: vi.fn(async () => []),
    getPlaceableEventContent: vi.fn(async () => []),
    getPlaceableEventContentPage: vi.fn(async () => ({ items: [], nextCursor: null })),
    getEventHatCatalog: vi.fn(async () => []),
    getWornEventHat: vi.fn(async () => null),
  },
}));

vi.mock('~/server/services/event.service', () => service);
const watch = vi.hoisted(() => ({ markEventPointsWatched: vi.fn(async () => ({ marked: 0 })) }));
vi.mock('~/server/events/points/watch.service', () => watch);

const { eventRouter } = await import('~/server/routers/event.router');

function callerFor(user: { id: number } | undefined) {
  return eventRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req: { headers: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: {},
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
}

beforeEach(() => vi.clearAllMocks());

describe('scored-event route access', () => {
  // The preview's ids are accepted only from a caller the preview lets in, so the caller must reach
  // the check: signed in, as themself; signed out, as nobody.
  it('hands watchPoints the caller, or nobody when signed out', async () => {
    await callerFor({ id: 7 }).watchPoints({ event: 'birthday2026', topics: ['teams'] });
    await callerFor(undefined).watchPoints({ event: 'birthday2026', topics: ['teams'] });
    const calls = watch.markEventPointsWatched.mock.calls as unknown as [object, unknown][];
    expect(calls.map(([, viewer]) => viewer)).toEqual([
      { id: 7, isModerator: false },
      { id: undefined, isModerator: false },
    ]);
    for (const [input] of calls)
      expect(input).toMatchObject({ event: 'birthday2026', topics: ['teams'] });
  });

  it('refuses getMyCosmeticScores to a signed-out caller without reading anything', async () => {
    await expect(
      callerFor(undefined).getMyCosmeticScores({ event: 'birthday2026' })
    ).rejects.toThrow(expect.objectContaining({ code: 'UNAUTHORIZED' }));
    expect(service.getMyEventCosmeticScores).not.toHaveBeenCalled();
  });

  it('serves getMyCosmeticScores for the signed-in caller only', async () => {
    await callerFor({ id: 7 }).getMyCosmeticScores({ event: 'birthday2026' });
    expect(service.getMyEventCosmeticScores).toHaveBeenCalledWith({
      user: { id: 7, isModerator: false },
      event: 'birthday2026',
    });
  });

  // Both read the caller's own hats and posts, so a signed-out call must never reach the service.
  it('refuses getMyHats and getPlaceableContent to a signed-out caller', async () => {
    const anon = callerFor(undefined);
    await expect(anon.getMyHats({ event: 'birthday2026' })).rejects.toThrow(
      expect.objectContaining({ code: 'UNAUTHORIZED' })
    );
    await expect(anon.getPlaceableContent({ event: 'birthday2026' })).rejects.toThrow(
      expect.objectContaining({ code: 'UNAUTHORIZED' })
    );
    expect(service.getMyEventHats).not.toHaveBeenCalled();
    expect(service.getPlaceableEventContent).not.toHaveBeenCalled();
  });

  it('reads getMyHats and getPlaceableContent as the signed-in caller', async () => {
    await callerFor({ id: 7 }).getMyHats({ event: 'birthday2026' });
    await callerFor({ id: 7 }).getPlaceableContent({ event: 'birthday2026' });
    // On a session, the caller's own hidden covers are shown (event.router.event-viewer.test.ts pins
    // the narrower credentials).
    expect(service.getMyEventHats).toHaveBeenCalledWith({
      user: { id: 7, isModerator: false },
      asOwner: true,
      event: 'birthday2026',
    });
    expect(service.getPlaceableEventContent).toHaveBeenCalledWith({
      user: { id: 7, isModerator: false },
      asOwner: true,
      event: 'birthday2026',
    });
  });

  // One tab of the picker: the caller's own content, so signed in only. (Never edge-cached either,
  // but edgeCacheIt is a no-op outside prod, so a test here could not see it.)
  it('serves getPlaceableContentPage to the signed-in caller only', async () => {
    // A fresh object per call: the procedure's middleware writes onto its input.
    const input = () => ({ event: 'birthday2026', entityType: 'Model' as const });
    await expect(callerFor(undefined).getPlaceableContentPage(input())).rejects.toThrow(
      expect.objectContaining({ code: 'UNAUTHORIZED' })
    );
    expect(service.getPlaceableEventContentPage).not.toHaveBeenCalled();
    await callerFor({ id: 7 }).getPlaceableContentPage(input());
    expect(service.getPlaceableEventContentPage).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 7, isModerator: false }, ...input() })
    );
  });

  // A frame has no event: the input must validate without one.
  it('serves getPlaceableContentPage for a frame, with no event', async () => {
    await callerFor({ id: 7 }).getPlaceableContentPage({ entityType: 'Model' });
    expect(service.getPlaceableEventContentPage).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 7, isModerator: false }, entityType: 'Model' })
    );
  });

  it('serves standings and per-cosmetic scores to a signed-out caller', async () => {
    await callerFor(undefined).getStandings({ event: 'birthday2026' });
    await callerFor(undefined).getCosmeticScores({ event: 'birthday2026', cosmetics: [] });
    expect(service.getEventStandings).toHaveBeenCalledTimes(1);
    expect(service.getEventCosmeticScores).toHaveBeenCalledTimes(1);
  });

  it('caps a per-cosmetic batch at 100 keys', async () => {
    const cosmetics = Array.from({ length: 101 }, (_, i) => ({
      userId: 1,
      cosmeticId: i + 1,
      claimKey: 'claimed',
    }));
    await expect(
      callerFor(undefined).getCosmeticScores({ event: 'birthday2026', cosmetics })
    ).rejects.toThrow();
    expect(service.getEventCosmeticScores).not.toHaveBeenCalled();
  });

  // The catalogue shows a visitor what joining gets them, so it is public, behind the page's gate.
  it('serves getHatCatalog to a signed-out caller as the anonymous viewer', async () => {
    await callerFor(undefined).getHatCatalog({ event: 'birthday2026' });
    expect(service.getEventHatCatalog).toHaveBeenCalledTimes(1);
    expect(service.getEventHatCatalog).toHaveBeenCalledWith({
      event: 'birthday2026',
      viewer: { id: undefined, isModerator: false },
    });
  });

  // The service's read gate decides on this viewer; a flagged tester must reach it as themselves.
  it('reads getHatCatalog as the signed-in caller', async () => {
    await callerFor({ id: 7 }).getHatCatalog({ event: 'birthday2026' });
    expect(service.getEventHatCatalog).toHaveBeenCalledWith({
      event: 'birthday2026',
      viewer: { id: 7, isModerator: false },
    });
  });

  it('refuses getHatCatalog for an event the viewer cannot read', async () => {
    service.getViewerEventAccess.mockResolvedValueOnce('closed');
    await expect(callerFor(undefined).getHatCatalog({ event: 'birthday2026' })).rejects.toThrow(
      "That event doesn't exist"
    );
    expect(service.getEventHatCatalog).not.toHaveBeenCalled();
  });

  // The public reads that hand out topic ids: in the preview, only a viewer the gate lets in may get
  // the keyed ones, so the gate must stand in front of each.
  it('refuses getStandings and getWornHat for an event the viewer cannot read', async () => {
    service.getViewerEventAccess.mockResolvedValue('closed');
    try {
      const anon = callerFor(undefined);
      await expect(anon.getStandings({ event: 'birthday2026' })).rejects.toThrow(
        "That event doesn't exist"
      );
      await expect(
        anon.getWornHat({ event: 'birthday2026', entityType: 'Image', entityId: 5 })
      ).rejects.toThrow("That event doesn't exist");
      expect(service.getEventStandings).not.toHaveBeenCalled();
      expect(service.getWornEventHat).not.toHaveBeenCalled();
    } finally {
      service.getViewerEventAccess.mockResolvedValue('open');
    }
    // The control: let in, both reach the service.
    await callerFor(undefined).getStandings({ event: 'birthday2026' });
    await callerFor(undefined).getWornHat({
      event: 'birthday2026',
      entityType: 'Image',
      entityId: 5,
    });
    expect(service.getEventStandings).toHaveBeenCalledTimes(1);
    expect(service.getWornEventHat).toHaveBeenCalledTimes(1);
  });
});
