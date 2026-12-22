/**
 * WhatIf (cost estimation) for the form-graph lane — the counterpart of
 * generation_v2's `WhatIfProvider` + `useWhatIfFromGraph`, on the form-graph
 * store. Prompt changes do NOT trigger re-fetches (per-key fingerprints
 * project each value to the slice that affects cost), and content fields are
 * validated with placeholders so an empty prompt doesn't block estimation.
 */

import { isEqual, omit } from 'lodash-es';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type ReactNode,
} from 'react';
import { usePreBoostWhatIf } from '~/components/generation_v2/hooks/usePreBoost';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useImagesUploadingOrVerifying } from '~/components/Generation/Input/SourceImageUploadMultiple';
import { useDisabledGates } from '~/components/generation_v2/gate-block';
import { useResourceDataContext } from '~/components/generation_v2/inputs/ResourceDataProvider';
import { QuotedResourceUseContext } from '~/components/generation_v2/inputs/file-pick';
import { filterSnapshotForSubmit } from '~/components/generation_v2/utils';
import type { GenerationCtx } from '~/shared/generation/context';
import { workflowConfigByKey } from '~/shared/generation/config/workflows';
import { applyWhatIfFingerprints } from '~/shared/generation/whatif-fingerprints';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { reconcileSelectors } from '~/shared/form-graph/generation/reconcile';
import { defaultWorkflowCost } from '~/shared/orchestrator/workflow-data';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useTipStore } from '~/store/tip.store';
import type { SelectedResources } from '~/components/Generate/paid-access-gate';
import { generationTipRates, hasTipEligibleSelection } from './creator-tip';
import type { GenerationStore } from './store';

const fieldLabel = (key: string) =>
  key
    .slice(key.lastIndexOf('.') + 1)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());

/**
 * The first blocking message, in field declaration order, named by its field.
 * Only the required-content fields render their own error, and a schema message
 * ("Invalid option") does not say which control to go and fix — which for a
 * field inside a collapsed section leaves nowhere to look.
 */
export function getMissingFieldMessage(
  errors: Record<string, { message?: string }> | null
): string | null {
  return getMissingField(errors)?.message ?? null;
}

/** The first field holding back the estimate: its key, so the footer can point at it, and why. */
export function getMissingField(
  errors: Record<string, { message?: string }> | null
): { key: string; message: string } | null {
  if (!errors) return null;
  const entries = Object.entries(errors);
  for (const [key, error] of entries) {
    if (!error.message) continue;
    const label = fieldLabel(key);
    const message = error.message.toLowerCase().includes(label.toLowerCase())
      ? error.message
      : `${label}: ${error.message}`;
    return { key, message };
  }
  const first = entries[0];
  return first ? { key: first[0], message: `${fieldLabel(first[0])} is invalid.` } : null;
}

/** Fields whose content never affects cost — placeholdered for estimation. */
const CONTENT_PLACEHOLDERS = {
  prompt: 'cost estimation',
  musicDescription: 'cost estimation',
  lyrics: 'cost estimation',
};
const CONTENT_KEYS = ['prompt', 'negativePrompt', 'musicDescription', 'lyrics', 'styleReferences'];

/**
 * The estimation parse, re-run when a cost-relevant slice of the store changes. `revision`
 * bumps with each such change.
 */
export function useEstimationParse(store: GenerationStore, ext: GenerationCtx) {
  // Re-render only when a cost-relevant slice of state changes
  const [revision, incrementRevision] = useReducer((r: number) => r + 1, 0);
  const prevRelevantRef = useRef<Record<string, unknown> | null>(null);

  useEffect(() => {
    const buildRelevant = () =>
      omit(
        applyWhatIfFingerprints(store.getSnapshot().state as Record<string, unknown>),
        store.getComputedKeys()
      );
    prevRelevantRef.current = buildRelevant();
    // Children's mount effects (remix, deep link, model write-back) write the store before this
    // subscribes, so the first render may have parsed state that is already stale.
    incrementRevision();
    return store.subscribe(() => {
      const relevant = buildRelevant();
      if (!isEqual(relevant, prevRelevantRef.current)) {
        prevRelevantRef.current = relevant;
        incrementRevision();
      }
    });
  }, [store]);

  // The estimation parse: current state with content placeholders filled, run
  // back through the parse boundary (reconcile + hub) — the same projection a
  // submit makes, minus the content the user hasn't written yet.
  const parseResult = useMemo(() => {
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    revision;
    const state = store.getSnapshot().state as Record<string, unknown>;
    const raw: Record<string, unknown> = { ...state };
    for (const [key, placeholder] of Object.entries(CONTENT_PLACEHOLDERS)) {
      if (!raw[key]) raw[key] = placeholder;
    }
    return generationHub.parse(reconcileSelectors(raw).raw, ext);
  }, [revision, store, ext]);

  return { revision, parseResult };
}

export function useWhatIfFromStore({
  store,
  ext,
  enabled = true,
}: {
  store: GenerationStore;
  ext: GenerationCtx;
  enabled?: boolean;
}) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const { creatorTip, civitaiTip } = useTipStore();
  const { isLoading: resourcesLoading, resources: resourceData } = useResourceDataContext();
  const imagesPending = useImagesUploadingOrVerifying();

  const { revision, parseResult } = useEstimationParse(store, ext);

  const canEstimateCost = parseResult.success;

  const queryPayload = useMemo(() => {
    if (!parseResult.success) return null;
    const outputSnapshot = omit(parseResult.data as Record<string, unknown>, CONTENT_KEYS);
    if ('yue2Abc' in outputSnapshot) {
      outputSnapshot.yue2Abc =
        typeof outputSnapshot.yue2Abc === 'string' && outputSnapshot.yue2Abc.trim()
          ? 'provided score'
          : '';
    }
    const tips = generationTipRates({
      creatorComp: !!features.creatorComp,
      hasCreatorTip: hasTipEligibleSelection(
        store.getSnapshot().state as SelectedResources,
        resourceData
      ),
      creatorTip,
      civitaiTip,
    });
    return {
      ...filterSnapshotForSubmit(outputSnapshot, { computedKeys: store.getComputedKeys() }),
      ...tips,
    };
  }, [parseResult, store, resourceData, features.creatorComp, creatorTip, civitaiTip]);

  const workflow = (store.getSnapshot().state as { workflow?: string }).workflow;
  const isNoSubmit = workflowConfigByKey.get(workflow ?? '')?.noSubmit === true;

  // eslint-disable-next-line react-hooks/exhaustive-deps -- revision tracks store writes
  const selectionValues = useMemo(() => store.getSnapshot().state, [revision, store]);
  // Don't estimate a selection the server will refuse.
  const gateBlocked = useDisabledGates(selectionValues).length > 0;

  const { queryResult, preBoost, setPreBoost, download, boostRequired } = usePreBoostWhatIf({
    revision,
    queryPayload,
    enabled:
      enabled &&
      !isNoSubmit &&
      !gateBlocked &&
      !!currentUser &&
      !resourcesLoading &&
      !imagesPending,
  });

  const data = useMemo(
    () =>
      queryResult.data ?? {
        cost: defaultWorkflowCost,
        ready: false,
        preparation: undefined,
        allowMatureContent: false,
        transactions: undefined,
      },
    [queryResult.data]
  );

  const validationErrors = parseResult.success ? null : parseResult.errors;

  // The last settled quote's answer, so a refetch does not hide the file chip while it runs.
  const settledResources = useRef<{ id: number; used: boolean }[] | undefined>(undefined);
  if (queryResult.isSuccess && !queryResult.isFetching)
    settledResources.current = queryResult.data?.resources;
  const resources = settledResources.current;
  const quotedResourceUse = useMemo(
    () => resources && new Map(resources.map((r) => [r.id, r.used])),
    [resources]
  );

  return {
    ...queryResult,
    data,
    isLoading: queryResult.isFetching || imagesPending,
    canEstimateCost,
    gateBlocked,
    validationErrors,
    preBoost,
    setPreBoost,
    download,
    boostRequired,
    /** Each resource the last settled quote covered, and whether the generation uses it. */
    quotedResourceUse,
  };
}

type WhatIfContextValue = ReturnType<typeof useWhatIfFromStore>;

const WhatIfContext = createContext<WhatIfContextValue | null>(null);

export function useWhatIfContext() {
  const context = useContext(WhatIfContext);
  if (!context) throw new Error('useWhatIfContext must be used within a WhatIfProvider');
  return context;
}

export function WhatIfProvider({
  store,
  ext,
  enabled = true,
  children,
}: {
  store: GenerationStore;
  ext: GenerationCtx;
  enabled?: boolean;
  children: ReactNode;
}) {
  const whatIf = useWhatIfFromStore({ store, ext, enabled });
  return (
    <WhatIfContext.Provider value={whatIf}>
      <QuotedResourceUseContext.Provider value={whatIf.quotedResourceUse}>
        {children}
      </QuotedResourceUseContext.Provider>
    </WhatIfContext.Provider>
  );
}
