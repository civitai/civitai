import {
  Alert,
  Badge,
  Card,
  Group,
  Loader,
  SimpleGrid,
  Stack,
  Text,
  UnstyledButton,
} from '@mantine/core';
import { Popover, Tooltip } from '~/components/MantineOverlays';
import { IconInfoCircle } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { BuzzAmount } from '~/components/AppBlocks/BuzzAmount';
import { AppRowCard } from '~/components/Apps/AppRowCard';
import type {
  AuthorFeeBucket,
  AuthorFeeDayRow,
  AuthorFeeEarnings,
} from '~/server/services/blocks/author-fee-earnings.service';
import { appDisplayName, type AppDisplayMeta } from '~/shared/utils/app-display';
import dayjs from '~/shared/utils/dayjs';
import { trpc } from '~/utils/trpc';

/**
 * Mirrors `RevenueUnavailableReason` in
 * `~/server/services/blocks/buzz-attribution.service` — redeclared here because
 * that module pulls in `dbRead` and is not client-safe. Keep in lockstep: if the
 * server union grows a value, this component needs a branch for it.
 */
type RevenueUnavailableReason = 'notEntitled';

/**
 * 🔴 EXHAUSTIVE on the union, so a second value cannot silently inherit the
 * notEntitled sentence.
 *
 * The docblock above asks a future author to "add a branch"; that was an instruction with
 * nothing enforcing it — the render only tested `unavailable` for truthiness, so widening
 * the union would have shown confidently WRONG copy on a money screen rather than an
 * obviously missing branch. The `never` assignment makes it a COMPILE error instead: add a
 * value to the union and `tsc` fails here until the copy exists. `AppAnalyticsPanel` uses
 * a value-branch for the same reason.
 */
function unavailableMessage(reason: RevenueUnavailableReason): string {
  switch (reason) {
    case 'notEntitled':
      return 'Revenue reporting isn’t available to your account yet — this is not a report of zero earnings.';
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

/**
 * Mirrors `GoodsUnavailableReason` in
 * `~/server/services/blocks/buzz-attribution.service`. Separate from the
 * payload-level union above: that one means the WHOLE payload is a placeholder,
 * this one means one bucket of an otherwise-real payload could not be read
 * (`block_good_purchase` is applied by hand per environment).
 *
 * ⚠️ THE `never` BRANCH BELOW GUARDS THIS CLIENT-LOCAL UNION ONLY — it is not a
 * cross-boundary check, and saying "exhaustive" without that qualifier overstates
 * it. This type is a hand-mirror and `data` is an `as`-cast of a wire payload, so
 * widening the union SERVER-side does not fail `tsc` here: the default branch is
 * reached at runtime and returns the raw reason string, which would render an
 * unrecognised reason as body text. It does catch the case it can catch — someone
 * widening THIS union without adding copy — which is why it stays.
 */
type GoodsUnavailableReason = 'unreadable';

function goodsUnavailableMessage(reason: GoodsUnavailableReason): string {
  switch (reason) {
    case 'unreadable':
      return 'Sales couldn’t be loaded — this is not a report of zero sales.';
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

/**
 * Mirrors `GoodsSalesSummary` in
 * `~/server/services/blocks/buzz-attribution.service` — redeclared for the same
 * reason the union above is: that module is not client-safe.
 *
 * 🔴 BUZZ FIRST, USD SECOND, and this is NOT cosmetic. 1,000 Buzz = $1, so a
 * cent is 10 Buzz and the minimum priced good is 2 Buzz — a 10-Buzz good pays its
 * owner 7 Buzz, which floors to **0 cents**. Rendering this rail in dollars alone
 * shows `$0.00` next to a sale that happened, which is the invisible-revenue bug
 * one layer down. Hence the Buzz headline and `approxDollars()` for the aside.
 */
type GoodsShape = {
  sales: {
    count: number;
    grossBuzz: number;
    shareBuzz: number;
    shareUsdCents: number;
    grossUsdCents: number;
    /** Gross Buzz paid from buyers' BLUE balances — drives the non-bankable caveat. */
    blueGrossBuzz: number;
  };
  refunded: { count: number; grossBuzz: number };
  /**
   * The paid bucket per app. OPTIONAL because an API process older than this bundle omits
   * it; the per-app cards then show the sales figure as unknown ("—"), never as 0.
   */
  byApp?: Array<{ appBlockId: string; count: number; shareBuzz: number }>;
  unavailable?: GoodsUnavailableReason;
};

/**
 * The author-fee payload as this bundle reads it. `daily` is optional for the same
 * rollout-skew reason as `goods.byApp`: an older API process sends `recent` instead.
 */
type AuthorFeesShape = Omit<AuthorFeeEarnings, 'daily' | 'recent'> & {
  daily?: AuthorFeeDayRow[];
};

type RevenueData = {
  /**
   * Optional because `data` is an `as`-cast wire payload and an API process older than this
   * bundle omits it during a rollout; the card renders that as unreadable, never as zero.
   */
  authorFees?: AuthorFeesShape;
  /**
   * REQUIRED in the type, because an optional field invites a renderer to skip it
   * and skipping it is the defect being fixed — goods revenue that exists and is
   * shown nowhere. The server returns it on both paths (`getMyRevenue` measures
   * it, `emptyRevenue()` zeroes it).
   *
   * ⚠️ BUT THE TYPE IS NOT A GUARANTEE, and the first version of this docblock
   * claimed it was: it argued "client and server ship in one bundle, so there is
   * no skew that could make it absent". That is false here. `rawData` arrives over
   * the wire and is `as`-cast below, so nothing checks it — and on this deployment
   * SSR and `/api/trpc` are SEPARATE deployments with independent rollouts, so a
   * browser holding the new bundle can be answered by an older API process during
   * any rollout window. Destructuring `goods` unchecked then threw and took the
   * WHOLE revenue page down, which is the same outage the `unreadable` branch was
   * added to prevent, reached by a different route.
   *
   * The reader therefore defaults it — see `GOODS_ABSENT` — to the unreadable
   * shape rather than to zeros, because "the payload did not carry this" is
   * exactly "could not be read", and reporting it as zero sales would be the
   * fabricated zero again.
   */
  goods: GoodsShape;
  /**
   * Name, icon and live/draft status for each app the rows mention. Optional: an older API
   * process omits it, and the cards then fall back to the app's id rather than crash.
   */
  apps?: AppDisplayMeta[];
  /**
   * Set by the server ONLY when the zeroed buckets were never measured (the
   * dark `appBlocks` flag). Absent on a real measurement, including a genuine
   * all-zero one.
   */
  unavailable?: RevenueUnavailableReason;
};

/**
 * The fallback when the payload carries no `goods` key at all — a response from an
 * API process older than this bundle. Mirrors `unreadableGoodsSales()` on the
 * server: zeros PLUS the discriminator, never bare zeros, because "absent from the
 * payload" and "could not be read" are the same fact from the reader's side and
 * neither is a measurement of zero sales.
 */
export const GOODS_ABSENT: GoodsShape = {
  sales: {
    count: 0,
    grossBuzz: 0,
    shareBuzz: 0,
    shareUsdCents: 0,
    grossUsdCents: 0,
    blueGrossBuzz: 0,
  },
  refunded: { count: 0, grossBuzz: 0 },
  unavailable: 'unreadable',
};

function dollars(cents: number | null | undefined) {
  return `$${((cents ?? 0) / 100).toFixed(2)}`;
}

/**
 * The USD aside on a Buzz figure.
 *
 * 🔴 A NON-ZERO BUZZ AMOUNT MUST NEVER RENDER AS `$0.00`. The server floors
 * Buzz→cents (deliberately, so it never over-states), and every owner share under
 * 10 Buzz floors to zero — which on a money page reads as "you earned nothing"
 * beside a row that says otherwise. `<$0.01` is the honest form: it says the
 * amount is real and smaller than the unit can express.
 *
 * 🔴 BOTH HALVES OF THE CONDITION ARE GUARDED BY TESTS, because dropping either
 * one is a lie in a different direction: without `buzzAmount > 0` a true zero
 * renders `<$0.01` and claims an earning that does not exist; without
 * `cents === 0` a real cent amount is hidden behind the sub-cent form. The paid
 * case pins `<$0.01`, the refunded case pins `$0.00`.
 *
 * No `≈` on the sub-cent form — "approximately less than a cent" is not what is
 * meant, and `<$0.01` is already exact as an upper bound.
 */
function approxDollars(cents: number, buzzAmount: number) {
  if (cents === 0 && buzzAmount > 0) return '<$0.01';
  return `≈ ${dollars(cents)}`;
}

// ─── Copy ────────────────────────────────────────────────────────────────────────────────
//
// One short line per figure on the page; the accurate detail lives in the ⓘ tooltips and the
// single "How payouts work" popover below. Every sentence that PROMISES how or when money
// moves is pinned whole by `__tests__/payout-copy-truthfulness.test.ts`, together with a
// check that the payout mechanism it describes really runs — so a reword goes red on purpose.

/**
 * Pinned whole by `payout-copy-truthfulness.test.ts`, together with an assertion that the daily
 * settlement job is still registered, because this sentence promises a payout cadence.
 */
const AUTHOR_FEE_PAYOUT_COPY =
  'Viewers pay your author fee when they run a generation in your app. Fees are paid into your Buzz account once a day: the fees for each day settle in a daily batch after that day ends, in the Buzz type the viewer paid with.';

/**
 * The digital-goods half of the popover. It used to be the page subtitle; it moved here with
 * the rest of the payout prose and is pinned whole for the same reason it was there: it
 * promises a disbursement, so `payout-copy-truthfulness.test.ts` also asserts that the goods
 * payout leg (`payBlockGoodOwner`) is really called.
 */
const GOODS_PAYOUT_COPY =
  'Digital goods sales pay out in Buzz at the time of each settled sale, and the figures shown are your recorded share.';

const AUTHOR_FEE_PENDING_TOOLTIP =
  'Charged to viewers and not yet paid to you. If a generation fails on the same UTC day its fee was charged, the fee is refunded to the viewer and removed from this figure. After that day ends, the fee is no longer reversed.';

const AUTHOR_FEE_BLUE_CAVEAT =
  'Some of these fees were paid with Blue Buzz. You receive those as Blue Buzz, which cannot be withdrawn.';

const AUTHOR_FEES_UNAVAILABLE =
  'Author fees couldn’t be loaded — this is not a report of zero earnings.';

/**
 * 🔴 THIS SENTENCE DESCRIBES THE RAIL'S TIMING AND DELIBERATELY DOES NOT PROMISE
 * THAT ANY PARTICULAR SALE'S BUZZ ARRIVED.
 *
 * An earlier draft read "Your share **is credited** in Buzz at the time of each
 * sale", which the figure beside it cannot support: `shareBuzz` sums
 * `app_owner_share_buzz`, the recorded obligation, and `payBlockGoodOwner` can
 * exhaust its retries and leave the row `paid` with `payouts` short of that total
 * — with no re-runner. The service docblock warns in those words against
 * relabelling the figure "received"; the copy then did exactly that, on the one
 * surface whose own test file exists because three committed claims once described
 * a payout pipeline that did not run.
 *
 * "pays out … rather than accruing" is a claim about the MECHANISM, which is true
 * and guarded: `payout-copy-truthfulness.test.ts` asserts the payout leg is
 * actually called. "is your recorded share" is a claim about the FIGURE, which is
 * exactly what the column is.
 */
const GOODS_TIMING_TOOLTIP =
  'This rail pays out immediately in Buzz rather than settling daily like author fees. The figure is your recorded share of each settled sale. Reversed, refunded and not-yet-settled rows are all excluded.';

/**
 * 🔴 BLUE BUZZ IS NOT CASH, so a dollar figure beside it needs saying so.
 * `blue_paid_buzz` exists precisely to stop a viewer paying blue from turning
 * non-withdrawable Buzz into withdrawable earnings, and the owner's share is paid
 * proportionally in blue. Whenever any gross blue is present the USD asides are an
 * upper bound on what could ever be cashed, not a value. Worded around the GROSS
 * blue total because that is all the aggregate can know — see `blueGrossBuzz`.
 *
 * 🔴 "MAY BE", NOT "IS" — a correction, not a hedge. `blueLegOfPayout` FLOORS:
 * `floor(share * bluePaid / price)`. At the 70% share a sale with exactly 1 blue
 * Buzz gives `floor(0.7) = 0`, so gross blue is non-zero while the owner's share is
 * paid entirely in the domain colour. The aggregate sums over every paid row, so ONE
 * such historical sale would otherwise assert indefinitely that part of the owner's
 * share is non-bankable when none of it is.
 *
 * The other direction needs no hedge: `blueGrossBuzz === 0` means every row had
 * `bluePaid === 0`, so every blue leg is 0 — a partly-blue share with zero gross blue
 * is impossible, and the caveat cannot be falsely SILENT.
 */
const GOODS_BLUE_CAVEAT =
  'Some of these sales were paid with Blue Buzz, so part of your share may be Blue and cannot be withdrawn. The dollar figures are an upper bound.';

/**
 * The detail behind the short "N reversed … not counted" line. Worded "reversed or refunded",
 * never "refunded sales": `status='refunded'` also covers a charge reversed before any
 * entitlement was granted, where no sale ever happened.
 */
const GOODS_REVERSED_TOOLTIP =
  'Reversed or refunded charges are excluded from the figures. Some never became sales: a charge can be reversed before the purchase completes.';

const DAILY_HISTORY_TOOLTIP =
  'Author fees grouped by the UTC day viewers were charged — the same day the daily payout batch closes. Shows the most recent days that had a fee.';

/**
 * The one place the payout mechanics are explained, instead of a paragraph on the page.
 * Rendered on both revenue pages and on the listing editor's Earnings tab.
 */
export function HowPayoutsWork() {
  return (
    <Popover width={320} position="bottom-end" withArrow shadow="md">
      <Popover.Target>
        <UnstyledButton data-testid="revenue-payouts-button">
          <Group gap={4} wrap="nowrap">
            <IconInfoCircle size={14} />
            <Text size="xs" c="dimmed" td="underline">
              How payouts work
            </Text>
          </Group>
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown p="sm">
        <Stack gap="xs" data-testid="revenue-payouts-popover">
          <Text size="xs" fw={700}>
            Author fees
          </Text>
          <Text size="xs" data-testid="revenue-payouts-fees">
            {AUTHOR_FEE_PAYOUT_COPY}
          </Text>
          <Text size="xs" fw={700}>
            Digital goods
          </Text>
          <Text size="xs" data-testid="revenue-payouts-goods">
            {GOODS_PAYOUT_COPY}
          </Text>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

function InfoTip({ label, testId }: { label: string; testId?: string }) {
  return (
    <Tooltip label={label} position="top" multiline w={280} withinPortal>
      <IconInfoCircle size={14} style={{ opacity: 0.7 }} data-testid={testId} />
    </Tooltip>
  );
}

/** A headline figure: a short label (with an optional ⓘ) over one big number. */
function StatTile({
  label,
  tooltip,
  testId,
  children,
}: {
  label: ReactNode;
  tooltip?: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Card padding="md" radius="md" withBorder data-testid={testId}>
      <Group gap={6} wrap="nowrap">
        <Text size="xs" c="dimmed" fw={600} tt="uppercase">
          {label}
        </Text>
        {tooltip && <InfoTip label={tooltip} />}
      </Group>
      <Stack gap={2} mt={6}>
        {children}
      </Stack>
    </Card>
  );
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/**
 * The per-type split under a fee total, as coloured Buzz icons — shown only when it says
 * something the total does not (more than one type, or a type other than yellow).
 */
function BuzzTypeSplit({ bucket, testId }: { bucket: AuthorFeeBucket; testId: string }) {
  const types = Object.entries(bucket.byBuzzType)
    .filter(([, buzz]) => buzz > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (types.length === 0 || (types.length === 1 && types[0][0] === 'yellow')) return null;
  return (
    <Group gap="xs" data-testid={`${testId}-types`}>
      {types.map(([type, buzz]) => (
        <BuzzAmount
          key={type}
          amount={buzz}
          type={type}
          size="xs"
          fw={500}
          testId={`${testId}-type-${type}`}
        />
      ))}
    </Group>
  );
}

function FeeTile({
  label,
  tooltip,
  bucket,
  testId,
  color,
}: {
  label: ReactNode;
  tooltip?: string;
  bucket: AuthorFeeBucket;
  testId: string;
  color?: string;
}) {
  return (
    <StatTile label={label} tooltip={tooltip} testId={`${testId}-tile`}>
      <BuzzAmount
        amount={bucket.feeBuzz}
        byBuzzType={bucket.byBuzzType}
        size="xl"
        fw={700}
        c={color}
        testId={`${testId}-buzz`}
      />
      <Text size="xs" c="dimmed" data-testid={`${testId}-count`}>
        {plural(bucket.count, 'fee')}
      </Text>
      <BuzzTypeSplit bucket={bucket} testId={testId} />
    </StatTile>
  );
}

function feesAreEmpty(fees: AuthorFeesShape) {
  return fees.accrued.count === 0 && fees.settled.count === 0;
}

function feesHaveBlue(fees: AuthorFeesShape) {
  return (fees.accrued.byBuzzType.blue ?? 0) > 0 || (fees.settled.byBuzzType.blue ?? 0) > 0;
}

/**
 * The headline: author fees paid, author fees pending, and digital-goods share — each one
 * number with a short label — then the caveats that qualify them (blue Buzz, reversed
 * charges), each only when it applies.
 *
 * Used by both revenue pages and by the listing editor's Earnings tab (`AppEarningsPanel`),
 * which is why the empty copy is overridable: that tab shows a whole app's figures, so
 * "attributed to you" would be the wrong hedge there.
 */
export function RevenueHeadline({
  authorFees,
  goods,
  scoped,
  feesEmptyText,
  goodsEmptyText,
}: {
  authorFees: AuthorFeesShape | undefined;
  goods: GoodsShape;
  scoped: boolean;
  feesEmptyText?: string;
  goodsEmptyText?: string;
}) {
  const { sales, refunded, unavailable: goodsUnavailable } = goods;
  const window = authorFees?.paidWindowDays ?? null;
  const paidTooltip =
    window != null
      ? `Author fees paid to you in the last ${window} days. Pending fees are shown in full.`
      : undefined;

  return (
    <Stack gap="xs" data-testid="revenue-headline">
      <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="sm">
        {!authorFees ? (
          // 🔴 An absent author-fee payload (an older API process) is "could not be read",
          // never zero — no figure renders, and the goods tile beside it still does.
          <StatTile label="Author fees" testId="author-fees-tile">
            <Text c="yellow" size="sm" data-testid="author-fees-unavailable">
              {AUTHOR_FEES_UNAVAILABLE}
            </Text>
          </StatTile>
        ) : feesAreEmpty(authorFees) ? (
          // A MEASURED nothing, worded about what was measured: "attributed to you" is true
          // for an owner and an accepted collaborator alike.
          // An empty WINDOW is not "never earned": paid fees older than it were not read, and
          // the tile's ⓘ says which window.
          <StatTile
            label="Author fees"
            tooltip={
              window != null
                ? `Paid fees are checked for the last ${window} days; pending fees in full.`
                : undefined
            }
            testId="author-fees-tile"
          >
            <Text c="dimmed" size="sm" data-testid="author-fees-empty">
              {feesEmptyText ??
                (scoped
                  ? 'No author fees attributed to you for this app.'
                  : 'No author fees attributed to you on your apps.')}
            </Text>
          </StatTile>
        ) : (
          <>
            <FeeTile
              label={window != null ? `Paid to you · ${window} days` : 'Paid to you'}
              tooltip={paidTooltip}
              bucket={authorFees.settled}
              testId="author-fees-paid"
              color="green"
            />
            <FeeTile
              label="Pending payout"
              tooltip={AUTHOR_FEE_PENDING_TOOLTIP}
              bucket={authorFees.accrued}
              testId="author-fees-pending"
            />
          </>
        )}

        <StatTile
          label="Digital goods sales"
          tooltip={GOODS_TIMING_TOOLTIP}
          testId="goods-share-tile"
        >
          {goodsUnavailable ? (
            // 🔴 FIRST BRANCH, so a flagged bucket can never fall through to the figures
            // and render its zeros as a measurement.
            <Text c="yellow" size="sm" data-testid="goods-unavailable">
              {goodsUnavailableMessage(goodsUnavailable)}
            </Text>
          ) : sales.count === 0 && refunded.count === 0 ? (
            // 🔴 BOTH TERMS. "Nothing sold" is only true when there is also nothing
            // reversed — a good that WAS bought and then reversed makes that sentence
            // false, and the honest render is the figures at zero plus the reversed line.
            //
            // 🔴 AND THE WORDING IS ABOUT WHAT WAS MEASURED, NOT ABOUT THE APP. The
            // aggregate is scoped by `app_owner_user_id`, so "no digital goods sold
            // through this app" is a claim it never made: an accepted COLLABORATOR can
            // reach the per-app revenue page and none of the owner's rows are theirs.
            <Text c="dimmed" size="sm" data-testid="goods-empty">
              {goodsEmptyText ??
                (scoped
                  ? 'No digital goods sales attributed to you for this app yet.'
                  : 'No digital goods sales attributed to you on your apps yet.')}
            </Text>
          ) : (
            // Each figure carries its own testid: the amounts are small integers and
            // `toHaveTextContent` is a SUBSTRING match, so `getByText('7')` cannot say which
            // field it found.
            <>
              <Group gap="xs" align="baseline" wrap="nowrap">
                <BuzzAmount
                  amount={sales.shareBuzz}
                  size="xl"
                  fw={700}
                  c="green"
                  testId="goods-share-buzz"
                />
                <Text size="xs" c="dimmed" data-testid="goods-share-usd">
                  {approxDollars(sales.shareUsdCents, sales.shareBuzz)}
                </Text>
              </Group>
              <Group gap={4} wrap="wrap" data-testid="goods-detail">
                <Text size="xs" c="dimmed">
                  <span data-testid="goods-sales-count">{sales.count.toLocaleString()}</span>{' '}
                  {sales.count === 1 ? 'sale' : 'sales'} · gross
                </Text>
                <BuzzAmount amount={sales.grossBuzz} size="xs" fw={500} testId="goods-gross-buzz" />
                <Text size="xs" c="dimmed" data-testid="goods-gross-usd">
                  {approxDollars(sales.grossUsdCents, sales.grossBuzz)}
                </Text>
              </Group>
            </>
          )}
        </StatTile>
      </SimpleGrid>

      {/* The qualifiers, as short markers whose ⓘ carries the full sentence. 🔴 Neither goods
          marker may render beside an unreadable bucket: both carry figures it did not measure. */}
      {((authorFees && feesHaveBlue(authorFees)) ||
        (!goodsUnavailable && (sales.blueGrossBuzz > 0 || refunded.count > 0))) && (
        <Group gap="xs" wrap="wrap" data-testid="revenue-qualifiers">
          {authorFees && feesHaveBlue(authorFees) && (
            <Marker testId="author-fees-blue-caveat" tooltip={AUTHOR_FEE_BLUE_CAVEAT} blue>
              Fees include Blue Buzz
            </Marker>
          )}
          {!goodsUnavailable && sales.blueGrossBuzz > 0 && (
            <Marker testId="goods-blue-caveat" tooltip={GOODS_BLUE_CAVEAT} blue>
              Sales include Blue Buzz
            </Marker>
          )}
          {!goodsUnavailable && refunded.count > 0 && (
            // Kept VISIBLE, not tooltip-only: an owner whose total dropped should see why.
            // 🔴 NO SHARE FIGURE: a failed clawback leg leaves the row `refunded` while the
            // owner kept some of it, so a share here could be wrong in either direction.
            <Marker testId="goods-reversed-line" tooltip={GOODS_REVERSED_TOOLTIP}>
              {refunded.count.toLocaleString()} reversed
              {refunded.count === 1 ? ' charge' : ' charges'} ({refunded.grossBuzz.toLocaleString()}{' '}
              Buzz) not counted
            </Marker>
          )}
        </Group>
      )}
    </Stack>
  );
}

/** A short qualifier with its full explanation in a tooltip. */
function Marker({
  testId,
  tooltip,
  blue = false,
  children,
}: {
  testId: string;
  tooltip: string;
  blue?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip label={tooltip} position="top" multiline w={280} withinPortal>
      <Badge
        variant="light"
        color={blue ? 'blue' : 'gray'}
        size="sm"
        tt="none"
        fw={500}
        rightSection={<IconInfoCircle size={12} />}
        data-testid={testId}
      >
        {children}
      </Badge>
    </Tooltip>
  );
}

/** One figure on an app card: the value over a lowercase label. */
function CardFigure({
  label,
  testId,
  children,
}: {
  label: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Stack gap={0} align="flex-end" data-testid={testId}>
      {children}
      <Text size="xs" c="dimmed">
        {label}
      </Text>
    </Stack>
  );
}

type AppRevenueRow = {
  appBlockId: string;
  paidBuzz: number | null;
  pendingBuzz: number | null;
  /** Per-type split of each figure, so its icon says blue / yellow / mixed truthfully. */
  paidByType: Record<string, number>;
  pendingByType: Record<string, number>;
  /** `null` = the sales figure is unknown for this app (goods unreadable, or an old API). */
  sales: number | null;
  rank: number;
};

/** ONE row per app. Merged by id: an app can appear in either rail or both. */
function addSplit(into: Record<string, number>, from: Record<string, number>) {
  for (const [type, buzz] of Object.entries(from)) into[type] = (into[type] ?? 0) + buzz;
}

export function combineAppRevenue(
  authorFees: AuthorFeesShape | undefined,
  goods: GoodsShape
): AppRevenueRow[] {
  const goodsKnown = !goods.unavailable && Array.isArray(goods.byApp);
  const rows = new Map<string, AppRevenueRow>();
  const row = (appBlockId: string) => {
    let r = rows.get(appBlockId);
    if (!r) {
      r = {
        appBlockId,
        paidBuzz: authorFees ? 0 : null,
        pendingBuzz: authorFees ? 0 : null,
        paidByType: {},
        pendingByType: {},
        sales: goodsKnown ? 0 : null,
        rank: 0,
      };
      rows.set(appBlockId, r);
    }
    return r;
  };
  for (const a of authorFees?.byApp ?? []) {
    const r = row(a.appBlockId);
    r.paidBuzz = (r.paidBuzz ?? 0) + a.settled.feeBuzz;
    r.pendingBuzz = (r.pendingBuzz ?? 0) + a.accrued.feeBuzz;
    addSplit(r.paidByType, a.settled.byBuzzType);
    addSplit(r.pendingByType, a.accrued.byBuzzType);
    r.rank += a.settled.feeBuzz + a.accrued.feeBuzz;
  }
  if (goodsKnown) {
    for (const g of goods.byApp ?? []) {
      const r = row(g.appBlockId);
      r.sales = (r.sales ?? 0) + g.count;
      r.rank += g.shareBuzz;
    }
  }
  return [...rows.values()].sort(
    (a, b) => b.rank - a.rank || a.appBlockId.localeCompare(b.appBlockId)
  );
}

/** The portfolio list: one compact card per app, linking to that app's revenue page. */
function RevenueAppList({
  authorFees,
  goods,
  apps,
}: {
  authorFees: AuthorFeesShape | undefined;
  goods: GoodsShape;
  apps: AppDisplayMeta[] | undefined;
}) {
  const rows = combineAppRevenue(authorFees, goods);
  if (rows.length === 0) return null;
  const meta = new Map((apps ?? []).map((a) => [a.appBlockId, a] as const));
  const window = authorFees?.paidWindowDays ?? null;
  return (
    <Stack gap="xs" data-testid="revenue-apps">
      <Group gap={6}>
        <Text fw={600} size="sm">
          Your apps
        </Text>
        {window != null && (
          <InfoTip
            label={`Paid figures cover the last ${window} days. Pending and sales are shown in full.`}
          />
        )}
      </Group>
      {rows.map((r) => {
        const m = meta.get(r.appBlockId);
        const testId = `revenue-app-${r.appBlockId}`;
        // 🔴 A TRANSFERRED app: the caller's own earnings from it, on a neutral card — no
        // name, icon or badge (those are the new owner's listing) and no link (its revenue page
        // is no longer theirs). Its figures still count in the totals above.
        const transferred = m?.transferred === true;
        const shown = m && !m.transferred ? m : undefined;
        return (
          <AppRowCard
            key={r.appBlockId}
            name={
              transferred
                ? 'Transferred app'
                : shown?.name ?? appDisplayName({ appBlockId: r.appBlockId })
            }
            iconUrl={shown?.iconUrl}
            status={shown?.status}
            href={transferred ? undefined : `/apps/${r.appBlockId}/revenue`}
            testId={testId}
          >
            <CardFigure label="paid" testId={`${testId}-paid`}>
              {r.paidBuzz == null ? (
                <Unknown />
              ) : (
                <BuzzAmount amount={r.paidBuzz} byBuzzType={r.paidByType} c="green" />
              )}
            </CardFigure>
            <CardFigure label="pending" testId={`${testId}-pending`}>
              {r.pendingBuzz == null ? (
                <Unknown />
              ) : (
                <BuzzAmount amount={r.pendingBuzz} byBuzzType={r.pendingByType} />
              )}
            </CardFigure>
            <CardFigure label="sales" testId={`${testId}-sales`}>
              {r.sales == null ? (
                <Unknown />
              ) : (
                <Text span size="sm" fw={600}>
                  {r.sales.toLocaleString()}
                </Text>
              )}
            </CardFigure>
          </AppRowCard>
        );
      })}
    </Stack>
  );
}

/** A figure that was not measured: a dash, never a 0. */
function Unknown() {
  return (
    <Text
      span
      size="sm"
      fw={600}
      c="dimmed"
      title="Could not be loaded"
      data-testid="figure-unknown"
    >
      —
    </Text>
  );
}

/**
 * The per-app page's short history: ONE row per UTC day, summed across that day's fees, with
 * the part still pending called out. Replaces a table of the last 20 individual fees, where a
 * busy day repeated the same date and app down the whole table.
 */
export function DailyFeeHistory({ authorFees }: { authorFees: AuthorFeesShape | undefined }) {
  // No author fees at all, or none to show: the headline tile already says so.
  if (!authorFees || feesAreEmpty(authorFees)) return null;
  const header = (
    <Group gap={6}>
      <Text fw={600} size="sm">
        Daily
      </Text>
      <InfoTip label={DAILY_HISTORY_TOOLTIP} />
    </Group>
  );
  if (!authorFees.daily) {
    // An older API process sends no `daily`. Say so — an empty list would read as "no fees".
    return (
      <Stack gap="xs">
        {header}
        <Text size="sm" c="dimmed" data-testid="author-fees-daily-unavailable">
          The daily history could not be loaded.
        </Text>
      </Stack>
    );
  }
  return (
    <Stack gap="xs" data-testid="author-fees-daily">
      {header}
      {authorFees.daily.length === 0 ? (
        <Text size="sm" c="dimmed" data-testid="author-fees-daily-empty">
          {authorFees.paidWindowDays != null
            ? `No fees in the last ${authorFees.paidWindowDays} days.`
            : 'No fees in this period.'}
        </Text>
      ) : (
        <Card withBorder radius="md" padding={0}>
          {authorFees.daily.map((d, i) => (
            <Group
              key={d.day}
              justify="space-between"
              wrap="wrap"
              gap="xs"
              px="sm"
              py={8}
              data-testid={`author-fees-day-${d.day}`}
              style={
                i > 0 ? { borderTop: '1px solid var(--mantine-color-default-border)' } : undefined
              }
            >
              <Stack gap={0}>
                <Text size="sm" fw={500}>
                  {dayjs.utc(d.day).format('ddd, MMM D')}
                </Text>
                <Text size="xs" c="dimmed" data-testid={`author-fees-day-${d.day}-count`}>
                  {plural(d.count, 'fee')}
                </Text>
              </Stack>
              <Group gap="xs" wrap="nowrap">
                {d.pendingBuzz > 0 && (
                  <Badge
                    variant="light"
                    color="gray"
                    size="sm"
                    data-testid={`author-fees-day-${d.day}-pending`}
                  >
                    <Group gap={2} wrap="nowrap">
                      {/* The pending part's own split is not carried, so it takes the day's
                          single type, or neutral `mixed` — never a guessed yellow. */}
                      <BuzzAmount amount={d.pendingBuzz} type={dayBuzzType(d)} size="xs" fw={600} />{' '}
                      pending
                    </Group>
                  </Badge>
                )}
                <BuzzAmount
                  amount={d.feeBuzz}
                  byBuzzType={d.byBuzzType}
                  testId={`author-fees-day-${d.day}-buzz`}
                />
              </Group>
            </Group>
          ))}
        </Card>
      )}
    </Stack>
  );
}

/** A day's single Buzz type, or `mixed` when its fees were paid in more than one. */
function dayBuzzType(d: AuthorFeeDayRow): string {
  const types = Object.entries(d.byBuzzType).filter(([, buzz]) => buzz > 0);
  return types.length === 1 ? types[0][0] : 'mixed';
}

/**
 * Whether a `getMyRevenue` payload shows the caller has earned anything: `true` for a
 * recorded author fee (pending or paid) or a digital-goods sale, `false` only when BOTH
 * rails were read and both are empty, and `undefined` when that cannot be told — the
 * payload is a placeholder (`unavailable`), or a rail is unreadable and the other is empty.
 *
 * 🔴 `undefined` IS NOT `false`. The Apps Dashboard opens on Analytics for `false` only; an
 * unmeasured payload keeps the Revenue tab, whose own copy says the figures could not be
 * read, instead of steering the creator away from that notice as if they had earned nothing.
 *
 * Bounded by what the payload carries: `settled` covers only the last `paidWindowDays`
 * when no range is asked for, so earnings paid out before that window, with nothing
 * pending since, read as `false`.
 */
export function revenueHasEarnings(raw: unknown): boolean | undefined {
  const data = raw as RevenueData | undefined;
  if (!data || data.unavailable) return undefined;
  const fees = data.authorFees;
  const goods = data.goods && !data.goods.unavailable ? data.goods : undefined;
  if (fees && (fees.accrued.count > 0 || fees.settled.count > 0)) return true;
  if (goods && goods.sales.count > 0) return true;
  return fees && goods ? false : undefined;
}

/**
 * The unscoped `getMyRevenue` read the Apps Dashboard uses to choose its opening tab.
 *
 * Same input and options as the unscoped `RevenuePanel`, so both share ONE cached query:
 * no extra request when the Revenue tab then mounts. Lives in this file because the
 * wiring guard (`revenue-panel-wiring.test.ts`) pins this module as the only reader of
 * the proc, and the `unavailable` branch above is what keeps this reader honest.
 *
 * `settled` is false while the answer is still on its way, so a caller can hold its
 * render instead of showing one tab and then switching.
 */
export function useMyRevenueHasEarnings({ enabled = true }: { enabled?: boolean } = {}) {
  const { data, error } = trpc.blocks.getMyRevenue.useQuery({}, { enabled });
  return { settled: data !== undefined || !!error, hasEarnings: revenueHasEarnings(data) };
}

/**
 * Publisher earnings for `blocks.getMyRevenue`: the headline figures, then one card per app
 * (portfolio) or the per-day history (one app).
 *
 * Pass `appBlockId` to scope to a single app (the /apps/[appBlockId]/revenue
 * page); omit it entirely for the caller's whole portfolio (/apps/revenue).
 * Both pages render THIS component so the fabricated-zero guard below exists in
 * exactly one place.
 *
 * The guard: `getMyRevenue` returns all-zero buckets both for a publisher who
 * has genuinely earned nothing yet and for a caller the dark `appBlocks` flag
 * never let it query. Only `unavailable` separates them, so presenting the
 * zeroed dashboard for the latter reports fabricated earnings as fact.
 */
export function RevenuePanel({ appBlockId }: { appBlockId?: string }) {
  // `appBlockId === undefined` means "all my apps"; an explicitly-passed empty
  // string means the caller's route param has not resolved yet — don't query.
  const scoped = appBlockId !== undefined;
  const {
    data: rawData,
    isLoading,
    error,
  } = trpc.blocks.getMyRevenue.useQuery(scoped ? { appBlockId } : {}, {
    enabled: !scoped || !!appBlockId,
  });
  const data = rawData as RevenueData | undefined;
  const unavailable = data?.unavailable;

  return (
    <Stack gap="md">
      {isLoading && (
        <Group justify="center" py="xl">
          <Loader />
        </Group>
      )}
      {error && (
        <Text c="red" size="sm">
          Failed to load revenue: {error.message}
        </Text>
      )}

      {unavailable && (
        <Alert
          variant="light"
          color="yellow"
          icon={<IconInfoCircle size={16} />}
          title="Revenue unavailable"
        >
          <Text size="sm">{unavailableMessage(unavailable)}</Text>
        </Alert>
      )}

      {data && !unavailable && (
        <>
          <Group justify="flex-end">
            <HowPayoutsWork />
          </Group>
          {/*
            `?? GOODS_ABSENT` rather than `data.goods` alone: the type says this key is
            required, but `data` is an `as`-cast of a wire payload, and SSR and the API
            are separate deployments here — so an older API process can answer this
            bundle during a rollout and omit it. Destructuring it unchecked threw and
            took the whole page down. The fallback is the UNREADABLE shape, not zeros.
          */}
          <RevenueHeadline
            authorFees={data.authorFees}
            goods={data.goods ?? GOODS_ABSENT}
            scoped={scoped}
          />
          {scoped ? (
            <DailyFeeHistory authorFees={data.authorFees} />
          ) : (
            <RevenueAppList
              authorFees={data.authorFees}
              goods={data.goods ?? GOODS_ABSENT}
              apps={data.apps}
            />
          )}
        </>
      )}
    </Stack>
  );
}
