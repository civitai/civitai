import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  getProductsWithBadges,
  syncActiveBadgeMetadata,
} from '~/server/services/product-badge.service';

const SCHEMA = `
  CREATE TYPE "CosmeticType" AS ENUM ('Badge', 'NamePlate', 'ProfileDecoration', 'ContentDecoration', 'ProfileBackground', 'Sticker');
  CREATE TYPE "PaymentProvider" AS ENUM ('Stripe', 'Paddle', 'Civitai');
  CREATE TABLE "Product" (
    id text PRIMARY KEY,
    name text NOT NULL,
    provider "PaymentProvider" NOT NULL,
    active boolean NOT NULL DEFAULT true,
    description text,
    metadata jsonb NOT NULL,
    "defaultPriceId" text
  );
  CREATE TABLE "Cosmetic" (
    id int PRIMARY KEY,
    name text NOT NULL,
    type "CosmeticType" NOT NULL,
    data jsonb NOT NULL,
    "productId" text,
    "availableStart" timestamp(3),
    "availableEnd" timestamp(3)
  );
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  vi.clearAllMocks();
  const route = (fn: unknown) =>
    ((...args: never[]) => (fn as (...a: never[]) => unknown)(...args)) as never;
  dbMock.dbRead.product.findMany.mockImplementation(route(h.prisma.product.findMany));
  dbMock.dbRead.cosmetic.findMany.mockImplementation(route(h.prisma.cosmetic.findMany));
  dbMock.dbWrite.product.update.mockImplementation(route(h.prisma.product.update));
  await h.pg.exec(`TRUNCATE "Product", "Cosmetic";`);
});
afterEach(() => {
  vi.useRealTimers();
});

const at = (iso: string) => vi.useFakeTimers({ now: new Date(iso), toFake: ['Date'] });

const url = (month: string) => `https://image.test/${month}.png`;

/** A monthly badge for the bronze product, windowed the way prod rows are (Pacific midnight for
 * 2026, UTC midnight for the 2027 set loaded ahead). */
async function badge(id: number, month: string, start: string, end: string) {
  await h.pg.query(
    `INSERT INTO "Cosmetic" (id, name, type, data, "productId", "availableStart", "availableEnd")
     VALUES ($1, $2, 'Badge', $3, 'stripe-bronze', $4, $5)`,
    [id, `${month} badge`, JSON.stringify({ url: url(month), animated: false }), start, end]
  );
}

async function product(badgeUrl: string) {
  await h.pg.query(
    `INSERT INTO "Product" (id, name, provider, metadata) VALUES ('stripe-bronze', 'Bronze', 'Stripe', $1)`,
    [JSON.stringify({ tier: 'bronze', badge: badgeUrl, badgeType: 'static' })]
  );
}

const cardBadge = async () =>
  (await h.pg.query<{ badge: string }>(`SELECT metadata->>'badge' AS badge FROM "Product"`)).rows[0]
    .badge;

const nov = () => badge(1, 'nov-2026', '2026-11-01 07:00', '2026-11-30 08:00');
const dec = () => badge(2, 'dec-2026', '2026-12-01 08:00', '2026-12-31 08:00');
async function next2027() {
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, '0');
    const last = new Date(Date.UTC(2027, m, 0)).getUTCDate();
    await badge(100 + m, `2027-${mm}`, `2027-${mm}-01 00:00`, `2027-${mm}-${last} 23:59`);
  }
}

describe('getProductsWithBadges', () => {
  it("shows the live month's badge while next year's badges are already loaded", async () => {
    await product(url('nov-2026'));
    await nov();
    await dec();
    await next2027();
    at('2026-12-01T17:00:00Z');

    const [row] = await getProductsWithBadges({});

    expect(row.currentBadge?.name).toBe('dec-2026 badge');
  });

  it("shows the month's badge on the 1st before its window opens", async () => {
    await product(url('nov-2026'));
    await nov();
    await dec();
    await next2027();
    at('2026-12-01T01:00:00Z');

    const [row] = await getProductsWithBadges({});

    expect(row.currentBadge?.name).toBe('dec-2026 badge');
  });

  it('shows the newest badge already started when no badge is live (a gap between months)', async () => {
    await product(url('nov-2026'));
    await nov();
    await next2027();
    at('2026-12-15T12:00:00Z');

    const [row] = await getProductsWithBadges({});

    expect(row.currentBadge?.name).toBe('nov-2026 badge');
  });
});

describe('syncActiveBadgeMetadata', () => {
  it('moves the plan card to the new badge on its delivery day, before its window opens', async () => {
    await product(url('nov-2026'));
    await nov();
    await dec();
    await next2027();

    // The daily job runs at 01:00 UTC; December's window opens at 08:00 UTC that day.
    at('2026-12-01T01:00:00Z');
    await syncActiveBadgeMetadata();
    expect(await cardBadge()).toBe(url('dec-2026'));

    // Dec 31 is still December by date, though January's window opens at 00:00 UTC on the 1st.
    at('2026-12-31T20:00:00Z');
    await syncActiveBadgeMetadata();
    expect(await cardBadge()).toBe(url('dec-2026'));

    at('2027-01-01T00:30:00Z');
    await syncActiveBadgeMetadata();
    expect(await cardBadge()).toBe(url('2027-01'));
  });
});
