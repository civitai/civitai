<script lang="ts">
  import {
    backend,
    browser,
    generate,
    generateUrl,
    hostConfig,
    hostLink,
    hrefFor,
    modelPageUrl,
    navigate,
    publishUrl,
    publishVersionUrl,
  } from '$lib/host';
  import { etaRangeLabel, trainingEtaRange } from '$lib/eta';
  import { loraBlobAir } from '$lib/train-core';
  import { UNPUBLISHED_EPOCH_RATING_NOTE } from '$lib/nsfw-rating';
  import { publishShareChoice } from '$lib/publish-url-core';
  import { debouncedQuote } from '$lib/debounced-quote.svelte';
  import { locationHref } from '$lib/actions/locationHref';
  import { onSignal } from '$lib/signals';
  import { WORKFLOW_UPDATE_SIGNAL } from '$lib/signal-events';
  import '$lib/civitai-elements';
  import type { CivitaiCheckbox } from '@civitai/components/civitai-checkbox';
  import type { CivitaiNumberInput } from '@civitai/components/civitai-number-input';
  import type { CivitaiSegmentedControl } from '@civitai/components/civitai-segmented-control';
  import type { CivitaiTextInput } from '@civitai/components/civitai-text-input';
  import {
    IconPencil,
    IconCopy,
    IconCheck,
    IconAlertTriangle,
    IconStarFilled,
    IconDownload,
    IconFileDownload,
    IconPackages,
    IconPhoto,
    IconArchive,
    IconChartLine,
    IconFileText,
    IconRepeat,
    IconArrowLeft,
    IconBoltFilled,
    IconSparkles,
    IconUpload,
    IconVersions,
    IconExternalLink,
  } from '@tabler/icons-svelte';
  import TrainingQueueStatus from '$lib/components/TrainingQueueStatus.svelte';
  import TrainingTrace from '$lib/components/TrainingTrace.svelte';
  import LossGraph from '$lib/components/LossGraphElements.svelte';
  import RunLog from '$lib/components/RunLogElements.svelte';
  import BlueFirstNote from '$lib/components/BlueFirstNote.svelte';
  import RatingBadge from '$lib/components/RatingBadge.svelte';
  import RunStateBadge from '$lib/components/RunStateBadge.svelte';
  import ReviewStatusPanel from '$lib/components/ReviewStatusPanel.svelte';
  import SampleImage from '$lib/components/SampleImage.svelte';
  import EpochDownloadLinks from '$lib/components/EpochDownloadLinks.svelte';
  import { provideSignedUrls, runExtras, samplesZip } from '$lib/run-media.svelte';
  import SampleViewer from '$lib/components/SampleViewer.svelte';
  import {
    editPairCount,
    epochWeightsFileName,
    namedDownloadUrl,
    overallProgressPct,
    runFileStem,
    settingsFileName,
    type ArchiveKind,
    type TrainingDetail,
    type TrainingDetailEpoch,
  } from '$lib/data/trainingRows';
  import { mediaCount } from '$lib/data/trainingModels';
  import {
    directDatasetUrl,
    fetchRunBlob,
    handoffReuse,
    isPairDataset,
    toReuseItems,
  } from '$lib/reuse';
  import { extOfAir } from '$lib/media';
  import { buildDatasetZip, runZipTrigger, saveBlob } from '$lib/dataset-zip';
  import { plural } from './trainingFlow';
  import { slugify } from '$lib/slug';
  import { RETENTION_DAYS, type EpochArchive } from '$lib/orchestrator-core';
  import { nonBlueSpend } from '$lib/buzz-balance.svelte';
  import { MatureRepriceError } from '$lib/mature-charge';
  import { buzzMode } from '$lib/buzz-mode.svelte';

  let {
    detail,
    onRefresh,
  }: {
    detail: TrainingDetail;
    /** Re-read the run from the host's data source (Kit load in the shell, a refetch in the element). */
    onRefresh: () => void | Promise<void>;
  } = $props();
  const d = $derived(detail);
  const signed = provideSignedUrls(() => d);

  // Overall, monotonic training progress. The orchestrator's estimatedProgressRate is PER-EPOCH — it runs
  // 0→1 for the current epoch's job and restarts each epoch — so folding it into the count of finished
  // checkpoints gives a whole-run reading that climbs instead of resetting. Falls back to the raw rate, or
  // to finished/planned, when a piece is missing.
  const completedEpochs = $derived(d.epochs.length);
  const progressPct = $derived(overallProgressPct(completedEpochs, d.plannedEpochs, d.progress));
  // The epoch being trained now (one past the last finished checkpoint), capped at the plan. Labels
  // the live trace stream only — every progress COUNTER shows completed checkpoints, starting 0/N.
  const currentEpoch = $derived(
    d.plannedEpochs ? Math.min(completedEpochs + 1, d.plannedEpochs) : completedEpochs + 1
  );
  // "Train further" only makes sense once the run has finished all its epochs — continuing mid-run would
  // fork off a checkpoint that's still being superseded. `ready` (succeeded) or `published` are the terminal
  // success states; `training`/`failed` are not.
  const runComplete = $derived(d.state === 'ready' || d.state === 'published');
  // Missing samples read differently by run state: still training → the sample is being generated;
  // terminal (ready/published/failed) → it will never arrive.
  const samplesPending = $derived(d.state === 'training');

  // Live updates while a run is training or held for review: re-read it so new epochs/samples stream
  // in, and so a held run moves on by itself once reviewed. Every few seconds while training; once a
  // minute while held, since a hold can last hours. Each tick re-arms after the refetch settles —
  // success or failure, so one bad refetch can't end polling — and polling stops once the run is in
  // neither state (this effect re-runs and the guard fails) or the component unmounts.
  const POLL_MS = 5000;
  const REVIEW_POLL_MS = 60_000;
  $effect(() => {
    if (!browser || (d.state !== 'training' && d.state !== 'review')) return;
    const every = d.state === 'review' ? REVIEW_POLL_MS : POLL_MS;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        await onRefresh();
      } catch {
        // transient refetch failure — keep polling
      }
      if (!stopped) timer = setTimeout(tick, every);
    };
    timer = setTimeout(tick, every);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });

  // The push counterpart to the poll: the orchestrator emits `workflow-update` on each step (runs started
  // from this app register the callback), so a matching event refreshes immediately instead of waiting out
  // the 5s tick. The poll above stays as the fallback for runs without the callback (main-app-created, or
  // started before the callback shipped).
  $effect(() => {
    if (!browser) return;
    const workflowId = d.workflowId;
    return onSignal(WORKFLOW_UPDATE_SIGNAL, (payload) => {
      if ((payload as { workflowId?: string } | null)?.workflowId === workflowId)
        void onRefresh();
    });
  });

  let renaming = $state(false);
  let draft = $state('');
  let saving = $state(false);
  let renameError = $state('');

  function startRename() {
    draft = d.name;
    renameError = '';
    renaming = true;
  }
  // Links styled as kit buttons: civitai-button takes an href but no target, and these open the
  // main app in a new tab from the standalone shell.
  const LINK_FILLED =
    'inline-flex h-[30px] items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90';
  const LINK_OUTLINE =
    'inline-flex h-[30px] items-center gap-1.5 rounded-md border border-primary px-3 text-sm font-semibold text-primary transition-colors hover:bg-primary/10';

  // The kit field renders its <input> in a shadow root once it has updated.
  function focusInput(node: HTMLElement) {
    queueMicrotask(async () => {
      const field = node.querySelector<CivitaiTextInput>('civitai-text-input');
      await field?.updateComplete;
      field?.shadowRoot?.querySelector('input')?.focus();
    });
  }
  async function saveRename(e: SubmitEvent) {
    e.preventDefault();
    const name = draft.trim();
    if (!name || saving) return;
    saving = true;
    renameError = '';
    try {
      await backend().rename(d.workflowId, name);
      await onRefresh(); // re-read the title from the source
      renaming = false;
    } catch (err) {
      renameError = err instanceof Error ? err.message : 'Could not rename';
    } finally {
      saving = false;
    }
  }

  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  async function copyWorkflowId() {
    try {
      await navigator.clipboard.writeText(d.workflowId);
      copied = true;
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => (copied = false), 1500);
    } catch {
      // clipboard unavailable (insecure context) — no-op; the id is in the URL as a fallback.
    }
  }

  // When the run's data leaves the orchestrator: checkpoints and dataset are retained
  // RETENTION_DAYS from COMPLETION (the main app's stated policy), falling back to creation when
  // the step carries no completion date — that can only warn early, never late. Testers had no way
  // to tell whether a saved LoRA still existed — surface the date, and color it once it's a week out.
  const expiresAt = $derived(
    new Date(d.completedAt ?? d.createdAt).getTime() + RETENTION_DAYS * 86400000
  );
  const expiresLabel = $derived.by(() => {
    if (!Number.isFinite(expiresAt)) return '';
    const daysLeft = Math.ceil((expiresAt - Date.now()) / 86400000);
    if (daysLeft <= 0) return 'expired';
    const date = new Date(expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return `${date} (${daysLeft} day${daysLeft === 1 ? '' : 's'})`;
  });
  const expiresSoon = $derived(expiresAt - Date.now() < 7 * 86400000);

  // Wall-clock training time, from the step's own start/completion stamps. That pair is the only
  // duration the payload carries — epochs have no per-epoch timestamps in either output shape.
  const durationLabel = $derived.by(() => {
    if (!d.startedAt || !d.completedAt) return '';
    const min = Math.round((new Date(d.completedAt).getTime() - new Date(d.startedAt).getTime()) / 60000);
    if (min < 1) return '';
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
  });

  function formatBytes(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  // Relative "created" label: minutes/hours ago for a recent run, weekday-at-time within the last week,
  // otherwise the date. Recomputed on each poll so "2 minutes ago" stays honest while training.
  const createdLabel = $derived.by(() => {
    const then = new Date(d.createdAt);
    const diffMs = Date.now() - then.getTime();
    const min = Math.round(diffMs / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr} hour${hr === 1 ? '' : 's'} ago`;
    if (diffMs < 7 * 86400000)
      return then.toLocaleString(undefined, { weekday: 'long', hour: 'numeric', minute: '2-digit' });
    return then.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  });

  // Row labels for the samples: the fixed prompts, falling back to a positional label when a run carries
  // none. Length drives how many sample slots each epoch renders.
  const promptLabels = $derived(
    d.prompts.length ? d.prompts : d.epochs[0]?.samples.map((_, i) => `Sample ${i + 1}`) ?? []
  );

  // Newest-first for the featured view + selector; oldest-first for the compare matrix so it reads as an
  // evolution left→right.
  const newestFirst = $derived([...d.epochs].sort((a, b) => b.number - a.number));
  const oldestFirst = $derived([...d.epochs].sort((a, b) => a.number - b.number));

  // Highest-numbered checkpoint with downloadable weights is recommended; fall back to the newest when
  // none carry a model blob yet (a still-training run).
  const recommended = $derived.by<TrainingDetailEpoch | null>(() => {
    if (newestFirst.length === 0) return null;
    return newestFirst.find((e) => e.modelUrl) ?? newestFirst[0];
  });

  // Newest checkpoint that actually has weights (a still-training run's newest epoch may have
  // samples but no downloadable model yet). Publish falls back to this when the selected epoch has
  // no weights; it also anchors "train further". (Generate is intentionally not here: creating a
  // throwaway draft model just to generate was rejected — the real fix is teaching the on-site
  // generator to accept a raw AIR/URL, done main-app-side.)
  const publishTarget = $derived(newestFirst.find((e) => e.modelUrl) ?? null);

  // Dataset blobs need auth to fetch (see StudioBackend.datasetBlob), so each one is resolved through
  // the seam into an object URL. Cached per air across polls — blobs are immutable per key — and
  // revoked on unmount. A failed fetch clears its slot so the next poll retries it.
  const datasetObjectUrls = new Map<string, string>();
  let datasetSrcs = $state<Record<string, string>>({});
  let datasetRatings = $state<Record<string, string>>({});
  let destroyed = false;
  $effect(() => {
    if (!browser) return;
    const workflowId = d.workflowId;
    for (const item of d.dataset) {
      const air = item.air;
      if (directDatasetUrl(air) || datasetObjectUrls.has(air)) continue;
      datasetObjectUrls.set(air, '');
      backend()
        .datasetBlob(air, workflowId)
        .then(({ blob, nsfwLevel }) => {
          if (destroyed) return;
          const url = URL.createObjectURL(blob);
          datasetObjectUrls.set(air, url);
          datasetSrcs = { ...datasetSrcs, [air]: url };
          if (nsfwLevel) datasetRatings = { ...datasetRatings, [air]: nsfwLevel };
        })
        .catch(() => {
          datasetObjectUrls.delete(air);
        });
    }
  });
  $effect(() => () => {
    destroyed = true;
    for (const url of datasetObjectUrls.values()) if (url) URL.revokeObjectURL(url);
  });

  function datasetSrc(air: string): string | null {
    return directDatasetUrl(air) ?? datasetSrcs[air] ?? null;
  }

  // The air ends in the blob's own extension (`…-0.png`); anything longer isn't one, so the fetched
  // mime decides.
  function airExt(air: string): string | undefined {
    const fromAir = extOfAir(air);
    return fromAir && fromAir.length <= 4 ? fromAir : undefined;
  }

  const pairDataset = $derived(isPairDataset(d.dataset));
  const pairCount = $derived(editPairCount(d.dataset));

  let downloading = $state(false);
  let downloadError = $state('');
  async function downloadDataset() {
    if (downloading || !d.dataset.length) return;
    downloading = true;
    downloadError = '';
    try {
      const pad = Math.max(2, String(d.dataset.length).length);
      const { blob, failed } = await buildDatasetZip(
        d.dataset.map((item, i) => ({
          // An edit run keeps its control_1/ + main/ layout, which the edit Data step imports as pairs.
          base: item.path?.replace(/\.[^./]+$/, '') ?? String(i + 1).padStart(pad, '0'),
          ext: (item.path && extOfAir(item.path)) || airExt(item.air),
          caption: item.caption,
          load: () => fetchRunBlob(item.air, d.workflowId),
        })),
        runZipTrigger(d.settings.training)
      );
      if (!blob) {
        downloadError = "Couldn't fetch the dataset images — nothing to download.";
        return;
      }
      saveBlob(blob, `${slugify(d.name, 'dataset')}-dataset.zip`);
      if (failed > 0)
        downloadError = `${plural(failed, 'file')} couldn't be fetched — left out of the zip.`;
    } finally {
      downloading = false;
    }
  }

  let archiving = $state<ArchiveKind | null>(null);
  let archiveError = $state('');
  // Set when one kind had to be split into several zips: browsers block all but the first of several
  // scripted opens, so each part is offered as its own link instead.
  let archiveParts = $state<EpochArchive[]>([]);
  // A blob KEY, not a URL: a legacy run's epochs download one by one from signed URLs but name no
  // blob the archive could include.
  const archivableEpochs = $derived(d.epochs.filter((e) => e.modelKey).length);
  const samples = samplesZip(() => d);
  const extras = runExtras(() => d);
  async function downloadArchive(kind: ArchiveKind) {
    if (archiving) return;
    archiving = kind;
    archiveError = '';
    archiveParts = [];
    // A /[id]→/[id'] navigation reuses this component; a result for the run we left must not land here.
    const runId = d.workflowId;
    try {
      const parts = await backend().epochArchive(runId, kind);
      if (runId !== d.workflowId) return;
      if (parts.length === 1) {
        const a = document.createElement('a');
        a.href = parts[0].url;
        // New tab: an attachment response downloads there; a failed one can't replace the run page.
        a.target = '_blank';
        a.rel = 'noopener';
        a.click();
      } else {
        archiveParts = parts;
      }
    } catch (e) {
      if (runId === d.workflowId)
        archiveError = e instanceof Error ? e.message : "Couldn't build the archive.";
    } finally {
      if (runId === d.workflowId) archiving = null;
    }
  }

  // Epoch weights download as `<run>-<base>-epoch-NN…`, not by their opaque blob id.
  const fileStem = $derived(runFileStem(d.name, d.base));
  const maxEpoch = $derived(Math.max(0, ...d.epochs.map((e) => e.number)));
  const weightsHref = (e: TrainingDetailEpoch) =>
    e.modelUrl
      ? namedDownloadUrl(
          signed.fresh(e.modelUrl),
          epochWeightsFileName(fileStem, e.number, maxEpoch, e.modelKey)
        )
      : undefined;

  function downloadSettings() {
    saveBlob(
      new Blob([JSON.stringify(d.settings, null, 2)], { type: 'application/json' }),
      settingsFileName(d.name, d.base)
    );
  }

  // Reuse this run's already-scanned dataset blobs as-is (no re-upload) to seed a new training.
  async function reuseDataset() {
    handoffReuse(toReuseItems(d.dataset, d.workflowId, d.sourceImages));
  }

  // Only an explicit host `false` gates — absent means the host has no membership knowledge and
  // the affordance behaves as before (see HostContext.config.canGenerateUnpublished). A function,
  // not $derived: the host context isn't reactive, so a frozen derived would never see a re-wired
  // config — read it at render time like the generate()/generateUrl() seam reads.
  const generateGated = () => hostConfig().canGenerateUnpublished === false;

  // "Generate with this epoch": the handoff for a checkpoint's weights blob. A host `generate`
  // opens its generator in place (button); otherwise `generateUrl` gives a /generate deep link
  // (`hostLink` decides same-tab vs new-tab). Null hides the affordance — neither callback from
  // the host, no ecosystem to scope the AIR by, or no downloadable weights yet.
  function epochGenerateLink(
    epoch: TrainingDetailEpoch
  ): { action: () => void } | ReturnType<typeof hostLink> | null {
    if (!d.ecosystem || !epoch.modelKey) return null;
    const req = {
      air: loraBlobAir(d.ecosystem, epoch.modelKey),
      workflowId: d.workflowId,
      name: `${d.name} · epoch ${epoch.number}`,
    };
    const inPlace = generate();
    if (inPlace) return { action: () => inPlace(req) };
    const toUrl = generateUrl();
    if (!toUrl) return null;
    return hostLink(toUrl(req));
  }

  let furtherEpochs = $state<number | ''>(5);
  let confirming = $state(false);
  let continuing = $state(false);
  let continueError = $state('');
  let quoteError = $state('');

  // Primitive keys for the quote/ancestor derivations: `detail` (and so `d` and `publishTarget`) gets
  // a NEW identity on every poll/rename refresh, so keying on those objects would re-issue a quote —
  // or re-fetch the ancestor chain — each tick even when nothing they depend on changed.
  const workflowIdKey = $derived(d.workflowId);
  const quoteFromEpoch = $derived(publishTarget?.number ?? null);
  const lineageParentId = $derived(d.sourceWorkflowId ?? null);

  // Combined epochs: opt-in load of the "train further" ancestor chain, rendered read-only in the
  // compare grid. Only continuations submitted after lineage shipped carry the metadata.
  let showLineage = $state(false);
  // Bumped by the {:catch} Retry — part of the derived expression, so the promise rebuilds.
  let lineageVersion = $state(0);
  const ancestors = $derived.by(() => {
    if (!browser || !showLineage || !lineageParentId) return null;
    void lineageVersion;
    return loadAncestorChain(workflowIdKey, lineageParentId);
  });

  async function loadAncestorChain(selfId: string, firstParent: string): Promise<TrainingDetail[]> {
    // Depth cap + cycle guard — the chain lives in workflow metadata, which is user-space data.
    const seen = new Set([selfId]);
    const chain: TrainingDetail[] = [];
    let next: string | undefined = firstParent;
    while (next && !seen.has(next) && chain.length < 5) {
      seen.add(next);
      const anc = await backend().getRunDetail(next);
      chain.push(anc);
      next = anc.sourceWorkflowId;
    }
    return chain;
  }

  // Re-quote when the epoch count changes so the confirm always shows the current price;
  // debounce/blank/latest-wins live in `debouncedQuote`. The fetcher owns the error string.
  // The key runs inside a $derived, so it must stay pure — the inactive-clears-error rule
  // lives in the effect below instead.
  const continueQuoteKey = $derived.by(() => {
    const epochs = Number(furtherEpochs) || 0;
    if (!browser || !runComplete || quoteFromEpoch === null || epochs < 1) return null;
    return `${workflowIdKey}#${quoteFromEpoch}#${epochs}#${buzzMode.value}#${buzzMode.blueFirst}`;
  });
  $effect(() => {
    // A stale "could not price" must not linger after the panel closes or the input empties.
    if (continueQuoteKey === null) quoteError = '';
  });
  const continueQuoteState = debouncedQuote(
    () => continueQuoteKey,
    async () => {
      try {
        const q = await backend().continueQuote(
          workflowIdKey,
          quoteFromEpoch!,
          Number(furtherEpochs) || 0,
          buzzMode.currencies
        );
        quoteError = '';
        return {
          cost: q.cost,
          eta: q.steps ? etaRangeLabel([trainingEtaRange(d.engine ?? '', d.ecosystem ?? '', q.steps)]) : null,
          matureCount: q.matureCount ?? 0,
        };
      } catch (err) {
        quoteError = err instanceof Error ? err.message : 'Could not price this';
        return null;
      }
    }
  );
  const quote = $derived(continueQuoteState.value ?? null);

  // The submit's own rating can find mature images the quote missed; its refusal raises this.
  let refusedFurther = $state<{ run: string; count: number } | null>(null);
  const furtherMature = $derived(
    Math.max(
      quote?.matureCount ?? 0,
      refusedFurther?.run === workflowIdKey ? refusedFurther.count : 0
    )
  );
  const furtherSpend = $derived(
    quote?.cost != null
      ? nonBlueSpend(quote.cost, buzzMode.value, { mature: furtherMature > 0 })
      : null
  );

  async function doTrainFurther() {
    // Never submit without a shown price — the confirm cost the user sees must be the one that gets charged.
    if (!publishTarget || continuing || quote?.cost == null) return;
    continuing = true;
    continueError = '';
    try {
      const id = await backend().continueRun(
        d.workflowId,
        publishTarget.number,
        Number(furtherEpochs) || 5,
        buzzMode.currencies,
        furtherMature
      );
      await navigate({ view: 'run', workflowId: id });
    } catch (err) {
      continueError = err instanceof Error ? err.message : 'Could not start training';
      if (err instanceof MatureRepriceError) refusedFurther = { run: workflowIdKey, count: err.matureCount };
      else confirming = false;
    } finally {
      continuing = false;
    }
  }


  // The user's chosen checkpoint drives the featured view. `null` follows the recommended one. Resolving
  // the id against the CURRENT run's epochs means a stale id carried across a /[id]→/[id] navigation just
  // falls back to recommended — no reseed needed.
  let selectedId = $state<string | null>(null);
  const featured = $derived(newestFirst.find((e) => e.id === selectedId) ?? recommended);

  const publishEpoch = $derived(featured?.modelUrl ? featured : publishTarget);
  let ownRights = $state(false);
  let shareDataset = $state(false);
  let shareTouched = $state(false);
  const publishRequest = $derived(
    publishEpoch
      ? {
          workflowId: d.workflowId,
          epoch: publishEpoch.number,
          ...publishShareChoice(shareTouched, ownRights, shareDataset),
        }
      : null
  );
  const publishLink = $derived.by(() => {
    const toUrl = publishUrl();
    return toUrl && publishRequest ? hostLink(toUrl(publishRequest)) : null;
  });
  // The main app asks which of the owner's models the run goes on.
  const publishVersionLink = $derived.by(() => {
    const toUrl = publishVersionUrl();
    return toUrl && publishRequest ? hostLink(toUrl(publishRequest)) : null;
  });
  const dataPolicyUrl = $derived(hostConfig().dataPolicyUrl);
  function setOwnRights(next: boolean) {
    shareTouched = true;
    ownRights = next;
    if (!next) shareDataset = false;
  }
  function setShareDataset(next: boolean) {
    shareTouched = true;
    shareDataset = next;
  }

  // Independent of `publishTarget` so the link outlives the checkpoints' blob retention.
  const modelLink = $derived.by(() => {
    const toUrl = modelPageUrl();
    if (!toUrl || d.modelId == null) return null;
    return hostLink(toUrl({ modelId: d.modelId, modelVersionId: d.modelVersionId }));
  });
  // The run keeps its modelId after the owner deletes the model, so ask once per id (a primitive,
  // so the training poll's fresh `d` doesn't re-ask), and only when there's a link to drop. Never
  // settles on the server: SSR and hydration both render the pending branch.
  const runModelId = $derived(modelLink ? d.modelId : undefined);
  const runModelVersionId = $derived(modelLink ? d.modelVersionId : undefined);
  const modelLive = $derived(
    runModelId == null
      ? null
      : browser
        ? backend().modelLive(runModelId, runModelVersionId)
        : new Promise<boolean>(() => {})
  );

  let mode = $state<'epoch' | 'compare'>('epoch');
  // A single-epoch continuation still has ancestors worth comparing against, so lineage alone
  // unlocks the compare view.
  const canCompare = $derived(newestFirst.length > 1 || Boolean(d.sourceWorkflowId));
  const showCompare = $derived(mode === 'compare' && canCompare);

  // The fullscreen viewer navigates over `newestFirst` (↑ = newer epoch, matching the in-app trainer).
  let viewer = $state<{ epochIndex: number; sampleIndex: number } | null>(null);
  function openViewer(epoch: TrainingDetailEpoch, sampleIndex: number) {
    const epochIndex = newestFirst.indexOf(epoch);
    if (epochIndex !== -1) viewer = { epochIndex, sampleIndex };
  }

  // A param-only /[id]→/[id'] navigation reuses this component — and Train-further's own goto lands on
  // exactly such a navigation — so per-run UI state must not ride onto the new subject: an open confirm, a
  // stale price/error, or a viewer index into the previous run's epochs. Keyed on `workflowIdKey`, NOT
  // `d.workflowId`: reading through `d` re-runs this on every poll refresh (new object identity), which
  // reset all of this state every 5s while training.
  $effect(() => {
    void workflowIdKey;
    viewer = null;
    confirming = false;
    continueError = '';
    // The quote itself blanks via debouncedQuote (workflowIdKey is part of its key).
    quoteError = '';
    downloadError = '';
    archiving = null;
    archiveError = '';
    archiveParts = [];
    showLineage = false;
    ownRights = false;
    shareDataset = false;
    shareTouched = false;
    datasetOpen = null;
  });

  // The Training data panel opens by default while a run trains; once toggled, the user's choice holds.
  // A plain `open={…}` is re-applied whenever its template effect re-runs, which closed the panel on
  // its own Download click.
  let datasetOpen = $state<boolean | null>(null);
</script>

<!-- An edit run's samples are only readable next to the image they were rendered from. -->
{#snippet sourceThumb(index: number)}
  {@const url = d.sourceImages?.[index]}
  {#if url}
    <a href={url} target="_blank" rel="noopener noreferrer" class="shrink-0" title="Input image">
      <img src={url} alt="Input for sample {index + 1}" class="size-10 rounded border border-dark-4 object-cover" />
    </a>
  {/if}
{/snippet}

<!-- The one place the Generate affordance decides gated vs in-place action vs deep link — a render
     site that skipped the gate would silently un-gate non-members. When the host says this user
     can't use unpublished weights, clicking the muted button (touch and keyboard included) explains
     the gate instead of silently doing nothing. -->
{#snippet epochGenerate(
  gen: { action: () => void } | ReturnType<typeof hostLink>,
  liveCls: string,
  gatedCls: string,
  iconSize: number,
  title: string | undefined = undefined
)}
  {#if generateGated()}
    {@const pricing = hostConfig().pricingUrl}
    <studio-popover>
      <!-- Not aria-disabled: the control is live — it opens the explanation. -->
      <button slot="trigger" type="button" class="{gatedCls} cursor-not-allowed text-dark-2">
        <IconSparkles size={iconSize} stroke={2} />Generate
      </button>
      <p class="m-0 max-w-[260px] text-xs">
        Generating with unpublished training results requires a Civitai membership.
        {UNPUBLISHED_EPOCH_RATING_NOTE}
        {#if pricing}
          <a {...hostLink(pricing)} class="font-semibold text-primary hover:underline">View plans</a>
        {/if}
      </p>
    </studio-popover>
  {:else if 'action' in gen}
    <button type="button" onclick={gen.action} {title} class={liveCls}>
      <IconSparkles size={iconSize} stroke={2} />Generate
    </button>
  {:else}
    <a {...gen} {title} class={liveCls}>
      <IconSparkles size={iconSize} stroke={2} />Generate
    </a>
  {/if}
{/snippet}

<section class="flex flex-col gap-6">
  <a href={hrefFor({ view: 'home' })} use:locationHref={{ view: 'home' }} class="inline-flex items-center gap-1 font-mono text-xs text-dark-2 transition-colors hover:text-white">
    <IconArrowLeft size={13} stroke={2} />My trainings
  </a>

  <civitai-card padding="lg" with-border>
  <header>
    <div class="flex flex-wrap items-start gap-x-4 gap-y-2">
      <div class="min-w-0 flex-1 max-sm:basis-full">
        {#if renaming}
          <form class="flex flex-wrap items-center gap-2" onsubmit={saveRename} use:focusInput>
            <civitai-text-input
              class="w-full max-w-sm"
              label="Training name"
              value={draft}
              oninput={(e: Event) => (draft = (e.currentTarget as CivitaiTextInput).value)}
            ></civitai-text-input>
            <civitai-button class="self-end" type="submit" size="sm" loading={saving} disabled={saving || !draft.trim()}>
              Save
            </civitai-button>
            <civitai-button class="self-end" variant="subtle" size="sm" onclick={() => (renaming = false)}>
              Cancel
            </civitai-button>
          </form>
          {#if renameError}
            <p class="mt-1 font-mono text-xs text-red-400">{renameError}</p>
          {/if}
        {:else}
          <div class="flex items-center gap-2">
            <h1 class="m-0 break-words text-xl font-semibold text-white sm:truncate sm:text-2xl">{d.name}</h1>
            <button
              type="button"
              aria-label="Rename training"
              onclick={startRename}
              class="shrink-0 rounded p-1 text-sm font-medium text-primary transition-colors hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <IconPencil size={14} stroke={2} class="inline sm:mr-1" /><span
                class="sr-only sm:not-sr-only">Rename</span
              >
            </button>
          </div>
        {/if}
        <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-dark-2">
          <span class="text-dark-0">{d.base}</span>
        </div>
        {#if d.sourceWorkflowId && d.sourceEpoch != null}
          <p class="mb-0 mt-1 flex items-center gap-1 text-[12px] text-dark-2">
            <IconRepeat size={12} stroke={2} class="shrink-0" />
            Continued from epoch {d.sourceEpoch} of
            <a
              href={hrefFor({ view: 'run', workflowId: d.sourceWorkflowId })}
              use:locationHref={{ view: 'run', workflowId: d.sourceWorkflowId }}
              class="max-w-[14ch] truncate font-mono text-primary hover:underline"
              title={d.sourceWorkflowId}
            >
              {d.sourceWorkflowId}
            </a>
          </p>
        {/if}
      </div>
      <!-- Below sm the badge sits above the title so the name gets the full row. -->
      <RunStateBadge state={d.state} waiting={d.waiting} class="max-sm:order-first" />
    </div>

    <dl class="mt-4 flex flex-wrap gap-x-8 gap-y-2 border-t border-dark-4 pt-4 font-mono text-xs">
      <div class="flex items-center gap-1.5">
        <dt class="text-dark-2">Checkpoints</dt>
        <dd class="m-0 text-dark-0">
          {d.epochs.length}{#if d.state === 'training' && d.plannedEpochs} / {d.plannedEpochs}{/if}
        </dd>
      </div>
      <div class="flex items-center gap-1.5">
        <dt class="text-dark-2">Created</dt>
        <dd class="m-0 text-dark-0">{createdLabel}</dd>
      </div>
      {#if durationLabel}
        <div class="flex items-center gap-1.5">
          <dt class="text-dark-2">Trained in</dt>
          <dd class="m-0 text-dark-0">{durationLabel}</dd>
        </div>
      {/if}
      {#if d.state !== 'training' && d.epochs.length > 0 && expiresLabel}
        <div class="flex items-center gap-1.5">
          <dt class="text-dark-2">Expires</dt>
          <dd class="m-0 {expiresSoon ? 'text-buzz' : 'text-dark-0'}">
            <studio-popover>
              <button slot="trigger" type="button" class="underline decoration-dotted underline-offset-2">
                {expiresLabel}
              </button>
              <p class="m-0 text-xs">Download or publish anything you want to keep.</p>
            </studio-popover>
          </dd>
        </div>
      {/if}
      <div class="flex items-center gap-1.5">
        <dt class="text-dark-2">Workflow</dt>
        <dd class="m-0 flex items-center gap-1.5 text-dark-0">
          <span class="max-w-[12ch] truncate" title={d.workflowId}>{d.workflowId}</span>
          <button
            type="button"
            onclick={copyWorkflowId}
            class="rounded px-1 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary {copied
              ? 'text-emerald-400'
              : 'text-primary hover:text-primary/80 hover:underline'}"
            title="Copy workflow ID"
          >
            {#if copied}<IconCheck size={12} stroke={2.5} class="mr-0.5 inline" />copied{:else}<IconCopy
                size={12}
                stroke={2}
                class="mr-0.5 inline"
              />copy{/if}
          </button>
        </dd>
      </div>
    </dl>
    <div class="mt-3 flex flex-wrap items-center gap-2 border-t border-dark-4 pt-3">
      <span class="w-full font-mono text-xs uppercase tracking-wider text-dark-2 sm:w-auto">Download</span>
      {#if archivableEpochs > 0}
        <civitai-button size="sm" variant="outline" disabled={archiving !== null}
          loading={archiving === 'weights'}
          onclick={() => downloadArchive('weights')}
          title="One zip with every ready checkpoint's weights">
          <span slot="left"><IconPackages size={14} stroke={2} /></span>
          {archiving === 'weights'
            ? 'Building archive…'
            : `All ${archivableEpochs} checkpoint${archivableEpochs === 1 ? '' : 's'} (.zip)`}
        </civitai-button>
      {/if}
      {#if samples.available}
        <civitai-button size="sm" variant="subtle" disabled={samples.zipping}
          loading={samples.zipping}
          onclick={() => samples.run()}
          title="Every checkpoint's sample images, each with its prompt as a .txt">
          <span slot="left"><IconPhoto size={14} stroke={2} /></span>
          {samples.zipping ? 'Zipping…' : 'Samples (.zip)'}
        </civitai-button>
      {/if}
      <civitai-button size="sm" variant="subtle" onclick={downloadSettings} title="The run's effective training configuration as JSON">
        <span slot="left"><IconFileDownload size={14} stroke={2} /></span>Settings (.json)
      </civitai-button>
      {#if extras.available}
        <civitai-button size="sm" variant="subtle" disabled={extras.working !== null}
          loading={extras.working === 'log'}
          onclick={() => extras.run('log')}
          title="The run's full training log as plain text">
          <span slot="left"><IconFileText size={14} stroke={2} /></span>
          {extras.working === 'log' ? 'Reading log…' : 'Log (.txt)'}
        </civitai-button>
        <civitai-button size="sm" variant="subtle" disabled={extras.working !== null}
          loading={extras.working === 'loss'}
          onclick={() => extras.run('loss')}
          title="Every logged step's loss and learning rate, the loss graph's data, as CSV">
          <span slot="left"><IconChartLine size={14} stroke={2} /></span>
          {extras.working === 'loss' ? 'Reading log…' : 'Loss (.csv)'}
        </civitai-button>
        <civitai-button size="sm" variant="subtle" disabled={extras.working !== null}
          loading={extras.working === 'all'}
          onclick={() => extras.run('all')}
          title="One zip with the samples, settings, training log and loss CSV">
          <span slot="left"><IconArchive size={14} stroke={2} /></span>
          {extras.working === 'all' ? 'Zipping…' : 'Extras (.zip)'}
        </civitai-button>
      {/if}
      {#if archiveError}
        <span class="font-mono text-xs text-red-400">{archiveError}</span>
      {/if}
      {#if samples.error}
        <span class="font-mono text-xs text-red-400">{samples.error}</span>
      {/if}
      {#if extras.error}
        <span class="font-mono text-xs text-red-400">{extras.error}</span>
      {/if}
      {#if archiveParts.length}
        <span class="basis-full font-mono text-xs text-dark-2">
          Too many files for one zip — download each part:
          {#each archiveParts as part, i (part.url)}
            <a href={part.url} target="_blank" rel="noopener" class="ml-2 text-primary hover:underline"
              >{i + 1} of {archiveParts.length}</a
            >
          {/each}
        </span>
      {/if}
      <EpochDownloadLinks epochs={oldestFirst} href={weightsHref} />
    </div>
  </header>
  </civitai-card>

  {#if d.state === 'training' && !d.queue}
    <civitai-card padding="md" with-border>
      <div class="mb-2 flex items-center justify-between text-sm">
        <span class="flex items-center gap-2 font-semibold text-dark-0">
          <span class="h-2 w-2 animate-pulse rounded-full bg-primary"></span>
          Training progress
        </span>
        <span class="font-mono text-dark-2">
          {progressPct}%{#if d.plannedEpochs} · checkpoint {completedEpochs} / {d.plannedEpochs}{/if}
        </span>
      </div>
      <civitai-progress value={progressPct} max={100}></civitai-progress>
    </civitai-card>
  {/if}

  {#if d.state === 'training' && d.queue}
    <TrainingQueueStatus queue={d.queue} />
  {:else if d.state === 'training' && d.liveTraceUrl}
    <!-- Key on the run, not the epoch: the panel persists across epoch switches (holding its last view) but
         resets cleanly when navigating to a different training. -->
    {#key d.workflowId}
      <TrainingTrace
        traceUrl={d.liveTraceUrl}
        plannedEpochs={d.plannedEpochs ?? null}
        {currentEpoch}
        startedAt={d.startedAt ?? null}
      />
    {/key}
  {/if}

  {#if d.traces.length}
    {#key d.workflowId}
      <LossGraph traces={d.traces} training={d.state === 'training'} />
    {/key}
  {/if}

  {#if d.state !== 'training' && d.traces.length}
    {#key d.workflowId}
      <RunLog traces={d.traces} name={d.name} base={d.base} />
    {/key}
  {/if}

  {#if d.state === 'review' || d.state === 'rejected' || d.state === 'unreviewed'}
    <ReviewStatusPanel
      kind={d.state}
      workflowId={d.workflowId}
      heldSince={d.heldSince}
    >
      {#if d.state === 'unreviewed' && d.dataset.length}
        <civitai-button class="mt-4" variant="outline" onclick={reuseDataset}>
          <span slot="left"><IconRepeat size={14} stroke={2} /></span>Try again with this dataset
        </civitai-button>
      {/if}
    </ReviewStatusPanel>
  {:else if d.state === 'failed'}
    <div class="rounded-xl border border-red-500/20 bg-red-500/5 p-8 text-center">
      <IconAlertTriangle size={32} stroke={1.75} class="mx-auto text-red-400" />
      <h2 class="mt-3 text-base font-semibold text-white">This training didn't complete</h2>
      <p class="mx-auto mt-1 max-w-md text-sm text-dark-2">
        No weights were produced. If Buzz was charged for this run it's refunded automatically — nothing
        to publish or download here.
      </p>
      {#if d.dataset.length}
        <civitai-button class="mt-4" variant="outline" onclick={reuseDataset}>
          <span slot="left"><IconRepeat size={14} stroke={2} /></span>Try again with this dataset
        </civitai-button>
      {/if}
    </div>
  {:else if d.epochs.length === 0}
    <div class="rounded-xl border border-dashed border-dark-4 bg-dark-6 p-10 text-center">
      {#if d.state === 'training'}
        <div class="flex items-center justify-center gap-2 text-sm font-medium text-primary">
          <span class="h-2.5 w-2.5 animate-pulse rounded-full bg-primary"></span>
          {d.queue ? 'Waiting to start' : 'Training in progress'}
        </div>
        <p class="mx-auto mt-2 max-w-md text-sm text-dark-2">
          {#if d.plannedEpochs}0 of {d.plannedEpochs} checkpoints so far — {/if}sample images and
          downloadable weights stream in here as each epoch finishes.
        </p>
      {:else}
        <p class="text-sm text-dark-2">No checkpoints yet. Samples appear here as the run produces them.</p>
      {/if}
    </div>
  {:else}
    {#if canCompare}
      <civitai-segmented-control
        class="self-start"
        size="sm"
        data={[
          { value: 'epoch', label: 'Epoch' },
          { value: 'compare', label: 'Compare epochs' },
        ]}
        value={mode}
        onchange={(e: Event) => {
          const v = (e.currentTarget as CivitaiSegmentedControl).value;
          if (v === 'epoch' || v === 'compare') mode = v;
        }}
      ></civitai-segmented-control>
    {/if}

    {#if showCompare}
      {#snippet compareGrid(ancestorRuns: TrainingDetail[])}
        <!-- Ancestor columns render oldest run first so the whole grid reads as one evolution
             left→right; each run's epoch numbers restart at 1, so the run name disambiguates. -->
        {@const ancestorCols = [...ancestorRuns]
          .reverse()
          .flatMap((run) =>
            [...run.epochs]
              .sort((a, b) => a.number - b.number)
              .map((epoch) => ({ run, epoch }))
          )}
        {#if ancestorRuns.length && ancestorCols.length === 0}
          <p class="mb-3 font-mono text-xs text-dark-2">
            No checkpoints in the earlier runs — showing this run only.
          </p>
        {/if}
        <div class="overflow-x-auto">
          <div
            class="grid gap-2"
            style="grid-template-columns: minmax(150px, 190px) repeat({ancestorCols.length +
              oldestFirst.length}, 116px)"
          >
            <div></div>
            {#each ancestorCols as col (`${col.run.workflowId}:${col.epoch.id}`)}
              <div
                class="flex items-center justify-center rounded border border-dashed border-dark-4 px-1.5 py-1 text-center text-xs font-semibold leading-tight text-dark-2"
                title="Epoch {col.epoch.number} of {col.run.name}"
              >
                <span class="truncate">epoch {col.epoch.number} · {col.run.name}</span>
              </div>
            {/each}
            {#each oldestFirst as epoch (epoch.id)}
              <button
                type="button"
                onclick={() => {
                  selectedId = epoch.id;
                  mode = 'epoch';
                }}
                class="flex items-center justify-center gap-1 rounded border px-1.5 py-1 text-xs font-semibold transition-colors {epoch ===
                recommended
                  ? 'border-buzz/30 text-buzz hover:bg-buzz/10'
                  : 'border-dark-4 text-dark-0 hover:border-dark-2 hover:bg-dark-5'}"
                title="Open epoch {epoch.number}"
              >
                {#if epoch === recommended}<IconStarFilled size={11} class="inline" />{/if}Epoch {epoch.number}
              </button>
            {/each}

            {#each promptLabels as prompt, r (r)}
              <div
                class="flex items-center gap-2 pr-2 text-xs leading-relaxed text-dark-2"
                title={prompt}
              >
                {@render sourceThumb(r)}
                <span class="line-clamp-4">{prompt}</span>
              </div>
              {#each ancestorCols as col (`${col.run.workflowId}:${col.epoch.id}`)}
                <!-- Beyond the ancestor's own slot count, "sample failed" would assert a failure for a
                     sample that run was never asked to generate — stay neutral there. -->
                <SampleImage
                  isVideo={col.run.isVideo}
                  isAudio={col.run.media === 'audio'}
                  url={col.epoch.samples[r] ?? null}
                  pending={r < col.epoch.samples.length ? col.run.state === 'training' : null}
                  alt="Epoch {col.epoch.number} of {col.run.name}, prompt {r + 1}"
                  class="opacity-80"
                />
              {/each}
              {#each oldestFirst as epoch (epoch.id)}
                {@const cellUrl = epoch.samples[r] ?? null}
                {#if cellUrl && d.media === 'audio'}
                  <SampleImage isAudio url={cellUrl} alt="Epoch {epoch.number}, prompt {r + 1}" />
                {:else if cellUrl}
                  <button
                    type="button"
                    onclick={() => openViewer(epoch, r)}
                    class="block w-full cursor-zoom-in rounded transition hover:ring-2 hover:ring-primary/50"
                    aria-label="Open Epoch {epoch.number}, prompt {r + 1}"
                  >
                    <SampleImage isVideo={d.isVideo} isAudio={d.media === 'audio'} url={cellUrl} alt="Epoch {epoch.number}, prompt {r + 1}" />
                  </button>
                {:else}
                  <SampleImage isVideo={d.isVideo} isAudio={d.media === 'audio'} url={null} pending={samplesPending} />
                {/if}
              {/each}
            {/each}
          </div>
        </div>
      {/snippet}
      <civitai-card padding="lg" with-border>
        <div class="mb-4 flex flex-wrap items-center gap-3">
          <p class="m-0 text-xs text-dark-2">
            Each prompt across every checkpoint — scan a row to see how a sample evolved. Click a checkpoint
            to open and download it.
          </p>
          {#if d.sourceWorkflowId}
            <civitai-button
              class="ml-auto"
              size="sm"
              variant={showLineage ? 'light' : 'outline'}
              aria-pressed={showLineage}
              onclick={() => (showLineage = !showLineage)}
            >
              <span slot="left"><IconRepeat size={12} stroke={2} /></span>{showLineage
                ? 'Hide earlier runs'
                : 'Include earlier runs'}
            </civitai-button>
          {/if}
        </div>
        {#if ancestors}
          {#await ancestors}
            {@render compareGrid([])}
            <p class="mt-3 font-mono text-xs text-dark-2">Loading earlier runs…</p>
          {:then chain}
            {@render compareGrid(chain)}
          {:catch err}
            {@render compareGrid([])}
            <p class="mt-3 flex items-center gap-2 font-mono text-xs text-red-400">
              Couldn't load earlier runs: {err instanceof Error ? err.message : String(err)}
              <civitai-button variant="outline" size="sm" onclick={() => (lineageVersion += 1)}>Retry</civitai-button>
            </p>
          {/await}
        {:else}
          {@render compareGrid([])}
        {/if}
      </civitai-card>
    {:else if featured}
      <civitai-card padding="lg" with-border>
        <div class="mb-4 flex flex-wrap items-center gap-3">
          <div class="flex items-baseline gap-2">
            <h2 class="m-0 text-lg font-semibold text-white">Epoch {featured.number}</h2>
            {#if featured === recommended}
              <studio-popover>
                <button
                  slot="trigger"
                  type="button"
                  class="rounded-full bg-buzz/15 px-2.5 py-0.5 text-xs font-semibold text-buzz"
                >
                  <IconStarFilled size={10} class="mr-0.5 inline" />Recommended
                </button>
                <p class="m-0 max-w-[280px] text-xs">
                  This epoch has had the most training time applied to it and, in most cases, is
                  the best choice. Models made with smaller datasets may overbake at high training
                  time, so a lower epoch can be better.
                </p>
              </studio-popover>
            {/if}
          </div>
          {#if featured.modelUrl}
            {@const gen = epochGenerateLink(featured)}
            <div class="flex flex-wrap items-center gap-2 sm:ml-auto sm:justify-end">
              {#if gen}
                {@render epochGenerate(
                  gen,
                  LINK_OUTLINE,
                  'inline-flex h-[30px] items-center gap-1.5 rounded-md border border-dark-4 px-3 text-sm font-semibold',
                  14
                )}
              {/if}
              <a
                href={weightsHref(featured)}
                download
                class={LINK_FILLED}
              >
<IconDownload size={14} stroke={2} class="mr-1 inline" />Download weights
              </a>
              {#if gen}
                <p class="m-0 basis-full text-xs text-dark-2 sm:text-right">
                  {UNPUBLISHED_EPOCH_RATING_NOTE}
                </p>
              {/if}
            </div>
          {:else}
            <span
              class="ml-auto rounded border border-dark-4 px-3 py-1.5 font-mono text-xs text-dark-2"
            >
              Weights not ready
            </span>
          {/if}
        </div>

        <!-- Pin the epoch once something plays: a newly finished epoch becoming `recommended` would
             otherwise swap the playing sample for a different file. -->
        <div
          class="grid grid-cols-1 gap-4 {d.media === 'audio' ? '' : 'sm:grid-cols-3'}"
          onplaycapture={() => (selectedId ??= featured.id)}
        >
          {#each promptLabels as prompt, i (i)}
            {@const featuredUrl = featured.samples[i] ?? null}
            <figure class="m-0 flex flex-col gap-2">
              {#if featuredUrl && d.media === 'audio'}
                <SampleImage isAudio url={featuredUrl} alt="Epoch {featured.number} sample {i + 1}" />
              {:else if featuredUrl}
                <button
                  type="button"
                  onclick={() => openViewer(featured, i)}
                  class="block w-full cursor-zoom-in rounded transition hover:ring-2 hover:ring-primary/50"
                  aria-label="Open Epoch {featured.number} sample {i + 1}"
                >
                  <SampleImage isVideo={d.isVideo} isAudio={d.media === 'audio'} url={featuredUrl} alt="Epoch {featured.number} sample {i + 1}" />
                </button>
              {:else}
                <SampleImage isVideo={d.isVideo} isAudio={d.media === 'audio'} url={null} pending={samplesPending} />
              {/if}
              <figcaption class="flex items-start gap-2 text-xs leading-relaxed text-dark-2" title={prompt}>
                {@render sourceThumb(i)}
                <span>{prompt}</span>
              </figcaption>
            </figure>
          {/each}
        </div>

        <!-- Only what the payload actually carries: legacy runs stamp a weights size; ai-toolkit
             epochs carry no size and no per-epoch timestamps, so this hides rather than guess. -->
        {#if featured.sizeBytes != null}
          <details class="mt-4 self-start">
            <summary
              class="cursor-pointer select-none font-mono text-xs text-dark-2 transition-colors hover:text-dark-0"
            >
              More about this epoch
            </summary>
            <dl class="mt-2 flex flex-wrap gap-x-8 gap-y-1 rounded-md border border-dark-4 bg-dark-7 px-3 py-2 font-mono text-xs">
              <div class="flex items-center gap-1.5">
                <dt class="text-dark-2">Weights file size</dt>
                <dd class="m-0 text-dark-0">{formatBytes(featured.sizeBytes)}</dd>
              </div>
            </dl>
          </details>
        {/if}
      </civitai-card>

      {#if newestFirst.length > 1}
        <div>
          <h3 class="mb-3 text-sm font-semibold text-dark-0">
            Checkpoints
            <span class="ml-1 font-mono text-xs font-normal text-dark-2">
              pick one to preview and download
            </span>
          </h3>
          <!-- The featured epoch states the limit next to its Generate; when it has no weights, a card's
               Generate is the only one on the page and a tooltip never shows on touch. -->
          {#if !(featured?.modelUrl && epochGenerateLink(featured)) && newestFirst.some((e) => epochGenerateLink(e))}
            <p class="-mt-1 mb-3 text-xs text-dark-2">{UNPUBLISHED_EPOCH_RATING_NOTE}</p>
          {/if}
          <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {#each newestFirst as epoch (epoch.id)}
              {@const isSelected = epoch === featured}
              {@const gen = epochGenerateLink(epoch)}
              <!-- The whole card is the select button, so the per-epoch Generate link can't nest
                   inside it — it overlays the header's right slot from a relative wrapper. -->
              <div class="relative">
                <button
                  type="button"
                  onclick={() => (selectedId = epoch.id)}
                  aria-pressed={isSelected}
                  class="h-full w-full rounded-md border p-3 text-left transition-colors {isSelected
                    ? 'border-primary bg-primary/5 ring-1 ring-primary/40'
                    : 'border-dark-4 bg-dark-7 hover:border-dark-3'}"
                >
                  <div class="mb-2.5 flex items-center gap-2">
                    <span class="text-sm font-bold text-dark-0">Epoch {epoch.number}</span>
                    {#if epoch === recommended}
                      <IconStarFilled size={12} class="text-buzz" />

                    {/if}
                    {#if !gen}
                      <span class="ml-auto font-mono text-xs text-dark-2">
                        {epoch.modelUrl ? 'weights ready' : 'no weights'}
                      </span>
                    {/if}
                  </div>
                  {#if d.media === 'audio'}
                    <!-- A player can't live inside this select button; the featured view plays them. -->
                    {@const heard = epoch.samples.filter(Boolean).length}
                    <span class="font-mono text-xs text-dark-2">
                      {heard} audio sample{heard === 1 ? '' : 's'} · select to listen
                    </span>
                  {:else}
                    <div class="grid grid-cols-3 gap-1.5">
                      {#each promptLabels as _, si (si)}
                        <SampleImage
                          isVideo={d.isVideo}
                          url={epoch.samples[si] ?? null}
                          pending={samplesPending}
                          alt="Epoch {epoch.number} preview {si + 1}"
                        />
                      {/each}
                    </div>
                  {/if}
                </button>
                {#if gen}
                  <span class="absolute right-2 top-2">
                    {@render epochGenerate(
                      gen,
                      'inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      'inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs font-medium',
                      12,
                      `Generate with epoch ${epoch.number}. ${UNPUBLISHED_EPOCH_RATING_NOTE}`
                    )}
                  </span>
                {/if}
              </div>
            {/each}
          </div>
        </div>
      {/if}
    {/if}

    {#if publishTarget && runComplete}
      <civitai-card id="train-further" padding="lg" with-border>
        <div class="grid items-center gap-x-6 gap-y-3 md:grid-cols-[minmax(0,1fr)_auto]">
          <div class="min-w-0">
            <h3 class="m-0 flex items-center gap-1.5 text-base font-semibold text-white">
              <IconRepeat size={16} stroke={2} class="text-dark-2" />Train further
            </h3>
            <p class="mt-1 text-[13px] text-dark-2">
              Don't love the progression yet? Continue from the
              <IconStarFilled size={11} class="inline text-buzz" /> recommended checkpoint (epoch {publishTarget.number})
              with more training — same dataset and settings, starts a new run. Each checkpoint is a
              save point along the way, not one pass over your images.
            </p>
          </div>
          <div class="flex flex-col gap-1.5 md:items-end">
            <div class="flex flex-wrap items-center gap-2">
              <civitai-number-input
                class="flex-row items-center gap-2 [&::part(control)]:w-16 [&::part(label)]:whitespace-nowrap [&::part(label)]:font-normal [&::part(label)]:text-dark-1"
                label="Add checkpoints"
                min="1"
                max="20"
                value={String(furtherEpochs)}
                disabled={confirming || continuing}
                oninput={(e: Event) =>
                  (furtherEpochs = (e.currentTarget as CivitaiNumberInput).valueAsNumber ?? '')}
              ></civitai-number-input>
              {#if confirming}
                <civitai-button
                  loading={continuing}
                  onclick={doTrainFurther}
                  disabled={continuing || quote?.cost == null}
                >
                  {#if continuing}Starting…{:else}Confirm{#if quote?.cost != null}
                      <span class="ml-1 inline-flex items-center"
                        >— <IconBoltFilled size={13} stroke={2} class="mx-0.5 inline" />{quote.cost.toLocaleString()}</span
                      >{/if}{/if}
                </civitai-button>
                <civitai-button variant="outline" onclick={() => (confirming = false)} disabled={continuing}>
                  Cancel
                </civitai-button>
              {:else}
                <civitai-button onclick={() => (confirming = true)}>Train further</civitai-button>
              {/if}
            </div>
            <BlueFirstNote />
            <div class="font-mono text-xs text-dark-2">
              {#if quoteError}
                <span class="text-red-400">{quoteError}</span>
              {:else if quote?.cost != null}
                {@const spend = furtherSpend}
                Costs <span class="text-buzz"
                  ><IconBoltFilled size={10} stroke={2} class="mb-px inline" />{quote.cost.toLocaleString()}</span
                >{#if quote.eta} · {quote.eta}{/if} · spends Buzz on confirm{#if spend}
                  · <span class="text-buzz"
                    >{spend.amount.toLocaleString()}
                    {spend.uncertain ? 'may come' : ''} from {spend.currency === 'green'
                      ? 'Green'
                      : 'Yellow'}</span
                  >{/if}
              {:else if quote}
                <span class="text-red-400">Could not price this</span>
              {:else}
                pricing…
              {/if}
            </div>
            {#if furtherMature > 0 && hostConfig().isPaidMember !== true && buzzMode.blueFirst}
              <p class="max-w-sm text-xs leading-snug text-dark-2">
                Without a membership, mature sample images from runs paid with
                <span class="text-blue-400">Blue</span> Buzz are blurred. Turn off Spend Blue first to
                pay in <span class="text-yellow-400">Yellow</span> and see them.
              </p>
            {/if}
          </div>
        </div>
        {#if continueError}
          <p class="mt-2 font-mono text-xs text-red-400">{continueError}</p>
        {/if}
      </civitai-card>
    {/if}

    {#snippet publishPanel(link: ReturnType<typeof hostLink> | null)}
      {#if publishUrl() || link}
        <civitai-card padding="lg" with-border>
        <div class="flex flex-wrap items-center gap-3">
          {#if d.state === 'published'}
            <!-- State first, link second: a published run must never fall through to a Publish CTA —
                 older runs carry `published` without `modelId`, and a host may omit modelPageUrl. -->
            {#if link}
              <a {...link} class={LINK_FILLED}>
                <IconExternalLink size={14} stroke={2} />View your model page
              </a>
            {/if}
            <p class="m-0 font-mono text-xs text-dark-2">
              This run was published as a model on Civitai.
            </p>
          {:else if publishLink && publishEpoch}
            <div class="flex w-full flex-col gap-2 border-b border-dark-4 pb-3">
              <civitai-checkbox
                label="I have the right, or the rightholder’s explicit permission, to redistribute these files"
                checked={ownRights}
                onchange={(e: Event) => setOwnRights((e.currentTarget as CivitaiCheckbox).checked)}
              ></civitai-checkbox>
              <civitai-checkbox
                label="Share my dataset with the published model"
                checked={shareDataset}
                disabled={!ownRights}
                onchange={(e: Event) => setShareDataset((e.currentTarget as CivitaiCheckbox).checked)}
              ></civitai-checkbox>
              <p class="m-0 text-xs text-dark-2">
                Shared datasets can be downloaded from the model page once it's published.
                {#if dataPolicyUrl}
                  See the <a
                    href={dataPolicyUrl}
                    target="_blank"
                    rel="noopener"
                    class="text-blue-400 underline">dataset storage policy</a
                  >.
                {/if}
              </p>
            </div>
            <a {...publishLink} class={LINK_FILLED}>
              <IconUpload size={14} stroke={2} />Publish a model page
            </a>
            {#if publishVersionLink && !link}
              <a {...publishVersionLink} class={LINK_OUTLINE}>
                <IconVersions size={14} stroke={2} />Add as a new version
              </a>
            {/if}
            {#if link}
              <a {...link} class={LINK_OUTLINE}>
                <IconExternalLink size={14} stroke={2} />View draft
              </a>
              <p class="m-0 font-mono text-xs text-dark-2">
                You already have a draft model page for this run — publishing picks up where you left
                off, or open the draft directly.
              </p>
            {:else}
              <p class="m-0 font-mono text-xs text-dark-2">
                Creates a draft model page on Civitai from epoch {publishEpoch.number}{publishEpoch ===
                recommended
                  ? ' (recommended)'
                  : ''}{publishVersionLink
                  ? ', or a draft version on one of your existing models'
                  : ''} — you review, finish, and publish it there. Nothing goes public until you do.
              </p>
            {/if}
          {:else if link}
            <!-- A draft exists but there's nothing to publish from here — the weights expired, or
                 this host has no publish surface. The draft link must not hide behind either. -->
            <a {...link} class={LINK_OUTLINE}>
              <IconExternalLink size={14} stroke={2} />View draft
            </a>
            <p class="m-0 font-mono text-xs text-dark-2">
              You have a draft model page for this run on Civitai.
            </p>
          {:else}
            <civitai-button size="sm" disabled>Publish a model page</civitai-button>
            <p class="m-0 font-mono text-xs text-dark-2">
              Available once a checkpoint with downloadable weights is ready.
            </p>
          {/if}
        </div>
        </civitai-card>
      {/if}
    {/snippet}
    <!-- Pending or a failed check keeps the link: hiding a real draft is worse than a stale one. -->
    {#if modelLive}
      {#await modelLive}
        {@render publishPanel(modelLink)}
      {:then live}
        {@render publishPanel(live ? modelLink : null)}
      {:catch}
        {@render publishPanel(modelLink)}
      {/await}
    {:else}
      {@render publishPanel(modelLink)}
    {/if}
  {/if}

  {#if d.dataset.length}
    <!-- Below the epochs — the results are the point; the dataset is a reference. Open while training (when
         there are no epochs yet), collapsed once finished. -->
    <details
      bind:open={() => datasetOpen ?? d.state === 'training', (v) => (datasetOpen = v)}
      class="overflow-hidden rounded-xl border border-dark-4 bg-dark-6"
    >
      <summary
        class="flex cursor-pointer select-none flex-wrap items-center gap-x-2 gap-y-2.5 whitespace-nowrap px-5 py-3 text-sm font-semibold text-dark-0 hover:bg-dark-5/40 [&::-webkit-details-marker]:hidden"
      >
        <IconPhoto size={16} stroke={2} class="text-dark-2" />
        Training data
        <span class="font-mono text-xs font-normal text-dark-2">
          {pairDataset
            ? `${pairCount} ${pairCount === 1 ? 'pair' : 'pairs'}`
            : mediaCount(d.dataset.length, d.media)}
        </span>
        <span class="ml-auto flex items-center gap-1.5 max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:gap-2">
          <civitai-button
            size="sm"
            variant="subtle"
            title="Start a new training with this dataset"
            onclick={(e: Event) => {
              e.preventDefault();
              void reuseDataset();
            }}
          >
            <span slot="left"><IconRepeat size={13} stroke={2} /></span>Train again
          </civitai-button>
          <civitai-button
            size="sm"
            variant="subtle"
            title="Download images + captions as a .zip"
            loading={downloading}
            disabled={downloading}
            onclick={(e: Event) => {
              e.preventDefault();
              void downloadDataset();
            }}
          >
            <span slot="left"><IconArchive size={13} stroke={2} /></span>{downloading ? 'Zipping…' : 'Download'}
          </civitai-button>
          {#if downloadError}
            <span class="whitespace-normal font-mono text-xs text-red-400 max-sm:col-span-2">{downloadError}</span>
          {/if}
        </span>
      </summary>
      <div class="grid grid-cols-3 gap-3 border-t border-dark-4 p-5 sm:grid-cols-4 md:grid-cols-6">
        {#each d.dataset as item, i (item.air + i)}
          {@const src = datasetSrc(item.air)}
          <figure class="m-0 flex flex-col gap-1">
            <div class="relative">
              {#if src}
                <img
                  src={src}
                  alt={item.caption || `dataset image ${i + 1}`}
                  class="aspect-square w-full rounded bg-dark-7 object-cover ring-1 ring-inset ring-dark-4/60"
                />
              {:else}
                <div class="aspect-square w-full rounded bg-dark-7 ring-1 ring-inset ring-dark-4/60"></div>
              {/if}
              <RatingBadge level={datasetRatings[item.air]} class="absolute bottom-1.5 left-1.5" />
            </div>
            {#if item.caption}
              <figcaption
                class="line-clamp-2 font-mono text-xs leading-snug text-dark-2"
                title={item.caption}
              >
                {item.caption}
              </figcaption>
            {/if}
          </figure>
        {/each}
      </div>
    </details>
  {/if}
</section>

{#if viewer}
  <SampleViewer
    epochs={newestFirst}
    prompts={promptLabels}
    isVideo={d.isVideo}
    epochIndex={viewer.epochIndex}
    sampleIndex={viewer.sampleIndex}
    onClose={() => (viewer = null)}
  />
{/if}
