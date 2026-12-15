import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';
import type * as TrpcModule from '~/utils/trpc';

/**
 * The Revenue tab of the Apps Dashboard and the per-app revenue page — both render
 * `RevenuePanel`, so these cases cover both pages.
 *
 * What the redesign changed, and so what is pinned here:
 *   - one compact CARD PER APP (icon, name, live/draft badge, paid / pending / sales),
 *     linking to that app's revenue page — instead of a "By app" list of raw ids plus a
 *     "Recent fees" table that repeated an app once per fee;
 *   - every Buzz figure carries the site's Buzz currency icon, coloured by Buzz type;
 *   - the per-app page shows a short history COMBINED BY DAY;
 *   - the payout prose moved into ⓘ tooltips and one "How payouts work" popover.
 *
 * What it must NOT change, and so is pinned too: a figure that was never measured never
 * renders as a zero (`unavailable`, an unreadable goods bucket, an absent key from an older
 * API process), `<$0.01` for a real sub-cent amount, the blue-Buzz caveats, and the
 * reversed/refunded line.
 *
 * 🔴 NUMERIC ASSERTIONS ARE ANCHORED REGEXES. `toHaveTextContent` is a SUBSTRING match, so
 * `toHaveTextContent('0')` is satisfied by "10" — a reversed amount leaking into a share
 * survived the suite that way once.
 */

const mocks = vi.hoisted(() => ({ revenue: { current: undefined as unknown } }));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return {
    ...(await importOriginal<typeof TrpcModule>()),
    trpc: makeTrpcProxy({
      'blocks.getMyRevenue': {
        useQuery: () => ({ data: mocks.revenue.current, isLoading: false, error: null }),
      },
    }),
  };
});

const { RevenuePanel, combineAppRevenue } = await import('./RevenuePanel');

const ZERO_FEES = {
  accrued: { count: 0, feeBuzz: 0, byBuzzType: {} },
  settled: { count: 0, feeBuzz: 0, byBuzzType: {} },
  byApp: [],
  daily: [],
  recent: [],
  paidWindowDays: 90,
};
const ZERO_GOODS = {
  sales: {
    count: 0,
    grossBuzz: 0,
    shareBuzz: 0,
    shareUsdCents: 0,
    grossUsdCents: 0,
    blueGrossBuzz: 0,
  },
  refunded: { count: 0, grossBuzz: 0 },
  byApp: [],
};
const ZEROED = { authorFees: ZERO_FEES, goods: ZERO_GOODS, apps: [] };

/** The live Buzz theme colours (`currency-theme.constants`), pinned as literals. */
const YELLOW_BUZZ = '#f59f00';
const BLUE_BUZZ = '#4dabf7';
/** A figure no single theme describes (mixed types, or an unthemed type). */
const NEUTRAL_BUZZ = 'var(--mantine-color-gray-6)';

/**
 * Two apps with fees, one of them also selling goods, plus a goods-only app. Every figure
 * is distinct, so a figure read off the wrong app or the wrong rail names itself.
 *
 * `recent` carries THREE fees for `apb_big` — the old payload's per-fee list. The redesigned
 * panel must not render it at all (it repeated an app once per fee); on the pre-change panel
 * this is what made the same app appear three times.
 */
const FEES = {
  paidWindowDays: 90,
  accrued: { count: 3, feeBuzz: 41, byBuzzType: { yellow: 41 } },
  settled: { count: 5, feeBuzz: 97, byBuzzType: { yellow: 90, blue: 7 } },
  byApp: [
    {
      appBlockId: 'apb_big',
      accrued: { count: 2, feeBuzz: 33, byBuzzType: { yellow: 33 } },
      settled: { count: 4, feeBuzz: 88, byBuzzType: { yellow: 81, blue: 7 } },
    },
    {
      appBlockId: 'apb_small',
      accrued: { count: 1, feeBuzz: 8, byBuzzType: { yellow: 8 } },
      settled: { count: 1, feeBuzz: 9, byBuzzType: { yellow: 9 } },
    },
  ],
  daily: [
    {
      day: '2026-11-11',
      count: 3,
      feeBuzz: 26,
      pendingBuzz: 17,
      paidBuzz: 9,
      byBuzzType: { yellow: 26 },
    },
    {
      day: '2026-11-10',
      count: 1,
      feeBuzz: 6,
      pendingBuzz: 0,
      paidBuzz: 6,
      byBuzzType: { yellow: 6 },
    },
  ],
  recent: [
    {
      id: 'bafa_3',
      appBlockId: 'apb_big',
      feeBuzz: 5,
      buzzType: 'yellow',
      status: 'accrued',
      accruedAt: '2026-11-11T12:00:00Z',
      settledAt: null,
    },
    {
      id: 'bafa_2',
      appBlockId: 'apb_big',
      feeBuzz: 4,
      buzzType: 'yellow',
      status: 'accrued',
      accruedAt: '2026-11-11T11:00:00Z',
      settledAt: null,
    },
    {
      id: 'bafa_1',
      appBlockId: 'apb_big',
      feeBuzz: 7,
      buzzType: 'blue',
      status: 'settled',
      accruedAt: '2026-11-09T10:00:00Z',
      settledAt: '2026-11-10T02:30:00Z',
    },
  ],
};
const GOODS = {
  sales: {
    count: 3,
    grossBuzz: 30,
    shareBuzz: 21,
    shareUsdCents: 2,
    grossUsdCents: 3,
    blueGrossBuzz: 0,
  },
  refunded: { count: 0, grossBuzz: 0 },
  byApp: [
    { appBlockId: 'apb_big', count: 2, shareBuzz: 14 },
    { appBlockId: 'apb_goods_only', count: 1, shareBuzz: 7 },
  ],
};
const APPS = [
  // A LOADABLE icon: Mantine's Avatar swaps a failed image for its placeholder, so an
  // unreachable URL would make the icon assertion race the network.
  { appBlockId: 'apb_big', name: 'Big Studio', iconUrl: LOADABLE_IMAGE_DATA_URI, status: 'live' },
  { appBlockId: 'apb_small', name: 'Small Sketch', iconUrl: null, status: 'draft' },
  { appBlockId: 'apb_goods_only', name: 'Sticker Shop', iconUrl: null, status: 'unlisted' },
];
const FULL = { authorFees: FEES, goods: GOODS, apps: APPS };

/** The app cards themselves — not their figure sub-elements (`revenue-app-<id>-paid`, …). */
/** Hover the ⓘ inside a tile or marker, mounting its tooltip. */
async function hoverInfo(testId: string) {
  await expect.element(page.getByTestId(testId)).toBeInTheDocument();
  const icon = page.getByTestId(testId).element().querySelector('svg');
  expect(icon, `${testId} has no ⓘ`).not.toBeNull();
  await page.elementLocator(icon as Element).hover();
}

const appCards = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="revenue-app-"]')).filter((el) =>
    /^revenue-app-apb_[a-z_]+$/.test(el.dataset.testid ?? '')
  );

describe('RevenuePanel — unavailable vs genuine zero', () => {
  test('dark flag (notEntitled): an honest unavailable state, NOT a zero dashboard', async () => {
    mocks.revenue.current = { ...ZEROED, unavailable: 'notEntitled' };
    renderWithProviders(<RevenuePanel />);

    await expect.element(page.getByText('Revenue unavailable')).toBeInTheDocument();
    await expect.element(page.getByText(/not a report of zero earnings/i)).toBeInTheDocument();
    // The fabricated dashboard must be gone entirely — every figure and the popover.
    expect(page.getByTestId('revenue-headline').elements()).toHaveLength(0);
    expect(page.getByTestId('author-fees-pending-buzz').elements()).toHaveLength(0);
    expect(page.getByTestId('revenue-payouts-button').elements()).toHaveLength(0);
  });

  test('dark flag, scoped to one app: the same guard on the per-app page', async () => {
    mocks.revenue.current = { ...ZEROED, unavailable: 'notEntitled' };
    renderWithProviders(<RevenuePanel appBlockId="apb_1" />);

    await expect.element(page.getByText('Revenue unavailable')).toBeInTheDocument();
    expect(page.getByTestId('revenue-headline').elements()).toHaveLength(0);
    expect(page.getByTestId('author-fees-daily').elements()).toHaveLength(0);
  });

  test('DISCRIMINATOR: a genuine earned-nothing result renders the real dashboard', async () => {
    // Byte-identical buckets to the two cases above — only `unavailable` is absent.
    mocks.revenue.current = { ...ZEROED };
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('author-fees-empty'))
      .toHaveTextContent(/^No author fees attributed to you on your apps\.$/);
    // 🔴 The UNSCOPED wording specifically — a `scoped ? A : B` collapsed to the scoped
    // branch would tell an owner "for this app" on their portfolio page.
    await expect
      .element(page.getByTestId('goods-empty'))
      .toHaveTextContent(/^No digital goods sales attributed to you on your apps yet\.$/);
    // An empty WINDOW is not "never earned": the tile's ⓘ says which window was read.
    await hoverInfo('author-fees-tile');
    await expect
      .element(
        page.getByText('Paid fees are checked for the last 90 days; pending fees in full.', {
          exact: true,
        })
      )
      .toBeInTheDocument();
    expect(page.getByText('Revenue unavailable').elements()).toHaveLength(0);
    // Nothing earned: no cards, and no zero figures standing in for them.
    expect(appCards()).toHaveLength(0);
    expect(page.getByTestId('author-fees-paid-buzz').elements()).toHaveLength(0);
  });

  test('scoped empty state claims only what was MEASURED ("attributed to you")', async () => {
    // 🔴 An accepted COLLABORATOR can reach the per-app page; none of the owner's rows are
    // theirs, so "this app sold nothing" would be false for them.
    mocks.revenue.current = { ...ZEROED };
    renderWithProviders(<RevenuePanel appBlockId="apb_1" />);

    await expect
      .element(page.getByTestId('author-fees-empty'))
      .toHaveTextContent(/^No author fees attributed to you for this app\.$/);
    await expect
      .element(page.getByTestId('goods-empty'))
      .toHaveTextContent(/^No digital goods sales attributed to you for this app yet\.$/);
  });
});

describe('RevenuePanel — one card per app (the raw-id and coalescing fixes)', () => {
  test('a card shows the app NAME and ICON — never the raw app id', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);
    // Anchored on a figure both the old and the new panel render, so the assertion below
    // fails for its OWN reason on the old one (the id is on screen), not "element missing".
    await expect.element(page.getByTestId('author-fees-paid-buzz')).toBeInTheDocument();

    // 🔴 THE DEFECT: the "By app" list and the "Recent fees" table printed `appBlockId`.
    // No raw id may reach the reader anywhere — it survives only inside link targets.
    for (const id of ['apb_big', 'apb_small', 'apb_goods_only'])
      expect(document.body.innerText, id).not.toContain(id);

    await expect
      .element(page.getByTestId('revenue-app-apb_big-name'))
      .toHaveTextContent(/^Big Studio$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_small-name'))
      .toHaveTextContent(/^Small Sketch$/);
    const icon = page.getByTestId('revenue-app-apb_big-icon').element().querySelector('img');
    expect(icon?.getAttribute('src')).toBe(LOADABLE_IMAGE_DATA_URI);
    // An app with no icon gets the placeholder glyph, not a broken image.
    const none = page.getByTestId('revenue-app-apb_small-icon').element();
    expect(none.querySelector('img')).toBeNull();
    expect(none.querySelector('svg')).not.toBeNull();
  });

  test('ONE entry per app, even when several fees (and both rails) belong to it', async () => {
    // `apb_big` has 6 fees across two statuses, two goods sales, and three rows in the old
    // per-fee `recent` list. It must still be exactly one entry.
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);
    await expect.element(page.getByTestId('author-fees-paid-buzz')).toBeInTheDocument();

    // 🔴 Implementation-agnostic count: how many places on the page link to each app's
    // revenue page. The old panel linked `apb_big` FOUR times (its "By app" row plus one
    // "Recent fees" row per fee); one card per app is one link per app.
    const linksTo = (id: string) =>
      document.querySelectorAll(`a[href="/apps/${id}/revenue"]`).length;
    expect(linksTo('apb_big')).toBe(1);
    expect(linksTo('apb_small')).toBe(1);
    expect(linksTo('apb_goods_only')).toBe(1);

    expect(appCards().map((c) => c.dataset.testid)).toEqual([
      'revenue-app-apb_big',
      'revenue-app-apb_small',
      'revenue-app-apb_goods_only',
    ]);
    expect(page.getByText('Big Studio', { exact: true }).elements()).toHaveLength(1);
    // The per-fee table is gone — no row per fee, no "Recent fees" heading.
    expect(document.querySelectorAll('table')).toHaveLength(0);
    expect(page.getByText(/Recent fees/).elements()).toHaveLength(0);
  });

  test('each card combines the app’s figures: paid, pending and sales', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('revenue-app-apb_big-paid'))
      .toHaveTextContent(/^88paid$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_big-pending'))
      .toHaveTextContent(/^33pending$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_big-sales'))
      .toHaveTextContent(/^2sales$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_small-paid'))
      .toHaveTextContent(/^9paid$/);
    // A goods-only app still gets a card: measured zero fees, one sale.
    await expect
      .element(page.getByTestId('revenue-app-apb_goods_only-paid'))
      .toHaveTextContent(/^0paid$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_goods_only-sales'))
      .toHaveTextContent(/^1sales$/);
  });

  test('each card links to that app’s revenue page', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);

    await expect.element(page.getByTestId('revenue-app-apb_big')).toBeInTheDocument();
    for (const id of ['apb_big', 'apb_small', 'apb_goods_only']) {
      const card = page.getByTestId(`revenue-app-${id}`).element();
      expect(card.tagName).toBe('A');
      expect(card.getAttribute('href')).toBe(`/apps/${id}/revenue`);
    }
  });

  test('each card carries the app’s live / draft / unlisted badge', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('revenue-app-apb_big-status'))
      .toHaveTextContent(/^Live$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_small-status'))
      .toHaveTextContent(/^Draft$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_goods_only-status'))
      .toHaveTextContent(/^Unlisted$/);
  });

  test('UNREADABLE goods: a card’s sales figure is a dash, never 0', async () => {
    mocks.revenue.current = {
      ...FULL,
      goods: { ...ZERO_GOODS, unavailable: 'unreadable' },
    };
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('revenue-app-apb_big-sales'))
      .toHaveTextContent(/^—sales$/);
    // Fees were read, so those figures still render.
    await expect
      .element(page.getByTestId('revenue-app-apb_big-paid'))
      .toHaveTextContent(/^88paid$/);
  });

  test('an older API process (no goods.byApp, no apps): no crash, sales unknown', async () => {
    const { byApp: _omit, ...oldGoods } = GOODS;
    mocks.revenue.current = { authorFees: FEES, goods: oldGoods };
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('revenue-app-apb_big-sales'))
      .toHaveTextContent(/^—sales$/);
    // Without names the card falls back to the id rather than crash or drop the app.
    await expect
      .element(page.getByTestId('revenue-app-apb_big-name'))
      .toHaveTextContent(/^apb_big$/);
  });

  test('ABSENT authorFees: cards from the goods rows, with fee figures unknown', async () => {
    mocks.revenue.current = { goods: GOODS, apps: APPS };
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('author-fees-unavailable'))
      .toHaveTextContent(/not a report of zero earnings/);
    await expect.element(page.getByTestId('revenue-app-apb_big-paid')).toHaveTextContent(/^—paid$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_big-sales'))
      .toHaveTextContent(/^2sales$/);
    expect(page.getByTestId('author-fees-empty').elements()).toHaveLength(0);
  });

  test('🔴 a TRANSFERRED app: a neutral "Transferred app" card, no link, the caller’s figures', async () => {
    // The caller earned on `apb_gone` before giving it away. The server marks it
    // `transferred` and sends nothing from the new owner's listing; the card must not link
    // to a page that is no longer the caller's, and must still show what THEY earned.
    mocks.revenue.current = {
      ...FULL,
      authorFees: {
        ...FEES,
        byApp: [
          ...FEES.byApp,
          {
            appBlockId: 'apb_gone',
            accrued: { count: 1, feeBuzz: 6, byBuzzType: { yellow: 6 } },
            settled: { count: 2, feeBuzz: 15, byBuzzType: { yellow: 15 } },
          },
        ],
      },
      apps: [...APPS, { appBlockId: 'apb_gone', transferred: true }],
    };
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('revenue-app-apb_gone-name'))
      .toHaveTextContent(/^Transferred app$/);
    const card = page.getByTestId('revenue-app-apb_gone').element();
    expect(card.tagName).not.toBe('A');
    expect(card.querySelector('a')).toBeNull();
    expect(document.querySelectorAll('a[href="/apps/apb_gone/revenue"]')).toHaveLength(0);
    // No live/draft badge — that would be the new owner's status.
    expect(page.getByTestId('revenue-app-apb_gone-status').elements()).toHaveLength(0);
    await expect
      .element(page.getByTestId('revenue-app-apb_gone-paid'))
      .toHaveTextContent(/^15paid$/);
    await expect
      .element(page.getByTestId('revenue-app-apb_gone-pending'))
      .toHaveTextContent(/^6pending$/);
    // …and the raw id is not shown in its place.
    expect(document.body.innerText).not.toContain('apb_gone');
  });

  test('a transferred app’s earnings still count in the headline totals', async () => {
    // The totals are the caller's own rows, whoever owns the app now.
    mocks.revenue.current = {
      ...FULL,
      authorFees: {
        ...FEES,
        settled: { count: 7, feeBuzz: 112, byBuzzType: { yellow: 105, blue: 7 } },
        byApp: [
          ...FEES.byApp,
          {
            appBlockId: 'apb_gone',
            accrued: { count: 0, feeBuzz: 0, byBuzzType: {} },
            settled: { count: 2, feeBuzz: 15, byBuzzType: { yellow: 15 } },
          },
        ],
      },
      apps: [...APPS, { appBlockId: 'apb_gone', transferred: true }],
    };
    renderWithProviders(<RevenuePanel />);
    await expect.element(page.getByTestId('author-fees-paid-buzz')).toHaveTextContent(/^112$/);
    await expect.element(page.getByTestId('revenue-app-apb_gone')).toBeInTheDocument();
  });

  test('🔴 a card’s paid / pending icons follow the app’s Buzz types', async () => {
    // `apb_small` is paid entirely in blue; `apb_big` mixes yellow and blue.
    mocks.revenue.current = {
      ...FULL,
      authorFees: {
        ...FEES,
        byApp: [
          FEES.byApp[0],
          {
            appBlockId: 'apb_small',
            accrued: { count: 1, feeBuzz: 8, byBuzzType: { blue: 8 } },
            settled: { count: 1, feeBuzz: 9, byBuzzType: { blue: 9 } },
          },
        ],
      },
    };
    renderWithProviders(<RevenuePanel />);

    await expect.element(page.getByRole('img', { name: 'Blue Buzz 9' })).toBeInTheDocument();
    await expect.element(page.getByRole('img', { name: 'Blue Buzz 8' })).toBeInTheDocument();
    await expect
      .element(page.getByRole('img', { name: 'Buzz 88: Blue 7, Yellow 81' }))
      .toBeInTheDocument();
    const paid = page.getByTestId('revenue-app-apb_big-paid').element();
    expect(paid.querySelector('svg')?.getAttribute('fill')).toBe(NEUTRAL_BUZZ);
  });

  test('combineAppRevenue orders by total and merges both rails by app', () => {
    const rows = combineAppRevenue(FEES as never, GOODS as never);
    expect(rows.map((r) => [r.appBlockId, r.paidBuzz, r.pendingBuzz, r.sales])).toEqual([
      ['apb_big', 88, 33, 2],
      ['apb_small', 9, 8, 0],
      ['apb_goods_only', 0, 0, 1],
    ]);
  });
});

describe('RevenuePanel — every Buzz figure carries the Buzz currency icon', () => {
  test('each Buzz amount has the currency icon, coloured by its Buzz type', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);
    await expect.element(page.getByTestId('revenue-apps')).toBeInTheDocument();

    const figures = Array.from(document.querySelectorAll<HTMLElement>('[data-buzz-figure]'));
    // Positive control: paid + pending tiles, the blue/yellow split, the goods share and
    // gross, and paid + pending on each of three cards — at least 12 figures.
    expect(figures.length).toBeGreaterThanOrEqual(12);
    for (const f of figures) {
      const svg = f.querySelector('svg');
      expect(svg, f.textContent ?? '').not.toBeNull();
      expect(svg!.classList.contains('tabler-icon-bolt')).toBe(true);
      const expected =
        f.dataset.buzzFigure === 'blue'
          ? BLUE_BUZZ
          : f.dataset.buzzFigure === 'yellow'
          ? YELLOW_BUZZ
          : NEUTRAL_BUZZ;
      expect(svg!.getAttribute('fill')).toBe(expected);
    }
    // The per-type split is colour on screen, so each part is NAMED for assistive tech.
    await expect.element(page.getByRole('img', { name: 'Blue Buzz 7' })).toBeInTheDocument();
    await expect.element(page.getByRole('img', { name: 'Yellow Buzz 90' })).toBeInTheDocument();
    // The blue part of the paid figure is drawn with the BLUE icon.
    const blue = page.getByTestId('author-fees-paid-type-blue-icon').element();
    expect(blue.getAttribute('fill')).toBe(BLUE_BUZZ);
    await expect.element(page.getByTestId('author-fees-paid-type-blue')).toHaveTextContent(/^7$/);
  });

  test('the headline tiles’ figures each sit beside their icon', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);
    for (const id of [
      'author-fees-paid-buzz',
      'author-fees-pending-buzz',
      'goods-share-buzz',
      'goods-gross-buzz',
    ]) {
      await expect.element(page.getByTestId(`${id}-icon`)).toBeInTheDocument();
    }
    // …and no generic (un-themed) bolt is drawn anywhere: every bolt is a currency icon.
    const bolts = document.querySelectorAll('svg.tabler-icon-bolt');
    const themed = document.querySelectorAll('[data-buzz-figure] svg.tabler-icon-bolt');
    expect(bolts.length).toBe(themed.length);
  });
});

describe('RevenuePanel — headline figures', () => {
  test('paid and pending render against their labels, with the window on the paid label', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);

    // Pinned as the tile's WHOLE text, so swapping two labels or two figures fails.
    await expect
      .element(page.getByTestId('author-fees-paid-tile'))
      .toHaveTextContent(/^Paid to you · 90 days975 fees790$/);
    await expect
      .element(page.getByTestId('author-fees-pending-tile'))
      .toHaveTextContent(/^Pending payout413 fees$/);
    await expect.element(page.getByTestId('author-fees-paid-buzz')).toHaveTextContent(/^97$/);
    await expect.element(page.getByTestId('author-fees-pending-buzz')).toHaveTextContent(/^41$/);
    // Blue fees were paid: a short marker, with the full caveat in its tooltip.
    await expect
      .element(page.getByTestId('author-fees-blue-caveat'))
      .toHaveTextContent(/^Fees include Blue Buzz$/);
    await hoverInfo('author-fees-blue-caveat');
    await expect
      .element(
        page.getByText(
          'Some of these fees were paid with Blue Buzz. You receive those as Blue Buzz, which cannot be withdrawn.',
          { exact: true }
        )
      )
      .toBeInTheDocument();
  });

  test('an explicit range (paidWindowDays null): no window qualifier', async () => {
    mocks.revenue.current = { ...FULL, authorFees: { ...FEES, paidWindowDays: null } };
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('author-fees-paid-tile'))
      .toHaveTextContent(/^Paid to you97/);
    expect(page.getByText(/90 days/).elements()).toHaveLength(0);
  });

  test('no blue fees: no blue caveat, and no type split under a yellow-only total', async () => {
    mocks.revenue.current = {
      ...FULL,
      authorFees: { ...FEES, settled: { count: 5, feeBuzz: 97, byBuzzType: { yellow: 97 } } },
    };
    renderWithProviders(<RevenuePanel />);

    await expect.element(page.getByTestId('author-fees-paid-buzz')).toHaveTextContent(/^97$/);
    expect(page.getByTestId('author-fees-blue-caveat').elements()).toHaveLength(0);
    expect(page.getByTestId('author-fees-paid-types').elements()).toHaveLength(0);
  });
});

describe('RevenuePanel — digital goods', () => {
  const sale = (over: Record<string, unknown>) => ({
    ...ZEROED,
    goods: {
      sales: {
        count: 1,
        grossBuzz: 10,
        shareBuzz: 7,
        shareUsdCents: 0,
        grossUsdCents: 1,
        blueGrossBuzz: 0,
      },
      refunded: { count: 0, grossBuzz: 0 },
      byApp: [],
      ...over,
    },
  });

  test('a paid sale is VISIBLE: Buzz first, and a sub-cent USD aside reads <$0.01', async () => {
    mocks.revenue.current = sale({});
    renderWithProviders(<RevenuePanel />);

    await expect.element(page.getByTestId('goods-share-buzz')).toHaveTextContent(/^7$/);
    await expect.element(page.getByTestId('goods-gross-buzz')).toHaveTextContent(/^10$/);
    await expect.element(page.getByTestId('goods-sales-count')).toHaveTextContent(/^1$/);
    // 🔴 A real amount must never read as nothing: 0 cents against 7 Buzz is `<$0.01`.
    await expect.element(page.getByTestId('goods-share-usd')).toHaveTextContent(/^<\$0\.01$/);
    // …while a figure that reaches a cent prints normally.
    await expect.element(page.getByTestId('goods-gross-usd')).toHaveTextContent(/^≈ \$0\.01$/);
    // LABEL↔FIGURE binding: the tile's whole text, so swapped share/gross figures fail.
    await expect
      .element(page.getByTestId('goods-share-tile'))
      .toHaveTextContent(/^Digital goods sales7<\$0\.011 sale · gross10≈ \$0\.01$/);
    expect(page.getByTestId('goods-blue-caveat').elements()).toHaveLength(0);
    expect(page.getByTestId('goods-empty').elements()).toHaveLength(0);
  });

  test('BLUE BUZZ: a blue-funded sale carries the non-bankable caveat, whole', async () => {
    mocks.revenue.current = sale({
      sales: {
        count: 1,
        grossBuzz: 10,
        shareBuzz: 7,
        shareUsdCents: 0,
        grossUsdCents: 1,
        blueGrossBuzz: 10,
      },
    });
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('goods-blue-caveat'))
      .toHaveTextContent(/^Sales include Blue Buzz$/);
    await hoverInfo('goods-blue-caveat');
    await expect
      .element(
        page.getByText(
          'Some of these sales were paid with Blue Buzz, so part of your share may be Blue and cannot be withdrawn. The dollar figures are an upper bound.',
          { exact: true }
        )
      )
      .toBeInTheDocument();
    await expect.element(page.getByTestId('goods-share-buzz')).toHaveTextContent(/^7$/);
  });

  test('a reversed purchase is excluded from earnings AND disclosed as excluded', async () => {
    mocks.revenue.current = sale({
      sales: {
        count: 0,
        grossBuzz: 0,
        shareBuzz: 0,
        shareUsdCents: 0,
        grossUsdCents: 0,
        blueGrossBuzz: 0,
      },
      refunded: { count: 1, grossBuzz: 10 },
    });
    renderWithProviders(<RevenuePanel />);

    // 🔴 "reversed or refunded", never "refunded sale" — the status also covers a charge
    // reversed before any sale existed.
    await expect
      .element(page.getByTestId('goods-reversed-line'))
      .toHaveTextContent(/^1 reversed charge \(10 Buzz\) not counted$/);
    // The fuller wording — "reversed or refunded", never "refunded sales" — is in its ⓘ.
    await hoverInfo('goods-reversed-line');
    await expect
      .element(page.getByText(/^Reversed or refunded charges are excluded from the figures\./))
      .toBeInTheDocument();
    await expect.element(page.getByTestId('goods-share-buzz')).toHaveTextContent(/^0$/);
    await expect.element(page.getByTestId('goods-gross-buzz')).toHaveTextContent(/^0$/);
    await expect.element(page.getByTestId('goods-sales-count')).toHaveTextContent(/^0$/);
    // 🔴 NEGATIVE CONTROL FOR `<$0.01`: a TRUE zero renders `$0.00`.
    await expect.element(page.getByTestId('goods-share-usd')).toHaveTextContent(/^≈ \$0\.00$/);
    // Something WAS bought and reversed, so "nothing sold" would be false.
    expect(page.getByTestId('goods-empty').elements()).toHaveLength(0);
  });

  test('PLURAL: several reversed charges pluralise, and the caveat co-renders', async () => {
    mocks.revenue.current = sale({
      sales: {
        count: 2,
        grossBuzz: 430,
        shareBuzz: 301,
        shareUsdCents: 30,
        grossUsdCents: 43,
        blueGrossBuzz: 115,
      },
      refunded: { count: 4, grossBuzz: 60 },
    });
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('goods-reversed-line'))
      .toHaveTextContent(/^4 reversed charges \(60 Buzz\) not counted$/);
    await expect.element(page.getByTestId('goods-blue-caveat')).toBeInTheDocument();
    await expect.element(page.getByTestId('goods-share-buzz')).toHaveTextContent(/^301$/);
    await expect.element(page.getByTestId('goods-share-usd')).toHaveTextContent(/^≈ \$0\.30$/);
    await expect.element(page.getByTestId('goods-gross-usd')).toHaveTextContent(/^≈ \$0\.43$/);
  });

  test('UNREADABLE: says so, and does NOT read as zero sales', async () => {
    // NON-ZERO blue and reversed figures, so the `!unavailable &&` guards on both lines are
    // reachable: with all-zero fixtures deleting them was a green mutation.
    mocks.revenue.current = {
      ...ZEROED,
      goods: {
        sales: { ...ZERO_GOODS.sales, blueGrossBuzz: 40 },
        refunded: { count: 3, grossBuzz: 90 },
        byApp: [],
        unavailable: 'unreadable',
      },
    };
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('goods-unavailable'))
      .toHaveTextContent(/not a report of zero sales/i);
    expect(page.getByTestId('goods-share-buzz').elements()).toHaveLength(0);
    expect(page.getByTestId('goods-empty').elements()).toHaveLength(0);
    expect(page.getByTestId('goods-blue-caveat').elements()).toHaveLength(0);
    expect(page.getByTestId('goods-reversed-line').elements()).toHaveLength(0);
    // One unreadable rail degrades to a labelled gap, not an outage.
    await expect.element(page.getByTestId('author-fees-empty')).toBeInTheDocument();
    expect(page.getByText('Revenue unavailable').elements()).toHaveLength(0);
  });

  test('ABSENT goods key (older API process): degrades to unreadable, not zeros', async () => {
    // 🔴 Covers `data.goods ?? GOODS_ABSENT`. The key is DELETED, the shape the wire
    // produces; destructuring an unchecked `data.goods` once took the whole page down.
    const payload: Record<string, unknown> = { ...ZEROED };
    delete payload.goods;
    expect('goods' in payload).toBe(false);
    mocks.revenue.current = payload;
    renderWithProviders(<RevenuePanel />);

    await expect
      .element(page.getByTestId('goods-unavailable'))
      .toHaveTextContent(/not a report of zero sales/i);
    expect(page.getByTestId('goods-share-buzz').elements()).toHaveLength(0);
    expect(page.getByTestId('goods-empty').elements()).toHaveLength(0);
    await expect.element(page.getByTestId('author-fees-empty')).toBeInTheDocument();
  });
});

describe('RevenuePanel — per-app page: history combined by day', () => {
  test('one row per day, summed, with the pending part called out', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel appBlockId="apb_big" />);

    await expect.element(page.getByTestId('author-fees-daily')).toBeInTheDocument();
    const days = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="author-fees-day-"]')
    ).filter((el) => /^author-fees-day-\d{4}-\d{2}-\d{2}$/.test(el.dataset.testid ?? ''));
    expect(days.map((d) => d.dataset.testid)).toEqual([
      'author-fees-day-2026-11-11',
      'author-fees-day-2026-11-10',
    ]);
    // A day with three fees is ONE row carrying their sum.
    await expect
      .element(page.getByTestId('author-fees-day-2026-11-11-buzz'))
      .toHaveTextContent(/^26$/);
    await expect
      .element(page.getByTestId('author-fees-day-2026-11-11-count'))
      .toHaveTextContent(/^3 fees$/);
    await expect
      .element(page.getByTestId('author-fees-day-2026-11-11-pending'))
      .toHaveTextContent(/^17 pending$/);
    // A fully paid day has no pending badge.
    expect(page.getByTestId('author-fees-day-2026-11-10-pending').elements()).toHaveLength(0);
    await expect
      .element(page.getByTestId('author-fees-day-2026-11-10-count'))
      .toHaveTextContent(/^1 fee$/);
    // The day is the UTC day the batch closes, not the browser's local day.
    await expect
      .element(page.getByTestId('author-fees-day-2026-11-11'))
      .toHaveTextContent(/Wed, Nov 11/);
    // The old per-fee list is not rendered, and neither are the portfolio cards.
    expect(document.querySelectorAll('table')).toHaveLength(0);
    expect(page.getByTestId('revenue-apps').elements()).toHaveLength(0);
  });

  test('🔴 a day’s icon follows its Buzz type: all-blue is blue, mixed is neutral', async () => {
    // Before, every day total drew the yellow icon — an all-blue day claimed to be yellow.
    mocks.revenue.current = {
      ...FULL,
      authorFees: {
        ...FEES,
        daily: [
          {
            day: '2026-11-12',
            count: 2,
            feeBuzz: 15,
            pendingBuzz: 6,
            paidBuzz: 9,
            byBuzzType: { blue: 15 },
          },
          {
            day: '2026-11-11',
            count: 3,
            feeBuzz: 22,
            pendingBuzz: 5,
            paidBuzz: 17,
            byBuzzType: { yellow: 18, blue: 4 },
          },
        ],
      },
    };
    renderWithProviders(<RevenuePanel appBlockId="apb_big" />);

    await expect.element(page.getByRole('img', { name: 'Blue Buzz 15' })).toBeInTheDocument();
    expect(
      page.getByTestId('author-fees-day-2026-11-12-buzz-icon').element().getAttribute('fill')
    ).toBe(BLUE_BUZZ);
    // The pending part of an all-blue day is blue too.
    await expect.element(page.getByRole('img', { name: 'Blue Buzz 6' })).toBeInTheDocument();

    // Mixed: neutral, never yellow, with the split in its name.
    await expect
      .element(page.getByRole('img', { name: 'Buzz 22: Blue 4, Yellow 18' }))
      .toBeInTheDocument();
    expect(
      page.getByTestId('author-fees-day-2026-11-11-buzz-icon').element().getAttribute('fill')
    ).toBe(NEUTRAL_BUZZ);
    await expect.element(page.getByRole('img', { name: 'Mixed Buzz 5' })).toBeInTheDocument();
  });

  test('the portfolio page has no daily history', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);
    await expect.element(page.getByTestId('revenue-apps')).toBeInTheDocument();
    expect(page.getByTestId('author-fees-daily').elements()).toHaveLength(0);
  });

  test('an older API process (no `daily`): says so — never an empty history', async () => {
    const { daily: _omit, ...oldFees } = FEES;
    mocks.revenue.current = { ...FULL, authorFees: oldFees };
    renderWithProviders(<RevenuePanel appBlockId="apb_big" />);

    await expect
      .element(page.getByTestId('author-fees-daily-unavailable'))
      .toHaveTextContent(/^The daily history could not be loaded\.$/);
    // The old payload's per-fee rows are NOT rendered as a fallback.
    expect(page.getByTestId('author-fees-daily-empty').elements()).toHaveLength(0);
    expect(document.querySelectorAll('[data-testid^="author-fees-day-2"]')).toHaveLength(0);
  });

  test('fees exist but none in the window: says which window', async () => {
    mocks.revenue.current = { ...FULL, authorFees: { ...FEES, daily: [] } };
    renderWithProviders(<RevenuePanel appBlockId="apb_big" />);

    await expect
      .element(page.getByTestId('author-fees-daily-empty'))
      .toHaveTextContent(/^No fees in the last 90 days\.$/);
  });
});

describe('RevenuePanel — the payout details live in tooltips and one popover', () => {
  test('"How payouts work" opens both payout sentences, whole', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);

    await page.getByTestId('revenue-payouts-button').click();
    await expect
      .element(page.getByTestId('revenue-payouts-fees'))
      .toHaveTextContent(
        /^Viewers pay your author fee when they run a generation in your app\. Fees are paid into your Buzz account once a day: the fees for each day settle in a daily batch after that day ends, in the Buzz type the viewer paid with\.$/
      );
    await expect
      .element(page.getByTestId('revenue-payouts-goods'))
      .toHaveTextContent(
        /^Digital goods sales pay out in Buzz at the time of each settled sale, and the figures shown are your recorded share\.$/
      );
  });

  test('the goods ⓘ carries the timing disclosure, whole', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);

    await expect.element(page.getByTestId('goods-share-tile')).toBeInTheDocument();
    const icon = page.getByTestId('goods-share-tile').element().querySelector('svg');
    expect(icon).not.toBeNull();
    await page.elementLocator(icon as Element).hover();
    await expect
      .element(
        page.getByText(
          'This rail pays out immediately in Buzz rather than settling daily like author fees. The figure is your recorded share of each settled sale. Reversed, refunded and not-yet-settled rows are all excluded.',
          { exact: true }
        )
      )
      .toBeInTheDocument();
  });

  test('the pending ⓘ explains same-day reversal', async () => {
    mocks.revenue.current = FULL;
    renderWithProviders(<RevenuePanel />);

    await expect.element(page.getByTestId('author-fees-pending-tile')).toBeInTheDocument();
    const icon = page.getByTestId('author-fees-pending-tile').element().querySelector('svg');
    await page.elementLocator(icon as Element).hover();
    await expect
      .element(page.getByText(/refunded to the viewer and removed from this figure/))
      .toBeInTheDocument();
  });

  test('no paragraph of payout or caveat prose sits on the page itself', async () => {
    // Blue fees, blue sales and a reversed charge all present, so every qualifier renders —
    // as a short marker. Closed popover, no hover: none of the long sentences is on screen.
    mocks.revenue.current = {
      ...FULL,
      goods: {
        ...GOODS,
        sales: { ...GOODS.sales, blueGrossBuzz: 4 },
        refunded: { count: 2, grossBuzz: 19 },
      },
    };
    renderWithProviders(<RevenuePanel />);
    await expect.element(page.getByTestId('revenue-qualifiers')).toBeInTheDocument();
    for (const prose of [
      /settle in a daily batch/,
      /cannot be withdrawn/,
      /upper bound/,
      /excluded from the figures/,
    ])
      expect(page.getByText(prose).elements(), String(prose)).toHaveLength(0);
    await expect
      .element(page.getByTestId('goods-reversed-line'))
      .toHaveTextContent(/^2 reversed charges \(19 Buzz\) not counted$/);
  });
});

describe('RevenuePanel — the card-purchase share is not shown', () => {
  test('even when an older payload carries it, none of it renders', async () => {
    // Recorded but never paid out, so author pages do not show it.
    mocks.revenue.current = {
      ...FULL,
      summary: {
        pending: { count: 2, grossCents: 1234, shareCents: 864 },
        confirmed: { count: 3, grossCents: 4321, shareCents: 3025 },
        paidOut: { count: 1, grossCents: 999, shareCents: 699 },
        voided: { count: 1, grossCents: 555 },
      },
      topApps: [{ appBlockId: 'apb_top', shareCents: 3025, count: 3 }],
    };
    renderWithProviders(<RevenuePanel />);

    await expect.element(page.getByTestId('revenue-apps')).toBeInTheDocument();
    for (const label of [
      'Pending',
      'Confirmed (unpaid)',
      'Paid out',
      'Voided',
      'Top earning apps',
      'Recent attributions',
    ])
      expect(page.getByText(label, { exact: true }).elements(), label).toHaveLength(0);
    for (const dollars of ['$8.64', '$30.25', '$6.99'])
      expect(page.getByText(dollars).elements(), dollars).toHaveLength(0);
  });
});
