import { useEffect, useRef } from 'react';
import { readIntentValue } from 'form-graph';

import {
  openCompatibilityConfirmModal,
  buildWorkflowPendingChange,
} from '~/components/generation_v2/CompatibilityConfirmModal';
import { toResourceData } from '~/components/Generation/form-helpers';
import {
  decodeGenerationHandoff,
  GENERATION_HANDOFF_PARAM,
} from '~/components/generation_v2/utils/generation-url-handoff';
import {
  areResourcesCompatible,
  filterCompatibleResources,
  getBaseModelMediaType,
  getSurfaceKeyFor,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
import { normalizeSelection } from '~/shared/form-graph/generation/base-model';
import { targetWorkflowFor } from '~/shared/form-graph/generation/selector-coherence';
import {
  getDefaultBaseModelForWorkflow,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import { seedRawAirResource } from '~/components/form-graph/generation/raw-air-seed';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import {
  workflowConfigByKey,
  getRequiredFeatureFlagForWorkflow,
} from '~/shared/generation/config/workflows';
import type { ResourceData, SnippetsNodeValue } from '~/shared/generation/values';
import { splitResourcesByType } from '~/shared/utils/resource.utils';
import { showErrorNotification } from '~/utils/notifications';
import {
  useGenerationGraphStore,
  generationGraphStore,
  generationGraphPanel,
} from '~/store/generation-graph.store';

import type { GenerationStore } from './store';
import { REMIX_RESET } from './remix-reset';
import { migrateModel3dParams } from '~/shared/form-graph/generation/model3d/model3d-params';
import { AVATAR_WORKFLOW } from '~/shared/constants/avatar-styles.constants';
import {
  AVATAR_DEEP_LINK_PARAMS,
  avatarDeepLinkFields,
} from '~/shared/generation/avatar-deep-link';
import {
  GENERATOR_DEEP_LINK_PARAMS,
  generatorDeepLinkFields,
  type GeneratorDeepLinkFields,
} from '~/shared/generation/generator-deep-link';

/**
 * The new lane's ingestion: everything that pushes data INTO the generator
 * from outside — Remix buttons site-wide, preset apply, the cross-domain
 * `?gen=` handoff, wildcard loads, image append. The one storage read (append's
 * per-workflow images) goes through the store's own intent record instead of
 * v1's per-workflow localStorage keys.
 */
export function useGenerationIngestion(store: GenerationStore) {
  // Cross-domain handoff: a `?gen=...` param means another domain (typically
  // .com → .red via the yellow-buzz upsell) sent us its current form
  // snapshot. Decode it, push into the graph store as a remix, and strip the
  // param so refresh/back doesn't re-trigger. Runs before the applyStoreData
  // effect below so the queued data is picked up by its initial mount run.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const handoff = url.searchParams.get(GENERATION_HANDOFF_PARAM);
    if (!handoff) return;

    const decoded = decodeGenerationHandoff(handoff);

    url.searchParams.delete(GENERATION_HANDOFF_PARAM);
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);

    if (!decoded) return;

    generationGraphStore.setData({
      params: decoded.params,
      resources: decoded.resources,
      runType: 'remix',
    });
  }, []);

  // `/generate?modelVersionId=…` deep link. Scoped to the generate route on
  // purpose: model pages use the same param to pick a version, and the panel
  // mounts there too — without the guard, opening a model page would yank the
  // generator open. Yields to a `?gen=` handoff, which has already queued
  // data by the time this runs. May also carry form fields (`&resolution=2k&thinkingMode=ultra`).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.location.pathname.startsWith('/generate')) return;

    const url = new URL(window.location.href);
    const raw = url.searchParams.get('modelVersionId');
    if (!raw) return;

    const fields = generatorDeepLinkFields(url.searchParams);

    url.searchParams.delete('modelVersionId');
    for (const param of GENERATOR_DEEP_LINK_PARAMS) url.searchParams.delete(param);
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);

    if (useGenerationGraphStore.getState().data) return;

    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) return;

    if (!Object.keys(fields).length) {
      generationGraphPanel.open({ type: 'modelVersion', id });
      return;
    }
    void openWithDeepLinkFields(
      store,
      () => generationGraphPanel.open({ type: 'modelVersion', id }),
      fields
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a one-shot read of the landing URL
  }, []);

  // `/generate?air=…&workflowId=…&name=…` deep link — the Training Studio's
  // "generate with this epoch" handoff (see seedRawAirResource). Same route
  // guard and strip-before-apply shape as the modelVersionId effect above.
  const features = useFeatureFlags();
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.location.pathname.startsWith('/generate')) return;

    const url = new URL(window.location.href);
    const air = url.searchParams.get('air');
    if (!air) return;
    const workflowId = url.searchParams.get('workflowId');
    const name = url.searchParams.get('name');

    url.searchParams.delete('air');
    url.searchParams.delete('workflowId');
    url.searchParams.delete('name');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);

    // The studio's shell can't read this flag, so its Generate link exists for everyone —
    // an ineligible user must hear WHY the generator opened unseeded, not lose the epoch
    // silently.
    if (!features.generationAirResources) {
      showErrorNotification({
        title: 'Epoch generation unavailable',
        error: new Error('Generating with training epochs is not enabled for your account yet.'),
      });
      return;
    }
    if (useGenerationGraphStore.getState().data) return;
    if (!workflowId) return;

    seedRawAirResource({ air, workflowId, name });
  }, [features.generationAirResources]);

  // `/generate?workflow=…` deep link for landing pages (avatar may also carry style and starter).
  // Strips the params before applying, like the links above, and yields to already-queued data.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.location.pathname.startsWith('/generate')) return;

    const url = new URL(window.location.href);
    const workflow = url.searchParams.get('workflow');
    if (!workflow) return;

    const avatarFields = workflow === AVATAR_WORKFLOW ? avatarDeepLinkFields(url.searchParams) : {};

    url.searchParams.delete('workflow');
    for (const param of AVATAR_DEEP_LINK_PARAMS) url.searchParams.delete(param);
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);

    if (useGenerationGraphStore.getState().data) return;
    if (!workflowConfigByKey.has(workflow)) return;
    const flag = getRequiredFeatureFlagForWorkflow(workflow);
    if (flag && features[flag as keyof typeof features] !== true) return;

    store.set({ workflow });
    // After the workflow, so the avatar fields exist to receive the values.
    if (Object.keys(avatarFields).length) store.set(avatarFields);
    generationGraphPanel.setView('generate');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a one-shot read of the landing URL
  }, [store]);

  // Sync generation graph store data into the form
  // - Remix/Replay: full override (reset + set)
  // - Run/Patch: partial update (set only)
  const prevCounterRef = useRef(0);
  useEffect(() => {
    function applyStoreData() {
      const { data, counter } = useGenerationGraphStore.getState();
      if (!data || counter === prevCounterRef.current) return;
      prevCounterRef.current = counter;
      applyGenerationData(store, data);
    }

    // Check on mount (data may arrive before component mounts)
    applyStoreData();

    // Subscribe to future changes
    return useGenerationGraphStore.subscribe(applyStoreData);
  }, [store]);
}

/**
 * Opens the generator on a model, then sets the link's fields. Only once the model has landed, so
 * a load that fails, or that another open replaces while in flight, leaves the form as it was.
 */
export async function openWithDeepLinkFields(
  store: GenerationStore,
  open: () => Promise<void>,
  fields: GeneratorDeepLinkFields,
  openSequence = () => useGenerationGraphStore.getState().openSequence
) {
  const pending = open();
  const sequence = openSequence();
  try {
    await pending;
  } catch {
    return;
  }
  if (openSequence() !== sequence) return;
  store.set(fields);
}

type GenerationData = NonNullable<ReturnType<typeof useGenerationGraphStore.getState>['data']>;

/** The run-type policy, pure over the store — exported for the parity tests. */
export function applyGenerationData(store: GenerationStore, data: GenerationData) {
  const state = () => store.getSnapshot().state as Record<string, unknown>;

  // 🔴 A null param means "clear", and the only write that CLEARS is `undefined` — the
  // store deletes that key's intent, where a null is stored verbatim as a trusted value
  // and then fails the output schema, killing the submit button. QueueItem replays send
  // `seed: null`, txt2img ones `images: null`.
  //
  // Done here rather than per branch: the remix arm used to filter nulls itself and the
  // Run/Patch arm spread `data.params` raw, so the same null was handled on one path
  // and not the other.
  data = {
    ...data,
    params: Object.fromEntries(
      Object.entries(data.params).map(([k, v]) => [k, v === null ? undefined : v])
    ),
  } as GenerationData;

  // Params are already mapped via mapDataToGraphInput (workflow,
  // baseModel, aspectRatio, etc.); split flat resources into
  // model/resources/vae for the form's fields.
  const split = splitResourcesByType(data.resources.map(toResourceData));

  if (data.runType === 'remix' || data.runType === 'replay') {
    // Exclude output settings from remixed params so they don't override current values
    const { quantity, priority, outputFormat, ...remixParams } = data.params;
    void quantity;
    void priority;
    void outputFormat;
    const paramsWithoutOutputSettings = normalizeSelection(remixParams);

    const remixBaseModel = paramsWithoutOutputSettings.baseModel as string | undefined;
    // A key the catalogue no longer resolves (a retired ecosystem): ask, rather than land on a default.
    const requested = remixParams.baseModel ?? remixParams.ecosystem;
    const unresolvedSelection =
      !remixBaseModel && typeof requested === 'string' && requested ? requested : undefined;
    const incomingWorkflow = paramsWithoutOutputSettings.workflow as string | undefined;
    const remixIs3d = !!remixBaseModel && getBaseModelMediaType(remixBaseModel) === 'model3d';

    // PolyGen short-circuit: detect a 3D-model remix from either the
    // base model or the workflow key, before any "unknown-workflow
    // fallback" can rewrite it to `txt2img`.
    const isPolyGenRemix =
      remixIs3d || incomingWorkflow === 'txt2model3d' || incomingWorkflow === 'img2model3d';

    const model3dBaseModel = remixIs3d ? remixBaseModel : resolveBaseModel('PolyGen');

    let resolvedWorkflow: string;
    if (isPolyGenRemix) {
      // 3D path: keep an incoming 3D workflow verbatim; only PolyGen has
      // a text branch, so consult `process` for it.
      resolvedWorkflow =
        incomingWorkflow === 'txt2model3d' || incomingWorkflow === 'img2model3d'
          ? incomingWorkflow
          : getSurfaceKeyFor(model3dBaseModel) !== 'PolyGen' ||
            paramsWithoutOutputSettings.process === 'imageTo3D' ||
            paramsWithoutOutputSettings.process === 'multiImageTo3D'
          ? 'img2model3d'
          : 'txt2model3d';
    } else if (incomingWorkflow && workflowConfigByKey.has(incomingWorkflow)) {
      resolvedWorkflow = incomingWorkflow;
    } else {
      // Workflow unknown — infer output type from the workflow key prefix or base model
      const isVideoWorkflow =
        incomingWorkflow?.includes('2vid') || incomingWorkflow?.startsWith('vid2');
      const isVideoBaseModel =
        !!remixBaseModel && getBaseModelMediaType(remixBaseModel) === 'video';
      resolvedWorkflow = isVideoWorkflow || isVideoBaseModel ? 'txt2vid' : 'txt2img';
    }

    const baseModelSupportsWorkflow =
      isPolyGenRemix ||
      (remixBaseModel
        ? isWorkflowAvailableFor(resolvedWorkflow, remixBaseModel)
        : !unresolvedSelection);

    // Nulls are already `undefined` (see the entry), and the reset below clears
    // everything anyway — so an absent key here means "leave it at its default".
    const remixValues = {
      ...(isPolyGenRemix
        ? migrateModel3dParams(paramsWithoutOutputSettings)
        : paramsWithoutOutputSettings),
      ...(isPolyGenRemix ? { baseModel: model3dBaseModel } : {}),
      workflow: resolvedWorkflow,
      model: split.model,
      upscaler: split.upscaler,
      resources: split.resources,
      vae: split.vae,
    };

    // Stage the discriminators, then the values. Never one combined set: two separate
    // mechanisms land on the target family only if it is already active, and both fail
    // silently rather than loudly.
    //
    // 1. A single set can evaluate child keys before the branch switched, so a
    //    family-specific value lands outside the ACTIVE subgraph (3D's original reason).
    // 2. `coerce` is read from the resolution as it stands BEFORE the patch
    //    (form-graph `store.js`: `resolution.records.get(key)?.codec?.coerce`), so a combined
    //    set truncates text against the SOURCE family's cap and stores a value the target
    //    refuses — a Generate button that does nothing, which is the class the hooks in
    //    `defs.ts` exist to close. `correct` is immune: it runs inside resolution, after the
    //    patch. `coerce` is the one hook in the set with this asymmetry.
    const applyRemix = (baseModelOverride?: string) => {
      const baseModel =
        baseModelOverride ?? (remixValues as { baseModel?: string }).baseModel ?? undefined;

      // 3. The reset runs BETWEEN the two sets, not before both: `scope: 'active'` reads the
      //    resolution as it stands, so the discriminators go first to make the TARGET family
      //    active. Reset first and it clears the family being LEFT while sparing the one being
      //    entered, which is the inverse of the point. REMIX_RESET says what it keeps and why.
      store.set({ ...(baseModel ? { baseModel } : {}), workflow: resolvedWorkflow });
      store.reset(REMIX_RESET);
      store.set(baseModelOverride ? { ...remixValues, baseModel: baseModelOverride } : remixValues);
    };

    const currentBaseModel = remixBaseModel ?? unresolvedSelection;
    if (!baseModelSupportsWorkflow && currentBaseModel) {
      openCompatibilityConfirmModal({
        pendingChange: buildWorkflowPendingChange({
          workflowId: resolvedWorkflow,
          currentBaseModel,
        }),
        onConfirm: (selected) => {
          if (selected) applyRemix(selected);
        },
      });
    } else {
      applyRemix();
    }
  } else if (data.runType === 'wildcard') {
    // Add a wildcard set id to the snippets node, preserving the user's
    // existing mode/batchCount/targets/seed. Idempotent.
    const wildcardSetId = data.params.wildcardSetId as number | undefined;
    if (wildcardSetId != null) {
      const existing = state().snippets as SnippetsNodeValue | undefined;
      if (!existing?.wildcardSetIds.includes(wildcardSetId)) {
        const nextSnippets: SnippetsNodeValue = existing
          ? { ...existing, wildcardSetIds: [...existing.wildcardSetIds, wildcardSetId] }
          : { wildcardSetIds: [wildcardSetId], mode: 'random', batchCount: 1, targets: {} };
        store.set({ snippets: nextSnippets });
      }
    }
  } else if (data.runType === 'append') {
    // Append: merge incoming images with existing, dedup by URL.
    const snap = state();
    const targetWorkflow = data.params.workflow as string;
    let existingImages: Array<{ url: string }> = [];
    if (snap.workflow === targetWorkflow) {
      existingImages = ((snap.images ?? []) as Array<{ url: string }>) || [];
    } else {
      // Switching workflows — read the TARGET workflow's stored images
      // from the store's own intent record (images are workflow-scoped).
      existingImages =
        (readIntentValue(store.getIntent(), 'images', targetWorkflow) as Array<{
          url: string;
        }>) ?? [];
    }
    const incomingImages =
      ((data.params.images ?? []) as Array<{ url: string; width: number; height: number }>) || [];

    const existingUrls = new Set(existingImages.map((img) => img.url));
    const newImages = incomingImages.filter((img) => !existingUrls.has(img.url));
    const merged = [...existingImages, ...newImages];

    // 🔴 DROP FROM THE FRONT when the target is already full. `imagesDef`'s own correction
    // keeps the FIRST n, which is right for a remix (stored order is the user's order) and
    // wrong here: append is dispatched from a queue item or the 3D viewer, so the newest
    // image IS the user's request and silently discarding it reads as a dead button.
    //
    // Set the workflow FIRST and read the field's own meta, rather than asking
    // `getImagesLimit` for an (base model, workflow) pair we cannot name: append crosses
    // output types ("send to Image-to-Video"), and the current base model does not belong to
    // the target workflow. That pin resolves to a different base model, so the probe fails
    // closed and returns no cap at all — measured undefined for every cross-output target,
    // which left the newest image to be trimmed after all. The store answers exactly,
    // because by then it has resolved the target and corrected its base model.
    store.set({ workflow: targetWorkflow });
    const cap = (store.getField('images')?.meta as { max?: number } | undefined)?.max;
    const mergedImages =
      cap !== undefined && merged.length > cap ? merged.slice(merged.length - cap) : merged;

    store.set({ images: mergedImages });
  } else {
    // Run/Patch: model/vae overwrite, resources merge with existing
    const snap = state();
    const existingResources = (snap.resources ?? []) as ResourceData[];
    const incomingIds = new Set(split.resources.map((r) => r.id));
    const params = normalizeSelection(data.params);

    const incomingBaseModel = params.baseModel as string | undefined;
    // An empty resource list is compatible with every base model, so it can't be the reason
    // to keep the current one over a base model the caller named (the workflow picker).
    const switchesBaseModel = !!incomingBaseModel && data.resources.length === 0;

    // Preserve the current base model when ALL incoming resources are
    // compatible with it; switch only on a truly incompatible resource.
    const currentBaseModel = snap.baseModel as string | undefined;
    const allCompatible =
      !switchesBaseModel &&
      !!currentBaseModel &&
      areResourcesCompatible(currentBaseModel, data.resources);

    const currentWorkflow = snap.workflow as string | undefined;
    let targetWorkflow = params.workflow as string | undefined;

    // Upscaler models always switch to the upscale workflow
    if (split.upscaler) {
      targetWorkflow = 'img2img:upscale';
    }

    if (!targetWorkflow && currentWorkflow && !getDefaultBaseModelForWorkflow(currentWorkflow)) {
      // Current workflow takes no base model (e.g. img2meta) — land on a workflow the
      // resource's base model offers.
      const resourceWithBaseModel =
        split.resources.find((r) => r.model.type === 'Checkpoint') ??
        split.resources.find((r) => r.baseModel);
      targetWorkflow = resourceWithBaseModel?.baseModel
        ? targetWorkflowFor(resourceWithBaseModel.baseModel, undefined)
        : 'txt2img';
    }

    // No current base model and incoming resources fit several surfaces — let the
    // user choose rather than silently picking one.
    if (!currentBaseModel && !switchesBaseModel) {
      const resolvedWorkflow = targetWorkflow ?? currentWorkflow ?? 'txt2img';
      const pending = buildWorkflowPendingChange({
        workflowId: resolvedWorkflow,
        currentBaseModel: incomingBaseModel ?? '',
      });
      const compatibleSurfaces = pending.compatibleSurfaces.filter((surface) =>
        areResourcesCompatible(resolveBaseModel(surface) ?? surface, data.resources)
      );

      if (compatibleSurfaces.length > 1) {
        openCompatibilityConfirmModal({
          pendingChange: {
            ...pending,
            compatibleSurfaces,
            defaultBaseModel: resolveBaseModel(compatibleSurfaces[0]) ?? '',
          },
          onConfirm: (selected) => {
            if (!selected) return;
            // Step 1: switch workflow+base model so the store restores
            // that branch's remembered resources from its buckets.
            store.set({ ...params, baseModel: selected, workflow: resolvedWorkflow });
            // Step 2: merge incoming on top of the restored resources.
            const restoredResources = (state().resources ?? []) as ResourceData[];
            const filtered = filterCompatibleResources(selected, restoredResources, incomingIds);
            store.set({
              resources: [...filtered, ...split.resources],
              ...(split.model && { model: split.model }),
              ...(split.vae && { vae: split.vae }),
            });
          },
        });
        generationGraphStore.clearData();
        return;
      }
    }

    const effectiveBaseModel = allCompatible ? currentBaseModel : incomingBaseModel;
    const compatibleExisting = effectiveBaseModel
      ? filterCompatibleResources(effectiveBaseModel, existingResources, incomingIds)
      : existingResources.filter((r) => !incomingIds.has(r.id));

    const { baseModel: _incoming, ...paramsWithoutBaseModel } = params;
    void _incoming;
    const values = {
      ...(allCompatible ? paramsWithoutBaseModel : params),
      ...(targetWorkflow && { workflow: targetWorkflow }),
      resources: [...compatibleExisting, ...split.resources],
      ...(split.model && { model: split.model }),
      ...(split.upscaler && { upscaler: split.upscaler }),
      ...(split.vae && { vae: split.vae }),
    };
    // Discriminators first, for the reasons on `applyRemix`.
    if (switchesBaseModel) {
      store.set({
        baseModel: incomingBaseModel,
        ...(targetWorkflow && { workflow: targetWorkflow }),
      });
    }
    store.set(values);
  }

  generationGraphStore.clearData();
}
