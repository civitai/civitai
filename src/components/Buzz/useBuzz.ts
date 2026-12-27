import { useCallback, useMemo } from 'react';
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

export function useQueryBuzz(buzzTypes?: BuzzSpendType[]) {
  const defaultTypes = useAvailableBuzz(buzzTypes);
  const currentUser = useCurrentUser();
  const { data: initialData, isLoading } = trpc.buzz.getBuzzAccount.useQuery(undefined, {
    enabled: !!currentUser,
  });
  const data = useMemo(() => {
    if (!initialData) return { accounts: [], total: 0, nsfwTotal: 0 };
    let total = 0;
    let nsfwTotal = 0;
    const accountTypes = buzzTypes ?? defaultTypes;
    const accounts = accountTypes
      .map((type) => {
        const config = BuzzTypes.getConfig(type);
        if (!config || config.type !== 'spend') return null;
        const balance = initialData[type];
        total += balance;
        if (config.nsfw) nsfwTotal += balance;
        return { ...config, balance, type };
      })
      .filter(isDefined);

    return { accounts, total, nsfwTotal };
  }, [initialData, buzzTypes, defaultTypes]);

  return { data, isLoading };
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
