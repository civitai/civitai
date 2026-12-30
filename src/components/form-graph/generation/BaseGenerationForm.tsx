import { applyEnhancedPrompt } from '~/components/form-graph/generation/apply-enhanced-prompt';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { persistedStorage } from 'form-graph';
import { Controller, FormProvider, useField, useForm } from 'form-graph/react';

import {
  useGenerationConfig,
  useGenerationStatus,
} from '~/components/ImageGeneration/GenerationForm/generation.utils';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { VID_QUANTITY_BY_TIER } from '~/shared/constants/generation.constants';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { getSurfaceKeyFor } from '@civitai/shared/basemodel2';
import type { GenerationCtx } from '~/shared/generation/context';
import { getWorkflowModesFor } from '~/shared/generation/config/workflow-availability';
import {
  shouldShowBackButton,
  shouldReturnAfterSubmit,
} from '~/shared/generation/config/workflows';
import { useWorkflowHistoryStore } from '~/store/workflow-history.store';
import { baseModelForSurface, trackSurfaceBaseModel } from '~/store/surface-base-model.store';
import { generationGraphPanel } from '~/store/generation-graph.store';

import { GenerationLayout, GenerationFooter } from '~/components/generation_v2/GenerationLayout';
import { GrokSurfaceAlert, SeedanceImg2VidAlert } from '~/components/generation_v2/ResourceAlerts';
import { useCompatibilityInfo } from '~/components/generation_v2/hooks/useCompatibilityInfo';
import { useGenerationTour } from '~/components/generation_v2/hooks/useGenerationTour';
import { PresetControl } from '~/components/generation_v2/preset/PresetControl';
import { WorkflowRow } from './WorkflowRow';
import { BaseModelInput } from '~/components/generation_v2/inputs/BaseModelInput';
import { ExperimentalRulesSync } from '~/components/generation_v2/Experimental';
import { ResidencyCollectorProvider } from '~/components/ResourceLoad/ResourceResidency';
import { MetadataExtractionPanel } from '~/components/generation_v2/inputs/MetadataExtractionPanel';
import { MetadataExtractionFooter } from '~/components/Generation/footer-parts';
import { PromptEnhancePanel } from '~/components/Generation/PromptEnhance/PromptEnhancePanel';
import { usePromptEnhanceStore } from '~/components/Generation/PromptEnhance/promptEnhanceStore';
import { useResourceDataContext } from '~/components/generation_v2/inputs/ResourceDataProvider';
import { hydratedResourcesPatch } from './resource-write-back';
import {
  needsHydration,
  type PartialResourceValue,
} from '~/components/generation_v2/inputs/resource-select.utils';

import { ImageGenerationForm } from './ImageGenerationForm';
import { VideoGenerationForm } from './VideoGenerationForm';
import { AudioGenerationForm } from './AudioGenerationForm';
import { Model3dGenerationForm } from './Model3dGenerationForm';
import { FormFooter } from './FormFooter';
import { WhatIfProvider } from './WhatIfProvider';
import { migrateSelectionStorage, migrateV1GenerationStorage } from './migrate-v1-storage';
import { migrateTextBlockStorage } from './migrate-text-block';
import { GENERATION_FORM_STORAGE_KEY } from '~/components/Generation/form-helpers';
import { useGenerationIngestion } from './ingestion';
import { useOutputType, type GenerationStore } from './store';
import { useWhatIfContext } from './WhatIfProvider';
import { useActiveGenerationForm } from '~/store/active-generation-form.store';

/**
 * The BASE generation form: the entry component. Owns the store over the
 * composed root (`generationHub`) and mirrors GenerationFormV2's shell —
 * GenerationLayout chrome, preset strip, the workflow and model cards
 * (with back-nav and workflow modes), the img2meta /
 * prompt:enhance self-contained panels, and the footer slot. The per-output
 * bodies below all receive the SAME store — the graph is one form; only the
 * rendering splits.
 *
 * Persistence: one localStorage record of scoped intent addresses
 * (`steps@SDXL`, `baseModel@image`, …) — the scopes themselves live on the
 * graphs (`familyScope`/`workflowScoped`/field `scope`), so this component
 * only attaches the adapter. Debounced writes; flushed on pagehide.
 */

const STORAGE_KEY = GENERATION_FORM_STORAGE_KEY;

export function BaseGenerationForm() {
  const status = useGenerationStatus();
  const currentUser = useCurrentUser();
  const featureFlags = useFeatureFlags();
  const { selfHostedDisabledBaseModels, selfHostedMode, gateRules } = useGenerationConfig();

  const isModerator = !!currentUser?.isModerator;

  const ext = useMemo<GenerationCtx>(
    () => ({
      limits: {
        maxQuantity: status.limits.quantity,
        maxResources: status.limits.resources,
        vidQuantity: VID_QUANTITY_BY_TIER[status.tier] ?? 1,
      },
      user: {
        isMember: status.tier !== 'free' || isModerator,
        tier: status.tier,
      },
      flags: featureFlags,
      selfHostedDisabledBaseModels,
      selfHostedMode,
      gateRules,
    }),
    [
      status.limits.quantity,
      status.limits.resources,
      status.tier,
      isModerator,
      featureFlags,
      selfHostedDisabledBaseModels,
      selfHostedMode,
      gateRules,
    ]
  );

  const storage = useMemo(() => {
    migrateV1GenerationStorage(STORAGE_KEY);
    migrateSelectionStorage(STORAGE_KEY);
    migrateTextBlockStorage(STORAGE_KEY);
    return persistedStorage(STORAGE_KEY);
  }, []);
  useEffect(() => () => storage?.dispose(), [storage]);

  const store = useForm(generationHub, { ext, storage }) as GenerationStore;
  useEffect(() => {
    useActiveGenerationForm.setState({ store });
    return () => useActiveGenerationForm.setState({ store: undefined });
  }, [store]);

  return (
    <FormProvider store={store}>
      <ExperimentalRulesSync />
      <WhatIfProvider store={store} ext={ext}>
        <GenerationFormBody store={store} isMember={ext.user?.isMember ?? false} />
      </WhatIfProvider>
    </FormProvider>
  );
}

function useResourceWriteBack(store: GenerationStore) {
  const { getResourceData } = useResourceDataContext();
  useEffect(() => {
    function writeBack() {
      const patch = hydratedResourcesPatch(
        store.getSnapshot().state as Record<string, unknown>,
        getResourceData
      );
      if (patch) store.set(patch);
    }
    writeBack();
    return store.subscribe(writeBack);
  }, [store, getResourceData]);
}

/**
 * Resource-hydration sync: register the ids of PARTIAL
 * resource values (a default model is just `{id, model:{type}}`) with
 * ResourceDataProvider so the pickers can render them — without this an
 * ecosystem switch auto-sets the model but the selector looks empty.
 */
function useResourceHydrationSync(store: GenerationStore) {
  const { registerResourceId, unregisterResourceId } = useResourceDataContext();
  const registeredIdsRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    function syncResourceIds() {
      const state = store.getSnapshot().state as Record<string, unknown>;
      const resourceValues: PartialResourceValue[] = [];
      if (state.model) resourceValues.push(state.model as PartialResourceValue);
      if (state.vae) resourceValues.push(state.vae as PartialResourceValue);
      if (Array.isArray(state.resources)) {
        resourceValues.push(...(state.resources as PartialResourceValue[]));
      }
      const idsToRegister = new Set(
        resourceValues.filter((v) => v?.id && needsHydration(v)).map((v) => v.id)
      );
      for (const id of registeredIdsRef.current) {
        if (!idsToRegister.has(id)) {
          unregisterResourceId(id);
          registeredIdsRef.current.delete(id);
        }
      }
      for (const id of idsToRegister) {
        if (!registeredIdsRef.current.has(id)) {
          registerResourceId(id);
          registeredIdsRef.current.add(id);
        }
      }
    }
    syncResourceIds();
    return store.subscribe(syncResourceIds);
  }, [store, registerResourceId, unregisterResourceId]);
  useEffect(() => {
    const registered = registeredIdsRef.current;
    return () => {
      for (const id of registered) unregisterResourceId(id);
      // Without this the sync above skips every id it believes it already registered, so a
      // teardown-and-remount — every strict-mode mount — leaves them registered by nobody and
      // stuck on their skeletons.
      registered.clear();
    };
  }, [unregisterResourceId]);
}

function GenerationFormBody({ store, isMember }: { store: GenerationStore; isMember: boolean }) {
  useResourceHydrationSync(store);
  useResourceWriteBack(store);
  useGenerationIngestion(store);
  useGenerationTour();
  const output = useOutputType(store);
  const workflow = useField<string>(store, 'workflow')?.value;
  const baseModel = useField<string>(store, 'baseModel')?.value;
  const surface = useField<string>(store, 'surface')?.value;
  const compatibility = useCompatibilityInfo({ workflow, baseModel });
  // Track workflow/base model history for enhancement-workflow back-nav —
  // skipping the entries created by Back itself.
  const workflowHistory = useWorkflowHistoryStore();
  const isNavigatingRef = useRef(false);
  useEffect(() => trackSurfaceBaseModel(baseModel), [baseModel]);
  useEffect(() => {
    if (!workflow || isNavigatingRef.current) return;
    useWorkflowHistoryStore.getState().push({ workflow, baseModel: baseModel ?? '' });
  }, [workflow, baseModel]);

  const handleNavigationBack = useCallback(() => {
    const prev = workflowHistory.back();
    if (!prev) return;
    isNavigatingRef.current = true;
    store.set({ workflow: prev.workflow, baseModel: prev.baseModel });
    generationGraphPanel.restorePreviousView();
    requestAnimationFrame(() => {
      isNavigatingRef.current = false;
    });
  }, [store, workflowHistory]);

  const modesFor = (value: string) =>
    baseModel
      ? getWorkflowModesFor(
          value,
          baseModel,
          (store.getSnapshot().state as { model?: { id?: number } }).model?.id
        )
      : [];

  return (
    <GenerationLayout>
      <PresetControl />
      <Controller
        graph={generationHub}
        name="workflow"
        render={({ value, onChange }) => (
          <WorkflowRow
            workflow={value}
            baseModel={baseModel}
            onChange={onChange}
            isCompatible={compatibility.isWorkflowCompatible}
            isMember={isMember}
            onBack={shouldShowBackButton(value) ? handleNavigationBack : undefined}
            modes={modesFor(value)}
            baseModelInput={
              <Controller
                graph={generationHub}
                name="baseModel"
                render={({ value: baseModel, meta, onChange: onBaseModelChange }) => (
                  <BaseModelInput
                    value={getSurfaceKeyFor(baseModel)}
                    onChange={(key) => onBaseModelChange(baseModelForSurface(key, value) ?? key)}
                    excludeSurfaces={meta?.hiddenSurfaces}
                    surfaceStates={meta?.surfaceStates}
                    isCompatible={compatibility.isSurfaceCompatible}
                    getTargetWorkflow={(key) =>
                      compatibility.getTargetWorkflowForSurface(key).label
                    }
                    outputType={meta?.mediaType}
                  />
                )}
              />
            }
          />
        )}
      />

      {/* img2meta: self-contained panel, no graph controllers */}
      {workflow === 'img2meta' && (
        <>
          <MetadataExtractionPanel />
          <GenerationFooter>
            <MetadataExtractionFooter />
          </GenerationFooter>
        </>
      )}

      {/* prompt:enhance: self-contained panel, reads captured data from store */}
      {workflow === 'prompt:enhance' && (
        <>
          <PromptEnhancePanelWrapper store={store} onBack={handleNavigationBack} />
        </>
      )}

      {workflow !== 'img2meta' && workflow !== 'prompt:enhance' && (
        <>
          <GrokSurfaceAlert surface={surface} />
          <SeedanceImg2VidAlert surface={surface} workflow={workflow} />
          {/* One residency request for the model card, the resource lists and file picks together. */}
          <ResidencyCollectorProvider>
            {output === 'image' ? (
              <ImageGenerationForm store={store} />
            ) : output === 'video' ? (
              <VideoGenerationForm store={store} />
            ) : output === 'audio' ? (
              <AudioGenerationForm store={store} />
            ) : (
              <Model3dGenerationForm store={store} />
            )}
          </ResidencyCollectorProvider>
          <GenerationFooter>
            <FormFooter
              store={store}
              onSubmitSuccess={
                workflow && shouldReturnAfterSubmit(workflow) ? handleNavigationBack : undefined
              }
            />
          </GenerationFooter>
        </>
      )}
    </GenerationLayout>
  );
}

function PromptEnhancePanelWrapper({
  store,
  onBack,
}: {
  store: GenerationStore;
  onBack: () => void;
}) {
  const data = usePromptEnhanceStore((state) => state.data);

  // If store data is gone (e.g., page reload), navigate back to the previous workflow
  useEffect(() => {
    if (!data) onBack();
  }, [data, onBack]);

  if (!data) return null;

  return (
    <PromptEnhancePanel
      prompt={data.prompt}
      negativePrompt={data.negativePrompt}
      ecosystem={data.ecosystem}
      triggerWords={data.triggerWords}
      snippetTargets={data.snippetTargets}
      images={data.images}
      onBack={onBack}
      onApply={(enhancedPrompt, enhancedNegativePrompt) =>
        applyEnhancedPrompt(store, onBack, enhancedPrompt, enhancedNegativePrompt)
      }
    />
  );
}
