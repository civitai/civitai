import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as FeatureFlagsProviderModule from '~/providers/FeatureFlagsProvider';
import * as F from '~/tests/pages/models/model-page-fixture';

const mocks = vi.hoisted(() => ({ flags: { imageGeneration: true } as Record<string, boolean> }));

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => null }));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsProviderModule>()),
  useFeatureFlags: () => mocks.flags,
  useOptionalFeatureFlags: () => mocks.flags,
  useFeatureFlagsReady: () => true,
}));

const { ModelVersionList } = await import('./ModelVersionList');
const { ThemeProvider } = await import('~/providers/ThemeProvider');
const { BrowserRouterProvider } = await import('~/components/BrowserRouter/BrowserRouterProvider');

const roots: Array<{ unmount: () => void; container: HTMLElement }> = [];

afterEach(() => {
  for (const r of roots.splice(0)) {
    r.unmount();
    r.container.remove();
  }
});

type Version = (typeof F.MODEL.modelVersions)[number];

async function mountList(versions: Version[]) {
  const container = document.createElement('div');
  container.style.width = '1200px';
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push({ unmount: () => root.unmount(), container });
  root.render(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider colorScheme="dark">
        <BrowserRouterProvider>
          <ModelVersionList
            versions={versions}
            selected={versions[0].id}
            onVersionClick={() => undefined}
          />
        </BrowserRouterProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
  await expect.poll(() => container.textContent).toContain(versions[versions.length - 1].name);
  return (name: string) => {
    const button = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(name)
    );
    expect(button, `version tab "${name}"`).toBeDefined();
    return button!.querySelector('[aria-label="Recently loaded"]');
  };
}

describe('ModelVersionList — loaded dot', () => {
  // HQ model_page_shows_w3fq: a resident file on a version without on-site generation showed the dot.
  test('only a generatable version shows the "Recently loaded" dot', async () => {
    const [a, b] = F.MODEL.modelVersions;
    const dotOn = await mountList([
      { ...a, name: 'Generatable', generatorLoaded: true, canGenerate: true },
      { ...b, name: 'Not generatable', generatorLoaded: true, canGenerate: false },
    ]);

    expect(dotOn('Generatable')).not.toBeNull();
    expect(dotOn('Not generatable')).toBeNull();
  });
});
