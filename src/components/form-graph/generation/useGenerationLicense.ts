import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { useOptionalCivitaiSessionContext } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import type { GenerationStore } from '~/components/form-graph/generation/store';
import {
  getGenerationLicenseTerms,
  hasAcceptedGenerationLicense,
  type GenerationLicenseTerms,
} from '~/shared/constants/generation-license.constants';
import { legacyEcosystemsOf } from '~/shared/generation/gates';
import { trpcVanilla } from '~/utils/trpc';

const settingsKey = ['generation-license', 'settings'] as const;

/** `useGenerationLicenseFor`, reading the base model from a form-graph store. */
export function useGenerationLicense(store: GenerationStore): GenerationLicenseState {
  const baseModel = useSyncExternalStore(
    (cb) => store.subscribe(cb),
    () => (store.getSnapshot().state as { baseModel?: string }).baseModel,
    () => undefined
  );
  return useGenerationLicenseFor(baseModel);
}

type GenerationLicenseState = {
  terms?: GenerationLicenseTerms;
  blocked: boolean;
  accept: () => void;
  accepting: boolean;
};

/**
 * The licence the base model requires, and whether this user has accepted it. The server refuses
 * the submit either way; this only lets the generator ask first instead of failing.
 *
 * Plain React Query over the vanilla client, and the optional session, so it works where neither a
 * tRPC provider nor a session is mounted (FormFooter's component tests). Without terms, it fetches
 * nothing.
 */
export function useGenerationLicenseFor(baseModel: string | undefined): GenerationLicenseState {
  const terms = getGenerationLicenseTerms(baseModel);
  const signedIn = useOptionalCivitaiSessionContext()?.type === 'authed';
  const queryClient = useQueryClient();
  const { data: settings, isLoading } = useQuery({
    queryKey: settingsKey,
    queryFn: () => trpcVanilla.user.getSettings.query(),
    enabled: !!terms && signedIn,
  });
  const mutation = useMutation({
    // Sent as its ecosystem key, which earlier releases' servers read.
    mutationFn: (baseModel: string) =>
      trpcVanilla.orchestrator.acceptGenerationLicense.mutate({
        ecosystem: legacyEcosystemsOf([baseModel])[0] ?? baseModel,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsKey }),
  });

  const accepted =
    !!terms && hasAcceptedGenerationLicense(settings?.generationLicenseAcceptances, terms);
  return {
    terms,
    // Signed out, the sign-in gate comes first; while settings load, wait rather than flash the notice.
    blocked: !!terms && signedIn && !isLoading && !accepted,
    accept: () => {
      if (baseModel) mutation.mutate(baseModel);
    },
    accepting: mutation.isPending,
  };
}
