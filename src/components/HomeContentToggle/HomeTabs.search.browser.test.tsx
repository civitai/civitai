import Router from 'next/router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { renderWithProviders } from '../../../test/component-setup';
import type * as TrpcModule from '~/utils/trpc';

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof TrpcModule>()),
    trpc: makeTrpcProxy({ 'changelog.getLatest': { useQuery: () => ({ data: 0 }) } }),
  };
});

const { HomeTabs } = await import('./HomeContentToggle');

const videoSearch = { feedSearch: true, videoFeedSearch: true, semanticVideoSearch: true };
const href = (path: string) =>
  document.querySelector(`a[href^="${path}"]`)?.getAttribute('href') ?? null;

afterEach(() => {
  Router.pathname = '/';
  Router.query = {};
});

describe('HomeTabs keeps the feed search', () => {
  test.each([
    ['Mantine pills', {}],
    ['design-system pills', { shellDesignSystemMarkup: true }],
  ])('on the %s, the Videos tab carries ?query= from /images', async (_, extra) => {
    Router.pathname = '/images';
    Router.query = { query: 'red fox' };
    renderWithProviders(<HomeTabs />, { flags: { ...videoSearch, ...extra } });

    await expect.poll(() => href('/videos')).toBe('/videos?query=red+fox');
    expect(href('/models')).toBe('/models');
  });
});
