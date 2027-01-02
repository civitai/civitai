import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  getBuzzBalanceStorage,
  isPaymentReturnPath,
  readReusableBuzzBalance,
  writeBuzzBalance,
} from '~/components/Buzz/buzz-balance-reuse';
import type { RouterOutput } from '~/types/router';
import { useSignalConnection } from '~/components/Signals/SignalsProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { SignalMessages } from '~/server/common/enums';
import type { BuzzAccountType, BuzzSpendType } from '~/shared/constants/buzz.constants';
import { BuzzTypes } from '~/shared/constants/buzz.constants';
import type { BuzzUpdateSignalSchema } from '~/server/schema/signals.schema';
import { trpc } from '~/utils/trpc';
import { isDefined } from '~/utils/type-guards';
import type { GetTransactionsReportSchema } from '~/server/schema/buzz.schema';
import { getBuzzTypeDistribution } from '~/utils/buzz';
import { useAvailableBuzz } from './useAvailableBuzz';

type BuzzAccountData = RouterOutput['buzz']['getBuzzAccount'];

/**
 * `getBuzzAccount` queries whose data was seeded from storage and has not been replaced by a server
 * answer since. Only a server answer ends it (the cache subscriber below): starting a refetch does
 * not, and a failed one leaves the balance reused.
 */
const seededBuzzAccountQueries = new WeakSet<object>();

/**
 * When each `getBuzzAccount` query's data was last confirmed WHOLE: by a server answer, or the stored
 * time of the copy it was seeded from. A signal updates one account type, so it never moves this.
 */
const serverConfirmedAt = new WeakMap<object, number>();

function findBuzzAccountQuery(queryClient: QueryClient) {
  return queryClient.getQueryCache().find({ queryKey: [['buzz', 'getBuzzAccount']], exact: false });
}

function isBuzzAccountKey(queryKey: readonly unknown[]) {
  const path = queryKey[0];
  return Array.isArray(path) && path[0] === 'buzz' && path[1] === 'getBuzzAccount';
}

/**
 * The one `buzz.getBuzzAccount` read every balance reader goes through.
 *
 * Flag `buzzBalanceReuse` on: before the query may run, a balance this browser stored for the same
 * user at most 2 minutes ago (`buzz-balance-reuse.ts`) is put in the cache, and no request is sent;
 * never on a payment-return route (`isPaymentReturnPath`), where a credit may have landed unheard.
 * Seeding waits for the first effect, so the hydrating render matches the server's (which has no
 * balance). Every server answer and signal update is written back, stamped with the time the whole
 * balance was last confirmed by the server (`serverConfirmedAt`): a signal changes one account type,
 * so it rewrites the values but never makes the copy younger. Signals keep the copy live as
 * they keep a fetched one; a signal reconnect invalidates it (`refreshAfterReconnect`) and the first
 * spend refetches it (`useBuzzTransaction`).
 *
 * Flag off: exactly the plain query, enabled when signed in.
 */
export function useBuzzAccountQuery({ enabled = true }: { enabled?: boolean } = {}) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const queryUtils = trpc.useUtils();
  const queryClient = useQueryClient();
  const userId = currentUser?.id;
  const reuse = !!features.buzzBalanceReuse && userId !== undefined;
  const [seedChecked, setSeedChecked] = useState(!reuse);

  useEffect(() => {
    if (seedChecked) return;
    if (
      reuse &&
      userId !== undefined &&
      !isPaymentReturnPath(window.location.pathname) &&
      queryUtils.buzz.getBuzzAccount.getData() === undefined
    ) {
      const stored = readReusableBuzzBalance(getBuzzBalanceStorage(), userId, Date.now());
      if (stored) {
        queryUtils.buzz.getBuzzAccount.setData(undefined, stored.balance as BuzzAccountData, {
          updatedAt: stored.at,
        });
        const query = findBuzzAccountQuery(queryClient);
        if (query) {
          seededBuzzAccountQueries.add(query);
          serverConfirmedAt.set(query, stored.at);
        }
      }
    }
    setSeedChecked(true);
  }, [seedChecked, reuse, userId, queryUtils, queryClient]);

  const wanted = enabled && !!currentUser;
  const query = trpc.buzz.getBuzzAccount.useQuery(undefined, { enabled: wanted && seedChecked });

  useEffect(() => {
    if (!reuse || userId === undefined) return;
    // The cache event says whether an update was a server answer (`manual` unset) or a `setData`.
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      if (!isBuzzAccountKey(event.query.queryKey)) return;
      const { state } = event.query;
      if (!event.action.manual) {
        serverConfirmedAt.set(event.query, state.dataUpdatedAt);
        seededBuzzAccountQueries.delete(event.query);
      }
      const at = serverConfirmedAt.get(event.query);
      if (at === undefined || !state.data) return;
      writeBuzzBalance(getBuzzBalanceStorage(), userId, state.data as Record<string, number>, at);
    });
  }, [reuse, userId, queryClient]);

  return {
    data: query.data,
    isFetching: query.isFetching,
    isError: query.isError,
    isLoading: query.isLoading || (wanted && !seedChecked),
  };
}

/** Whether the cached balance is still the copy seeded from storage (no server answer since). */
function isReusedBuzzBalance(queryClient: QueryClient) {
  const query = findBuzzAccountQuery(queryClient);
  return !!query && seededBuzzAccountQueries.has(query);
}

/**
 * With `buzzBalanceReuse` on and `active`, refetches a reused balance when the caller mounts (joining
 * a fetch already in flight); `true` while the balance is reused and a fetch is in flight, so a gate
 * reading it waits for the answer.
 */
function useRefetchReusedBuzzBalance(active: boolean, isFetching: boolean) {
  const features = useFeatureFlags();
  const queryUtils = trpc.useUtils();
  const queryClient = useQueryClient();
  const on = active && !!features.buzzBalanceReuse;
  useEffect(() => {
    if (!on || !isReusedBuzzBalance(queryClient)) return;
    queryUtils.buzz.getBuzzAccount.fetch(undefined, { staleTime: 0 }).catch(() => undefined);
  }, [on, queryUtils, queryClient]);
  return on && isFetching && isReusedBuzzBalance(queryClient);
}

/** The spend accounts of `accountTypes` with their balances, and their totals. */
export function summarizeBuzzAccounts(
  raw: Partial<Record<BuzzSpendType, number>> | undefined,
  accountTypes: BuzzSpendType[]
) {
  if (!raw) return { accounts: [], total: 0, nsfwTotal: 0 };
  let total = 0;
  let nsfwTotal = 0;
  const accounts = accountTypes
    .map((type) => {
      const config = BuzzTypes.getConfig(type);
      if (!config || config.type !== 'spend') return null;
      const balance = raw[type] as number;
      total += balance;
      if (config.nsfw) nsfwTotal += balance;
      return { ...config, balance, type };
    })
    .filter(isDefined);

  return { accounts, total, nsfwTotal };
}

/**
 * @param opts.spend - The caller gates a spend on the balance itself (disables a submit, caps an
 *   amount) rather than through `conditionalPerformTransaction`: with `buzzBalanceReuse` on, a
 *   balance reused from storage is refetched when it mounts.
 */
export function useQueryBuzz(buzzTypes?: BuzzSpendType[], opts?: { spend?: boolean }) {
  const defaultTypes = useAvailableBuzz(buzzTypes);
  const { data: initialData, isLoading, isFetching } = useBuzzAccountQuery();
  const refetching = useRefetchReusedBuzzBalance(
    !!opts?.spend && initialData !== undefined,
    isFetching
  );
  const data = useMemo(
    () => summarizeBuzzAccounts(initialData, buzzTypes ?? defaultTypes),
    [initialData, buzzTypes, defaultTypes]
  );

  return { data, isLoading: isLoading || refetching };
}

/**
 * For a spend gate, with `buzzBalanceReuse` on: while the balance is still the reused copy, or a
 * fetch of it is in flight, a promise of the server's total (joining that fetch, else starting one).
 * A failed fetch leaves the balance reused, so the next spend fetches again. Otherwise `undefined`,
 * synchronously: the gate reads the cached total as before.
 */
export function useSpendBalance(accountTypes: BuzzSpendType[]) {
  const features = useFeatureFlags();
  const queryUtils = trpc.useUtils();
  const queryClient = useQueryClient();
  return useCallback((): Promise<number> | undefined => {
    if (!features.buzzBalanceReuse) return undefined;
    const query = findBuzzAccountQuery(queryClient);
    const fetching = query?.state.fetchStatus === 'fetching';
    if (!isReusedBuzzBalance(queryClient) && !fetching) return undefined;
    return queryUtils.buzz.getBuzzAccount
      .fetch(undefined, { staleTime: 0 })
      .then((fresh) => summarizeBuzzAccounts(fresh, accountTypes).total);
  }, [features.buzzBalanceReuse, queryUtils, queryClient, accountTypes]);
}

/**
 * The signal's balance, not old + delta: the tip mutation also refetches the account, and when that
 * refetch lands first the delta is already in `old`.
 */
export function applyBuzzUpdate<T extends Partial<Record<BuzzSpendType, number>>>(
  old: T | undefined,
  type: BuzzSpendType,
  updated: Pick<BuzzUpdateSignalSchema, 'balance'>
): T | undefined {
  if (!old) return undefined;
  return { ...old, [type]: updated.balance };
}

export const useBuzzSignalUpdate = () => {
  const queryUtils = trpc.useUtils();
  const currentUser = useCurrentUser();

  const onBalanceUpdate = useCallback(
    (updated: BuzzUpdateSignalSchema) => {
      if (!currentUser) return;
      const type = BuzzTypes.toClientType(updated.accountType) as BuzzSpendType;
      queryUtils.buzz.getBuzzAccount.setData(undefined, (old) =>
        applyBuzzUpdate(old, type, updated)
      );
    },
    [queryUtils, currentUser]
  );

  useSignalConnection(SignalMessages.BuzzUpdate, onBalanceUpdate);
};

export const useUserMultipliers = () => {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const {
    data = {
      purchasesMultiplier: 1,
      rewardsMultiplier: 1,
      baseRewardsMultiplier: 1,
      globalRewardsBonus: 1,
      rewardsBonusEvent: null,
      rewardsIneligible: false,
    },
    isLoading,
  } = trpc.buzz.getUserMultipliers.useQuery(undefined, {
    enabled: !!currentUser && !!features.buzz,
  });

  return {
    multipliersLoading: isLoading,
    multipliers: data,
  };
};

/**
 * The site-wide rewards bonus (`buzz.getRewardsBonus`): the same for every viewer and served from
 * the shared edge cache. Use this where only the bonus is read — anything mounted on every page —
 * and `useUserMultipliers` only where the caller's own multipliers matter.
 */
export const useRewardsBonus = () => {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const { data = { globalRewardsBonus: 1, rewardsBonusEvent: null }, isLoading } =
    trpc.buzz.getRewardsBonus.useQuery(undefined, {
      enabled: !!currentUser && !!features.buzz,
    });

  return { rewardsBonusLoading: isLoading, rewardsBonus: data };
};

export const useBuzzTransactions = (
  accountId?: number,
  accountType?: BuzzAccountType,
  filters?: {
    limit: number;
  }
) => {
  const features = useFeatureFlags();
  const { data: { transactions = [] } = {}, isLoading } = trpc.buzz.getAccountTransactions.useQuery(
    {
      limit: filters?.limit ?? 200,
      accountId: accountId as number,
      accountType,
    },
    { enabled: !!accountId && !!features.buzz }
  );

  return {
    transactions: transactions ?? [],
    isLoading: accountId ? isLoading : false,
  };
};

export const useTransactionsReport = (
  filters: GetTransactionsReportSchema = {
    window: 'hour',
    accountType: 'yellow',
  },
  opts: { enabled: boolean }
) => {
  const {
    data: report = [],
    isLoading,
    ...rest
  } = trpc.buzz.getTransactionsReport.useQuery({ ...(filters ?? {}) }, { enabled: opts.enabled });

  return {
    report: report ?? [],
    isLoading: opts.enabled ? isLoading : false,
    ...rest,
  };
};

export const useMainBuzzAccountType = (
  accountTypes: BuzzSpendType[],
  cost: number
): BuzzSpendType | undefined => {
  const {
    data: { accounts },
  } = useQueryBuzz(accountTypes);

  const buzzTypeDistribution = getBuzzTypeDistribution({
    accounts,
    buzzAmount: cost,
  });
  const baseType = accounts[0]?.type;

  const mainBuzzAccountType = Object.entries(buzzTypeDistribution.amt).reduce(
    (max, [key, amount]) =>
      amount > (buzzTypeDistribution.amt[max as BuzzSpendType] || 0) ? key : max,
    Object.keys(buzzTypeDistribution.amt)[0] || baseType
  ) as BuzzSpendType;

  return mainBuzzAccountType;
};
