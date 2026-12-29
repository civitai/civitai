import type { Root } from 'react-dom/client';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { MediaFiltersDropdown } from '~/components/Image/Filters/MediaFiltersDropdown';
import { FiltersProvider } from '~/providers/FiltersProvider';
import { viewerWrapper } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

/**
 * The server builds the filter store from schema defaults (`period: AllTime`); the browser builds it
 * from localStorage on its first render. On /music the period is the only counted filter, so a
 * viewer who saved "Day" counts 0 on the server and 1 on the client, and an indicator dot drawn
 * while hydrating would not be in the server's HTML.
 */

const HYDRATION_RE =
  /(Hydration failed|An error occurred during hydration|The server HTML was replaced|Expected server HTML|did not match)/i;

const Viewer = viewerWrapper({ user: { id: 1 } });

function Tree() {
  return (
    <ScriptedTrpcNetwork answer={() => undefined}>
      <Viewer>
        <ContainerProvider containerName="main">
          <FiltersProvider>
            <MediaFiltersDropdown filterType="music" hideMediaTypes isFeed />
          </FiltersProvider>
        </ContainerProvider>
      </Viewer>
    </ScriptedTrpcNetwork>
  );
}

let errors: string[] = [];
const roots: Root[] = [];
const containers: HTMLElement[] = [];

beforeEach(() => {
  localStorage.clear();
  errors = [];
  const original = console.error;
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
    original.apply(console, args as []);
  });
});

afterEach(() => {
  for (const r of roots.splice(0)) r.unmount();
  for (const c of containers.splice(0)) c.remove();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('the music feed filters button on a hard refresh', () => {
  test('with nothing saved, the defaults count no filter and show no indicator once mounted', async () => {
    const container = document.createElement('div');
    container.innerHTML = renderToString(<Tree />);
    document.body.appendChild(container);
    containers.push(container);
    roots.push(hydrateRoot(container, <Tree />));
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));

    expect(container.querySelector('button')).not.toBeNull();
    expect(container.querySelector('.mantine-Indicator-indicator')).toBeNull();
  });

  test('hydrates without a mismatch when the saved filters count differently from the defaults', async () => {
    // "Server": no saved filters, so the store holds the defaults.
    const html = renderToString(<Tree />);
    errors = [];

    localStorage.setItem('music-filters', JSON.stringify({ period: 'Day', types: ['audio'] }));
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    containers.push(container);
    const recoverable: string[] = [];
    roots.push(
      hydrateRoot(container, <Tree />, {
        onRecoverableError: (err) =>
          recoverable.push(err instanceof Error ? err.message : String(err)),
      })
    );
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));

    expect(recoverable).toEqual([]);
    expect(errors.filter((e) => HYDRATION_RE.test(e))).toEqual([]);
    // After mount the button reflects the saved filters: one counted, so the indicator shows.
    await vi.waitFor(() =>
      expect(container.querySelector('.mantine-Indicator-indicator')).not.toBeNull()
    );
  });
});
