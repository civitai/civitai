// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TrpcModule from '~/utils/trpc';
import { CosmeticType } from '~/shared/utils/prisma/enums';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { makeTrpcProxy } from '../../../../test/trpcProxyStub';

const act = (React as unknown as { act: typeof actType }).act;

let currentUser: { id: number; username: string } | null = null;
let profile: unknown;
let profileFailed = false;
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({
    'userProfile.get': {
      // As react-query: a disabled query is not loading; a failed one has stopped loading.
      useQuery: (_input: unknown, opts?: { enabled?: boolean }) => ({
        data: opts?.enabled ? profile : undefined,
        isLoading: !!opts?.enabled && profile === undefined && !profileFailed,
      }),
    },
  }),
}));

const { CosmeticPreview } = await import('~/components/CosmeticShop/CosmeticPreview');
const { FixedSessionProvider, SignedOutSessionProvider } = await import(
  '~/components/CivitaiWrapped/CivitaiSessionProvider'
);
const { FeatureFlagsProvider } = await import('~/providers/FeatureFlagsProvider');
const { BrowserSettingsProvider } = await import('~/providers/BrowserSettingsProvider');

const sidebarBackground = {
  id: 9,
  name: 'Aurora',
  type: CosmeticType.SidebarBackground,
  source: 'Purchase',
  description: null,
  data: { url: 'aurora.jpeg', type: 'image' },
} as unknown as Parameters<typeof CosmeticPreview>[0]['cosmetic'];

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const badge = {
  id: 10,
  name: 'Star',
  type: CosmeticType.Badge,
  source: 'Purchase',
  description: null,
  data: { url: 'star.png' },
} as unknown as Parameters<typeof CosmeticPreview>[0]['cosmetic'];

const renderPreview = async (cosmetic = sidebarBackground) => {
  const providers = React.createElement(
    FeatureFlagsProvider,
    { flags: {} as FeatureAccess },
    React.createElement(
      BrowserSettingsProvider,
      null,
      React.createElement(CosmeticPreview, { cosmetic })
    )
  );
  await act(async () => {
    root.render(
      React.createElement(
        MantineProvider,
        null,
        currentUser
          ? React.createElement(FixedSessionProvider, { user: currentUser }, providers)
          : React.createElement(SignedOutSessionProvider, null, providers)
      )
    );
  });
  return container.querySelector('[data-testid="sidebar-background-preview"]');
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  currentUser = null;
  profile = undefined;
  profileFailed = false;
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

describe('CosmeticPreview sidebar background', () => {
  it('draws the buyer’s own name over the art', async () => {
    currentUser = { id: 7, username: 'buyer' };
    profile = { id: 7, username: 'buyer', cosmetics: [], profilePicture: null };
    const preview = await renderPreview();
    expect(preview?.querySelector('.mantine-Avatar-root')).not.toBeNull();
    expect(preview?.textContent).toContain('buyer');
  });

  it('still previews for a signed-out shopper', async () => {
    expect(await renderPreview()).not.toBeNull();
  });

  it('waits for a signed-in buyer’s profile rather than drawing a blank one', async () => {
    currentUser = { id: 7, username: 'buyer' };
    expect(await renderPreview()).toBeNull();
    expect(container.querySelector('.mantine-Loader-root')).not.toBeNull();
  });

  it('falls back to placeholders when the buyer’s profile fails to load', async () => {
    currentUser = { id: 7, username: 'buyer' };
    profileFailed = true;
    expect(await renderPreview()).not.toBeNull();
  });
});

describe('CosmeticPreview creator-card cosmetics', () => {
  const spinner = () => container.querySelector('.mantine-Loader-root');

  it('tells a signed-out shopper to sign in instead of spinning forever', async () => {
    await renderPreview(badge);
    expect(spinner()).toBeNull();
    expect(container.textContent).toContain('Sign in to preview');
  });

  it('waits for a signed-in buyer’s profile', async () => {
    currentUser = { id: 7, username: 'buyer' };
    await renderPreview(badge);
    expect(spinner()).not.toBeNull();
  });

  it('stops waiting when the buyer’s profile fails to load', async () => {
    currentUser = { id: 7, username: 'buyer' };
    profileFailed = true;
    await renderPreview(badge);
    expect(spinner()).toBeNull();
    expect(container.textContent).toContain('couldn’t load');
    expect(container.textContent).not.toContain('Sign in');
  });
});
