import { getQueryKey } from '@trpc/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  BUZZ_BALANCE_STORAGE_KEY,
  readReusableBuzzBalance,
} from '~/components/Buzz/buzz-balance-reuse';
import { useBuzzTransaction } from '~/components/Buzz/buzz.utils';
import { useQueryBuzz } from '~/components/Buzz/useBuzz';
import { useDialogStore } from '~/components/Dialog/dialogStore';
import { refreshAfterReconnect } from '~/components/Signals/reconnect-refresh';
import { queryClient, trpc } from '~/utils/trpc';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';

// Flag `buzzBalanceReuse`: a new load or tab reuses the viewer's balance stored at most 2 minutes
// ago instead of calling `buzz.getBuzzAccount`; a reconnect and the first spend still refetch.
// The fakes are the network (the tRPC wire) and the browser's real localStorage.

const viewer = { id: 990000101, username: 'buzzer' };
const otherUserId = 990000102;
const SERVER_YELLOW = 777;
const STORED_YELLOW = 4321;
const ACCOUNT_KEY = getQueryKey(trpc.buzz.getBuzzAccount, undefined, 'query');

let wire: ReturnType<typeof installTrpcWire> | undefined;
let utils: ReturnType<typeof trpc.useUtils> | undefined;
const shown: string[] = [];

beforeEach(() => {
  localStorage.clear();
  shown.length = 0;
});
afterEach(() => {
  wire?.restore();
  localStorage.clear();
});

function store(userId: number, yellow: number, ageMs: number, blue = 0) {
  localStorage.setItem(
    BUZZ_BALANCE_STORAGE_KEY,
    JSON.stringify({ userId, at: Date.now() - ageMs, balance: { yellow, green: 0, blue } })
  );
}

function stored() {
  const raw = localStorage.getItem(BUZZ_BALANCE_STORAGE_KEY);
  return raw
    ? (JSON.parse(raw) as { userId: number; at: number; balance: { yellow: number; blue: number } })
    : null;
}

function Balance({ onSpend, spend }: { onSpend?: () => void; spend?: boolean }) {
  utils = trpc.useUtils();
  const {
    data: { total },
    isLoading,
  } = useQueryBuzz(undefined, { spend });
  const { conditionalPerformTransaction } = useBuzzTransaction();
  const text = isLoading ? 'loading' : String(total);
  shown.push(text);
  return (
    <div>
      <span data-testid="balance">{text}</span>
      {onSpend && (
        <button type="button" onClick={() => conditionalPerformTransaction(100, onSpend)}>
          spend
        </button>
      )}
    </div>
  );
}

function mount(
  buzzBalanceReuse: boolean,
  onSpend?: () => void,
  opts: { spend?: boolean; account?: () => unknown } = {}
) {
  wire = installTrpcWire({
    'buzz.getBuzzAccount': opts.account ?? (() => ({ yellow: SERVER_YELLOW, green: 0, blue: 0 })),
  });
  renderWithTrpcWire(<Balance onSpend={onSpend} spend={opts.spend} />, {
    viewer,
    flags: { buzz: true, canBuyBuzz: true, buzzBalanceReuse },
  });
  return wire;
}

const balance = () => page.getByTestId('balance');
const balanceCalls = () => wire?.callsTo('buzz.getBuzzAccount').length;

describe('buzzBalanceReuse', () => {
  test('on: a balance stored 30 s ago for this user is shown with no getBuzzAccount request', async () => {
    store(viewer.id, STORED_YELLOW, 30_000);
    mount(true);
    await expect.element(balance()).toHaveTextContent('4321');
    expect(balanceCalls()).toBe(0);
  });

  // #13007: a credit from a hosted checkout can land while no tab listens to signals.
  test.each(['/payment/success?cid=abc', '/purchase/buzz', '/user/membership'])(
    'on: a fresh stored balance is not reused on the payment-return page %s; the server is asked',
    async (path) => {
      const original = window.location.pathname + window.location.search;
      window.history.replaceState(null, '', path);
      try {
        store(viewer.id, STORED_YELLOW, 30_000);
        mount(true);
        await expect.element(balance()).toHaveTextContent('777');
        expect(balanceCalls()).toBe(1);
        expect(shown).not.toContain('4321');
      } finally {
        window.history.replaceState(null, '', original);
      }
    }
  );

  test('on: a balance stored 121 s ago is not reused; the server answer is shown and stored', async () => {
    store(viewer.id, STORED_YELLOW, 121_000);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    mount(true);
    await expect.element(balance()).toHaveTextContent('777');
    expect(balanceCalls()).toBe(1);
    // Two readers are mounted (the balance and the spend gate); the answer is written once.
    await expect.poll(() => stored()?.balance.yellow).toBe(777);
    expect(setItem.mock.calls.filter(([key]) => key === BUZZ_BALANCE_STORAGE_KEY)).toHaveLength(1);
    setItem.mockRestore();
    expect(shown).not.toContain('4321');
    expect(stored()).toMatchObject({ userId: viewer.id, balance: { yellow: 777 } });
  });

  test("on: another user's stored balance is never shown and is replaced by this user's", async () => {
    store(otherUserId, STORED_YELLOW, 30_000);
    mount(true);
    await expect.element(balance()).toHaveTextContent('777');
    expect(balanceCalls()).toBe(1);
    expect(shown).not.toContain('4321');
    expect(stored()).toMatchObject({ userId: viewer.id, balance: { yellow: 777 } });
  });

  test('on: a signal reconnect refetches a reused balance and stores the answer', async () => {
    store(viewer.id, STORED_YELLOW, 30_000);
    mount(true);
    await expect.element(balance()).toHaveTextContent('4321');
    expect(balanceCalls()).toBe(0);

    const seededAt = stored()!.at;
    refreshAfterReconnect(utils!, { longDisconnect: false, runWhenVisible: (fn) => fn() });
    await expect.element(balance()).toHaveTextContent('777');
    expect(balanceCalls()).toBe(1);
    expect(stored()).toMatchObject({ userId: viewer.id, balance: { yellow: 777 } });
    // A server answer is what makes the copy younger.
    expect(stored()!.at).toBeGreaterThan(seededAt);
  });

  test('on: a signal for one account type rewrites the stored values but never makes the copy younger', async () => {
    // Blue was last confirmed by the server 110 s ago; the push below carries only yellow.
    store(viewer.id, STORED_YELLOW, 110_000, 50);
    const confirmedAt = stored()!.at;
    mount(true);
    await expect.element(balance()).toHaveTextContent('4321');

    // What `useBuzzSignalUpdate` does with a BuzzUpdate push for the yellow account.
    utils!.buzz.getBuzzAccount.setData(undefined, (old) => old && { ...old, yellow: 5000 });
    await expect.poll(() => stored()?.balance.yellow).toBe(5000);
    expect(stored()).toMatchObject({ at: confirmedAt, balance: { yellow: 5000, blue: 50 } });
    expect(balanceCalls()).toBe(0);
    // So 120 s after the server last confirmed blue, no tab reuses the copy, push or not.
    expect(readReusableBuzzBalance(localStorage, viewer.id, confirmedAt + 120_001)).toBeUndefined();
    expect(readReusableBuzzBalance(localStorage, viewer.id, confirmedAt + 119_000)).toMatchObject({
      balance: { yellow: 5000, blue: 50 },
    });
  });

  test('on: the first spend refetches a reused balance and gates on the answer; the next does not', async () => {
    store(viewer.id, STORED_YELLOW, 30_000);
    const onSpend = vi.fn();
    mount(true, onSpend);
    await expect.element(balance()).toHaveTextContent('4321');
    expect(balanceCalls()).toBe(0);

    await page.getByRole('button', { name: 'spend' }).click();
    await expect.poll(() => onSpend.mock.calls.length).toBe(1);
    expect(balanceCalls()).toBe(1);
    await expect.element(balance()).toHaveTextContent('777');

    await page.getByRole('button', { name: 'spend' }).click();
    await expect.poll(() => onSpend.mock.calls.length).toBe(2);
    expect(balanceCalls()).toBe(1);
  });

  test('on: a failed refetch leaves the balance reused, so the next spend refetches it', async () => {
    // No retry, so the test waits on the failure itself rather than on the app's retry delay.
    queryClient.setQueryDefaults(ACCOUNT_KEY, { retry: false });
    try {
      store(viewer.id, STORED_YELLOW, 30_000);
      const onSpend = vi.fn();
      let failing = true;
      mount(true, onSpend, {
        spend: true,
        account: () => {
          if (failing) throw new Error('down');
          return { yellow: SERVER_YELLOW, green: 0, blue: 0 };
        },
      });
      // The spend reader's mount refetch has failed and settled before the click.
      await expect
        .poll(() => queryClient.getQueryState(ACCOUNT_KEY))
        .toMatchObject({ status: 'error', fetchStatus: 'idle', fetchFailureCount: 1 });
      expect(balanceCalls()).toBe(1);
      await expect.element(balance()).toHaveTextContent('4321');

      failing = false;
      await page.getByRole('button', { name: 'spend' }).click();
      await expect.poll(() => onSpend.mock.calls.length).toBe(1);
      expect(balanceCalls()).toBe(2);
      await expect.element(balance()).toHaveTextContent('777');
    } finally {
      queryClient.setQueryDefaults(ACCOUNT_KEY, {});
    }
  });

  test('on: a spend clicked while the mount refetch is in flight waits for it and gates on the answer', async () => {
    // Reused 50 is under the 100 the spend costs; the server has 777.
    store(viewer.id, 50, 30_000);
    const onSpend = vi.fn();
    let release!: () => void;
    const answered = new Promise<void>((resolve) => (release = resolve));
    mount(true, onSpend, {
      spend: true,
      account: async () => {
        await answered;
        return { yellow: SERVER_YELLOW, green: 0, blue: 0 };
      },
    });
    await expect.poll(() => balanceCalls()).toBe(1);

    await page.getByRole('button', { name: 'spend' }).click();
    // Not gated on the reused 50: nothing ran, and no buy-Buzz prompt opened.
    expect(onSpend).not.toHaveBeenCalled();
    expect(useDialogStore.getState().dialogs).toHaveLength(0);

    release();
    await expect.poll(() => onSpend.mock.calls.length).toBe(1);
    // It joined the refetch in flight rather than sending its own.
    expect(balanceCalls()).toBe(1);
    expect(useDialogStore.getState().dialogs).toHaveLength(0);
  });

  test('off: a fresh stored balance is ignored; the balance is fetched as before and not stored', async () => {
    store(viewer.id, STORED_YELLOW, 30_000);
    const onSpend = vi.fn();
    mount(false, onSpend);
    await expect.element(balance()).toHaveTextContent('777');
    expect(balanceCalls()).toBe(1);
    expect(shown).not.toContain('4321');
    expect(stored()).toMatchObject({ userId: viewer.id, balance: { yellow: STORED_YELLOW } });

    // A spend gates on the cached balance at once, with no request.
    await page.getByRole('button', { name: 'spend' }).click();
    expect(onSpend).toHaveBeenCalledTimes(1);
    expect(balanceCalls()).toBe(1);
  });
});

// Which stored entries a load may reuse. A wrong yes shows a balance the server never confirmed in
// the last 2 minutes (or another user's); `now` is a literal so the boundary is exact.
describe('readReusableBuzzBalance', () => {
  const AT = 1_700_000_000_000;
  const raw = () => localStorage.getItem(BUZZ_BALANCE_STORAGE_KEY);
  const put = (entry: unknown) =>
    localStorage.setItem(BUZZ_BALANCE_STORAGE_KEY, JSON.stringify(entry));
  const read = (now: number) => readReusableBuzzBalance(localStorage, viewer.id, now);

  test('a copy exactly 120 000 ms old is reused; at 120 001 ms it is not', () => {
    put({ userId: viewer.id, at: AT, balance: { yellow: 5, blue: 7 } });
    expect(read(AT + 120_000)).toEqual({ at: AT, balance: { yellow: 5, blue: 7 } });
    expect(read(AT + 120_001)).toBeUndefined();
  });

  test('a copy stamped in the future (another clock, or tampered) is not reused', () => {
    put({ userId: viewer.id, at: AT + 1, balance: { yellow: 5 } });
    expect(read(AT)).toBeUndefined();
    put({ userId: viewer.id, at: AT + 60_000, balance: { yellow: 5 } });
    expect(read(AT)).toBeUndefined();
  });

  test("another user's copy is not reused and is removed", () => {
    put({ userId: otherUserId, at: AT, balance: { yellow: 5 } });
    expect(read(AT + 1_000)).toBeUndefined();
    expect(raw()).toBeNull();
  });

  // JSON has no NaN: `JSON.stringify(NaN)` stores null, so the null cases are what a NaN becomes.
  // An out-of-range literal such as 1e999 does parse, to Infinity: the raw-string table covers it.
  test.each([
    ['a string balance value', { yellow: '5' }],
    ['a null (NaN once stored) balance value', { yellow: null }],
    ['one bad value among good ones', { yellow: 5, blue: 'NaN' }],
    ['a balance that is a string', '5'],
    ['a balance that is a number', 5],
    ['a balance that is null', null],
    ['no balance', undefined],
  ])('%s is not reused and the entry is removed', (_name, balance) => {
    put({ userId: viewer.id, at: AT, balance });
    expect(read(AT + 1_000)).toBeUndefined();
    expect(raw()).toBeNull();
  });

  test.each([
    ['malformed JSON', '{"userId":990000101,"at":'],
    ['a JSON string', '"buzz"'],
    ['a non-numeric stamp', `{"userId":990000101,"at":"${AT}","balance":{"yellow":5}}`],
    ['a string user id', `{"userId":"990000101","at":${AT},"balance":{"yellow":5}}`],
    [
      'an out-of-range balance value (Infinity once parsed)',
      `{"userId":990000101,"at":${AT},"balance":{"yellow":1e999}}`,
    ],
  ])('%s is not reused and the entry is removed', (_name, stored) => {
    localStorage.setItem(BUZZ_BALANCE_STORAGE_KEY, stored);
    expect(read(AT + 1_000)).toBeUndefined();
    expect(raw()).toBeNull();
  });
});
