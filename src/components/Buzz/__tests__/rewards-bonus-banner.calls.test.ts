// @vitest-environment happy-dom
import { act, createElement } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RewardsBonusBanner } from '~/components/Buzz/RewardsBonusBanner';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { FixedFeatureFlagsProvider } from '~/providers/FeatureFlagsContext';
import { queryClient, trpc } from '~/utils/trpc';

/**
 * 🔴 THE BANNER ON EVERY PAGE ASKS THE SHARED QUESTION, NOT THE PER-USER ONE.
 *
 * The rewards-bonus banner is mounted site-wide for signed-in viewers. It needs only the
 * site-wide bonus, which `buzz.getRewardsBonus` answers from the shared edge cache; it used to read
 * `buzz.getUserMultipliers`, a per-user call that reached the origin on every page. The REAL tRPC
 * client runs (nothing in `~/utils/trpc` is mocked) with only `fetch` stubbed, inside the fixed
 * session and feature-flag providers the harnesses use, so what is asserted is what the browser
 * sends and what the viewer sees.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const urls: string[] = [];

const bonus = {
  globalRewardsBonus: 2,
  rewardsBonusEvent: {
    id: 7,
    name: 'Double Buzz',
    description: null,
    multiplier: 20,
    articleId: null,
    bannerLabel: 'DOUBLE BUZZ WEEKEND',
    startsAt: null,
    endsAt: null,
  },
};

function stubFetch() {
  urls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      urls.push(url);
      const data = url.includes('buzz.getRewardsBonus')
        ? bonus
        : url.includes('buzz.getUserMultipliers')
        ? { ...bonus, purchasesMultiplier: 1, rewardsMultiplier: 2, baseRewardsMultiplier: 1 }
        : null;
      return new Response(JSON.stringify({ result: { data: { json: data } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
}

// createElement's overloads want `children` inside props for a provider that declares it required;
// the same helper the other provider harnesses use.
function wrap<P extends { children?: ReactNode }>(
  Provider: ComponentType<P>,
  props: Omit<P, 'children'>,
  child: ReactNode
) {
  return createElement(Provider, props as P, child);
}

let root: Root | undefined;
let host: HTMLDivElement;

async function render() {
  queryClient.clear();
  function Surface() {
    return wrap(
      FixedSessionProvider,
      { user: { id: 52 } },
      wrap(FixedFeatureFlagsProvider, { flags: { buzz: true } }, createElement(RewardsBonusBanner))
    );
  }
  const Wrapped = trpc.withTRPC(Surface as never) as unknown as ComponentType<{
    pageProps: object;
  }>;
  host = document.createElement('div');
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(Wrapped, { pageProps: {} }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

const pathOf = (url: string) => new URL(url, 'http://test').pathname;
const inputOf = (url: string) =>
  JSON.parse(new URL(url, 'http://test').searchParams.get('input') ?? 'null');

describe('RewardsBonusBanner on the wire', () => {
  beforeEach(() => {
    stubFetch();
    (window as unknown as { isAuthed?: boolean }).isAuthed = true;
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
    delete (window as unknown as { isAuthed?: boolean }).isAuthed;
  });

  it('asks buzz.getRewardsBonus, unmarked, and never the per-user multipliers', async () => {
    await render();
    const buzz = urls.filter((url) => pathOf(url).includes('/api/trpc/buzz.'));
    expect(buzz.map(pathOf)).toEqual(['/api/trpc/buzz.getRewardsBonus']);
    expect(JSON.stringify(inputOf(buzz[0]))).not.toContain('authed');
  });

  it('shows the bonus it was answered', async () => {
    await render();
    expect(host.textContent).toContain('DOUBLE BUZZ WEEKEND');
    expect(host.textContent).toContain('2x BUZZ');
  });
});
