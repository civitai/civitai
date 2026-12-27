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
import { trpc } from '~/utils/trpc';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';

// Flag `buzzBalanceReuse`: a new load or tab reuses the viewer's balance stored at most 2 minutes
// ago instead of calling `buzz.getBuzzAccount`; a reconnect and the first spend still refetch.
// The fakes are the network (the tRPC wire) and the browser's real localStorage.

const viewer = { id: 990000101, username: 'buzzer' };
const otherUserId = 990000102;
const SERVER_YELLOW = 777;
const STORED_YELLOW = 4321;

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
    // The spend reader's mount refetch fails (first try and its one retry).
    await expect.poll(() => balanceCalls(), { timeout: 10_000 }).toBe(2);
    await expect.element(balance()).toHaveTextContent('4321');

    failing = false;
    await page.getByRole('button', { name: 'spend' }).click();
    await expect.poll(() => onSpend.mock.calls.length).toBe(1);
    expect(balanceCalls()).toBe(3);
    await expect.element(balance()).toHaveTextContent('777');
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
