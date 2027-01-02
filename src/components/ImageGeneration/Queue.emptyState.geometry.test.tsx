import { useState } from 'react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { nextLayout, PHONE_VIEWPORT, renderAtViewport } from '../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { GenerationResults } from '~/components/ImageGeneration/GenerationResults';
import { AppProvider } from '~/providers/AppProvider';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { FiltersProvider } from '~/providers/FiltersProvider';
import type { UserContentSettings } from '~/server/schema/user.schema';

// The empty queue on a phone, in the real results scroller, against the real stylesheet. Users'
// largest layout shifts on /generate landed on this block, some long after load: it was centred in
// the scroller, so every change to the scroller's height (the browser toolbar collapsing, a panel
// above resizing) moved it by half that change.

const QUEUE = 'orchestrator.queryGeneratedImages';
const EMPTY_PAGE = { items: [], nextCursor: undefined };

function Shell({ children, answer }: { children: React.ReactNode; answer: () => unknown }) {
  return (
    <ScriptedTrpcNetwork answer={(path) => (path === QUEUE ? answer() : undefined)}>
      <FixedSessionProvider user={{ id: 1, username: 'me' }}>
        <FixedFeatureFlagsProvider flags={{}}>
          <AppProvider
            settings={{} as UserContentSettings}
            seed={1}
            canIndex={false}
            liveNow={false}
            domain="blue"
            host={window.location.host}
            serverDomains={{
              green: { primary: 'civitai.green', aliases: [] },
              blue: { primary: window.location.host, aliases: [] },
              red: { primary: 'civitai.red', aliases: [] },
            }}
            availableOAuthProviders={[]}
            verifiedBot={null}
            isAuthed
          >
            <FiltersProvider>{children}</FiltersProvider>
          </AppProvider>
        </FixedFeatureFlagsProvider>
      </FixedSessionProvider>
    </ScriptedTrpcNetwork>
  );
}

/** The results column as the phone generator lays it out: a flex column the scroller fills. */
let setColumnHeight: (height: number) => void = () => undefined;
function Column({ view = 'queue' }: { view?: 'queue' | 'feed' }) {
  const [height, setHeight] = useState(700);
  setColumnHeight = setHeight;
  return (
    <div data-testid="column" className="flex flex-col" style={{ height }}>
      <GenerationResults view={view} />
    </div>
  );
}

const columnTop = () => page.getByTestId('column').element().getBoundingClientRect().top;
const inboxTop = () =>
  document.querySelector('svg.tabler-icon-inbox')!.getBoundingClientRect().top - columnTop();

describe('the empty queue on a phone', () => {
  // The feed tab draws the same empty state from the same requests.
  test.each(['queue', 'feed'] as const)(
    '%s: stays put when the scroller changes height',
    async (view) => {
      await renderAtViewport(
        <Shell answer={() => EMPTY_PAGE}>
          <Column view={view} />
        </Shell>,
        PHONE_VIEWPORT
      );
      await expect.element(page.getByText('The queue is empty')).toBeVisible();
      await nextLayout();
      const tall = inboxTop();

      // Two points: shorter (a panel above growing) and taller (the browser toolbar collapsing).
      setColumnHeight(500);
      await nextLayout();
      const short = inboxTop();
      setColumnHeight(780);
      await nextLayout();
      const taller = inboxTop();

      expect({ short, taller }).toEqual({ short: tall, taller: tall });
      // Near the top of the scroller, not half-way down it.
      expect(tall).toBeLessThan(60);
    }
  );

  test('its icon takes the place of the loader, not somewhere below it', async () => {
    let release: (value: unknown) => void = () => undefined;
    const held = new Promise((resolve) => (release = resolve));
    await renderAtViewport(
      <Shell answer={() => held}>
        <Column />
      </Shell>,
      PHONE_VIEWPORT
    );
    await expect.poll(() => document.querySelector('.mantine-Loader-root')).not.toBeNull();
    await nextLayout();
    const loaderTop =
      document.querySelector('.mantine-Loader-root')!.getBoundingClientRect().top - columnTop();

    release(EMPTY_PAGE);
    await expect.element(page.getByText('The queue is empty')).toBeVisible();
    await nextLayout();

    expect(inboxTop()).toBe(loaderTop);
  });
});
