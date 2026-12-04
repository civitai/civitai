import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as EndpointHelpers from '~/server/utils/endpoint-helpers';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';

/**
 * `GET /api/generation/data` with `generationDataRequiresLogin`: ON refuses an image's or video's
 * generation data to a signed-out caller with a `no-store` 401 before the service runs; OFF serves
 * it as before; model versions and signed-in callers are served either way.
 */

const { mockSession, mockGetGenerationData, mockFeatureFlagsLazy } = vi.hoisted(() => ({
  mockSession: vi.fn(),
  mockGetGenerationData: vi.fn(),
  mockFeatureFlagsLazy: vi.fn(),
}));

vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof EndpointHelpers>()),
  PublicEndpoint: (handler: unknown) => handler,
}));
vi.mock('~/server/auth/get-server-auth-session', () => ({ getServerAuthSession: mockSession }));
vi.mock('~/server/services/generation/generation.service', () => ({
  getGenerationData: mockGetGenerationData,
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlagsLazy: mockFeatureFlagsLazy,
}));

import generationDataHandler from '~/pages/api/generation/data';

type Handler = (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;
const handler = generationDataHandler as unknown as Handler;

function call(query: Record<string, string>) {
  const out = { status: 0, headers: {} as Record<string, string>, body: undefined as unknown };
  const res = {
    status: (s: number) => ((out.status = s), res),
    json: (b: unknown) => ((out.body = b), res),
    setHeader: (k: string, v: string) => ((out.headers[k.toLowerCase()] = v), res),
    headersSent: false,
  } as unknown as NextApiResponse;
  const req = { method: 'GET', headers: { host: 'example.test' }, query } as NextApiRequest;
  return handler(req, res).then(() => out);
}

const SERVED = { type: 'image', resources: [], params: { prompt: 'a lighthouse at dusk' } };
const user = { id: 5, showNsfw: false, browsingLevel: 1 };

beforeEach(() => {
  mockSession.mockReset();
  mockGetGenerationData.mockReset().mockResolvedValue(SERVED);
  mockFeatureFlagsLazy.mockReset();
});

function as(viewer: 'signed out' | 'signed in', flagOn: boolean) {
  mockSession.mockResolvedValue(viewer === 'signed in' ? { user } : null);
  mockFeatureFlagsLazy.mockReturnValue(flagOn ? { generationDataRequiresLogin: true } : {});
}

describe('/api/generation/data with generationDataRequiresLogin', () => {
  it.each(['image', 'video'])(
    'ON, signed out, %s: a no-store 401 and the service never runs',
    async (type) => {
      as('signed out', true);
      const out = await call({ type, id: '3' });
      expect(out.status).toBe(401);
      expect(out.headers['cache-control']).toBe('no-store, max-age=0');
      expect(mockGetGenerationData).not.toHaveBeenCalled();
    }
  );

  it.each(['image', 'video'])('OFF, signed out, %s: served', async (type) => {
    as('signed out', false);
    const out = await call({ type, id: '3' });
    expect(out.status).toBe(200);
    expect(out.body).toEqual(SERVED);
    expect(mockGetGenerationData).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('signed in, image, flag %s: served', async (flagOn) => {
    as('signed in', flagOn);
    const out = await call({ type: 'image', id: '3' });
    expect(out.status).toBe(200);
    expect(mockGetGenerationData).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('signed out, model version, flag %s: served', async (flagOn) => {
    as('signed out', flagOn);
    const out = await call({ type: 'modelVersion', id: '9' });
    expect(out.status).toBe(200);
    expect(mockGetGenerationData).toHaveBeenCalledTimes(1);
  });
});
