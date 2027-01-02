<script lang="ts">
  import AppealLinkNotice from '$lib/components/AppealLinkNotice.svelte';
  import { IMAGE_APPEALS_PATH } from '$lib/tickets/appeals';
  import AgentBadge from '$lib/components/AgentBadge.svelte';
  import { enhance } from '$app/forms';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { untrack } from 'svelte';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { optimisticEnhancer } from '$lib/form-action';
  import { SelectionSet } from '@civitai/ui/hooks/selection-set.svelte.js';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import * as Popover from '@civitai/ui/components/ui/popover/index.js';
  import ImageQueueGrid from '$lib/components/ImageQueueGrid.svelte';
  import AgeBadge from '$lib/components/AgeBadge.svelte';
  import MatureRestrictedBadge from '$lib/components/MatureRestrictedBadge.svelte';
  import QueueHeader from './QueueHeader.svelte';
  import QueueSelectionBar from './QueueSelectionBar.svelte';
  import ReviewActions from './ReviewActions.svelte';
  import AppealActions from './AppealActions.svelte';
  import { WITHHELD_REFUSED, withheldAppealsNote } from '$lib/held-media';
  import type { RulingDraft } from '$lib/components/RulingForm.svelte';
  import type { ResolutionVerdict } from '@civitai/shared/resolution-reasons';
  import PromptHighlight from '$lib/components/PromptHighlight.svelte';
  import { page } from '$app/state';
  import { clearPaging } from '$lib/paging';
  import {
    csamCaptureReportUrl,
    csamReportUrl,
    imageLookupUrl,
    modelLookupUrl,
    userLookupUrl,
  } from '$lib/entity-url';
  import { coverOfSongLabel } from '$lib/music/song-tos';
  import type { FeedbackCaptureStamp } from '$lib/server/image-review.service';
  import QueueGroupTabs from './QueueGroupTabs.svelte';
  import { isFlagOnlyRemaining, removedTitle } from '$lib/image-review';
  import { ReportEntity, reportDetailEntries, reportedPlacementId } from '$lib/reports';
  import LastWorked from '$lib/components/report-queue/LastWorked.svelte';
  import StickerPlacementRemove from '$lib/components/report-queue/StickerPlacementRemove.svelte';
  import type { ImageQueueData } from '$lib/server/image-queue';
  import { denied } from '$lib/permissions';
  import { offersClearMinor } from '$lib/minor-verdict';

  // Every image queue's page: the review queues under `/images/<view>` and the reported-image queue at
  // `/reports/image`. Which one is `data.kind`; the route only loads it and names it.
  let {
    data,
    form,
  }: {
    /** `canAct` is `/reports/image`'s: reaching it is the shared Reports grant, acting needs the
     *  `image.moderate` action grant.
     *  The `/images` queues gate both on the page, so they leave it out and can act. */
    data: ImageQueueData & { title: string; civitaiUrl: string; canAct?: boolean };
    form: {
      error?: string;
      held?: string;
      imageId?: number;
      heldImageIds?: number[];
      alreadyRemoved?: string;
      closedReportIds?: number[];
      notMoved?: string;
      /** A refusal one card shows itself (a song's rating), so the page does not repeat it. */
      ratedImageId?: number;
    } | null;
  } = $props();

  // The report queue rules on reports, so its verdicts are report statuses. Everywhere else the
  // verdict is about the image.
  const reported = $derived(data.kind === 'reported');
  const canAct = $derived(data.canAct ?? true);
  const acceptedVerdict = $derived(reported ? 'Unactioned' : 'Accepted');

  // CARD KEY → verdict label; optimistic (dims the card + shows the outcome) and cleared on a new page.
  //
  // Keyed like `keyOf` and `selected`, i.e. by report id on the reported queue, NOT by image id. That
  // queue returns one row PER REPORT (`getReportedImageQueue`), so an image with two open reports has
  // two cards — keying on the image marked both when one was actioned, and the sibling report read as
  // handled and got skipped.
  const acted = new SvelteMap<string | number, string>();
  const keyOfItem = (item: { id: number; report?: { id: number } }) => item.report?.id ?? item.id;
  const verdictOf = (item: { id: number; report?: { id: number } }) => acted.get(keyOfItem(item));
  // A removal held for a second moderator (see `removal-hold`) replaces the optimistic "Removed" on
  // every card of that image, and keeps it after the next action replaces `form`.
  $effect(() => {
    if (!form?.held) return;
    const held = new Set(form.heldImageIds ?? (form.imageId ? [form.imageId] : []));
    for (const item of untrack(() => data.items))
      if (held.has(item.id)) acted.set(keyOfItem(item), 'Held for confirmation');
  });
  // A report on an image a moderator already removed is closed, not ruled on: its card says so.
  $effect(() => {
    for (const id of form?.closedReportIds ?? []) acted.set(id, 'Closed: already removed');
  });
  // imageId → appeal resolution message (bound to each appeal card's textarea).
  const messages = new SvelteMap<number, string>();
  const drafts = new SvelteMap<number, RulingDraft<ResolutionVerdict<'appeal'>>>();
  // Multiselect: selected card keys (image id, or report id on the reported queue).
  const selected = new SelectionSet<string | number>();
  // Ratings set on this page, by image: a rating write does not reload the queue, and the minor queue's
  // plain Accept is named for the level it will act on.
  const ratedLevels = new SvelteMap<number, number>();
  $effect(() => {
    data.items;
    ratedLevels.clear();
    acted.clear();
    messages.clear();
    drafts.clear();
    selected.clear();
  });

  const selectable = $derived(
    data.items.filter((i) => !('restricted' in i && i.restricted) && !('secondReview' in i && i.secondReview))
  );
  const itemKeys = $derived(selectable.map((i) => ('report' in i ? i.report.id : i.id)));

  const selectedItems = $derived(
    selectable.filter((i) => selected.has('report' in i ? i.report.id : i.id))
  );
  // Deduped: two selected reports on one image are two cards but one image, and the action would
  // otherwise be posted `5,5` and report twice the work it did.
  const selectedImageIds = $derived([...new Set(selectedItems.map((i) => i.id))].join(','));
  // The images Accept and Remove act on: a card with only its review flag left takes neither.
  const verdictImageIds = $derived(
    [
      ...new Set(
        selectedItems
          .filter((i) => !('ingestion' in i && 'needsReview' in i && isFlagOnlyRemaining(i)))
          .map((i) => i.id)
      ),
    ].join(',')
  );
  const verdictLevels = $derived(
    data.view === 'minor'
      ? [
          ...new Map(
            selectedItems
              .filter((i) => !('ingestion' in i && 'needsReview' in i && isFlagOnlyRemaining(i)))
              .map((i) => [i.id, ratedLevels.get(i.id) ?? i.nsfwLevel ?? 0])
          ).values(),
        ]
      : []
  );
  // Judged by the loaded rating: `ownerSelfFlagged` is only true for an image already R+ at load, so
  // an image re-rated up to R+ here still needs the explicit clear.
  const verdictNeedsClear = $derived(
    data.view === 'minor' &&
      selectedItems.some((i) => offersClearMinor([i.nsfwLevel ?? 0], 'ownerSelfFlagged' in i && !!i.ownerSelfFlagged))
  );
  /** The selection bar rated every verdict image at once; `null` rolls back to what each had before. */
  let batchRollback: Map<number, number | undefined> | undefined;
  function rateBatch(level: number | null) {
    const ids = verdictImageIds ? verdictImageIds.split(',').map(Number) : [];
    if (level == null) {
      for (const [id, prior] of batchRollback ?? [])
        if (prior === undefined) ratedLevels.delete(id);
        else ratedLevels.set(id, prior);
      batchRollback = undefined;
      return;
    }
    batchRollback = new Map(ids.map((id) => [id, ratedLevels.get(id)]));
    for (const id of ids) ratedLevels.set(id, level);
  }
  const verdictFlags = $derived(
    JSON.stringify(
      Object.fromEntries(
        selectedItems
          .filter((i) => !('ingestion' in i && 'needsReview' in i && isFlagOnlyRemaining(i)))
          .flatMap((i) => ('needsReview' in i ? [[i.id, i.needsReview ?? null]] : []))
      )
    )
  );
  const selectedReportIds = $derived(
    selectedItems
      .map((i) => ('report' in i ? i.report.id : 0))
      .filter(Boolean)
      .join(',')
  );

  const bulkSubmit = optimisticEnhancer(({ action, formData }) => {
    // The CARD keys the bar acted on. `reportIds` on the reported queue, `imageIds` elsewhere — reading
    // `imageIds` there would mark every card sharing an image, including reports nobody ruled on.
    const ids = String(formData.get(reported ? 'reportIds' : 'imageIds') ?? '')
      .split(',')
      .map(Number)
      .filter(Boolean);
    const verdict = action.search.includes('bulkAccept')
      ? acceptedVerdict
      : action.search.includes('bulkBlock')
        ? 'Removed'
        : formData.get('status') === 'Approved'
          ? 'Approved'
          : 'Rejected';
    for (const id of ids) acted.set(id, verdict);
    selected.clear();
    // The whole batch reverts together: a rejected bulk action changed nothing, and marking any of it
    // handled hides every one of those images from the moderator working the queue.
    return () => {
      for (const id of ids) acted.delete(id);
    };
  });

  const submit = optimisticEnhancer(({ action, formData }) => {
    // Same rule as the bulk bar: the card, not the image.
    const key = Number(formData.get('reportId') ?? formData.get('imageId'));
    const a = action.search;
    const verdict = a.includes('dismissFlag')
      ? 'Dismissed'
      : a.includes('restoreFlagged')
        ? 'Restored'
      : a.includes('dismissFromQueue')
        ? 'Dismissed, flag kept'
        : a.includes('accept')
          ? acceptedVerdict
          : a.includes('block')
            ? 'Removed'
            : formData.get('status') === 'Approved'
              ? 'Approved'
              : 'Rejected';
    acted.set(key, verdict);
    return () => acted.delete(key);
  });

  // Optimistically-unpublished parent Model3D ids (the thumbnail affordance).
  const unpublishedModel3ds = new SvelteSet<number>();
  const unpublishSubmit: SubmitFunction = ({ formData }) => {
    unpublishedModel3ds.add(Number(formData.get('model3dId')));
    return async ({ update }) => update({ invalidateAll: false });
  };

  const cardClass = (item: { id: number; report?: { id: number } }) =>
    acted.has(keyOfItem(item)) ? 'opacity-60' : '';

  const fmt = (d: Date | string | null) => (d ? new Date(d).toLocaleDateString() : '');

  // camelCase / snake_case enum → "Title Case" (the main app's getDisplayName/splitUppercase).
  const formatEnum = (s: string) =>
    s
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/_/g, ' ')
      .replace(/^\w/, (c) => c.toUpperCase());
</script>

{#if !canAct}
  <p class="mb-3 text-sm text-dark-2">
    Read-only: {denied('image.moderate')} It is granted on <a href="/admin" class="link"><code>/admin</code></a>.
  </p>
{/if}

{#if data.kind === 'reported' && data.singleReport}
  <p class="mb-3 text-sm text-dark-2">
    Showing report #{data.singleReport} only.
    <a href="/reports/image" class="link">Back to the queue</a>
  </p>
{/if}

{#if form?.held}
  <div
    class="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm text-amber-200"
    role="status"
  >
    {form.held}
    <a href="/images/re-removals" class="link ml-1">Open Re-removals</a>
  </div>
{/if}

{#if form?.alreadyRemoved || form?.notMoved}
  <div
    class="mb-3 rounded-md border border-sky-500/40 bg-sky-500/10 px-4 py-2 text-sm text-sky-200"
    role="status"
  >
    {[form.alreadyRemoved, form.notMoved].filter(Boolean).join(' ')}
  </div>
{/if}

{#if form?.error && form.ratedImageId == null}
  <div
    class="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm text-red-200"
    role="alert"
  >
    {form.error}
  </div>
{/if}

<QueueHeader
  title={data.title}
  level={data.level}
  tagIds={data.tagIds}
  excludedTagIds={data.excludedTagIds}
  tagOptions={data.tagOptions}
  {itemKeys}
  {selected}
  agentFilter={data.kind === 'reported' ? data.agentFilter : null}
>
  {#snippet meta()}
    {#if reported}<LastWorked entity={ReportEntity.Image} />{/if}
  {/snippet}
</QueueHeader>

{#if data.marksUnread}
  <div
    class="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm text-red-200"
    role="alert"
  >
    Could not read which images are for a second reviewer only.
    {data.view === 'minor'
      ? 'This queue may not be empty: it lists nothing until this works again.'
      : 'Any image here may be one.'}
    Please tell the dev team.
  </div>
{/if}

{#if data.view === 'csam'}
  {@const filteredUserId = data.kind === 'review' ? data.userId : null}
  <div class="mb-3 flex flex-wrap items-center gap-3 text-sm">
    <QueueGroupTabs view="csam" active="all" level={data.level} />
    {#if filteredUserId}
      <span class="text-dark-2">
        One user's images (#{filteredUserId}).
        <a href={csamReportUrl(data.civitaiUrl, filteredUserId)} target="_blank" rel="noreferrer" class="link">Report page</a>
        · <a href={`/images/csam?by=user&level=${data.level}`} class="link">Back to users</a>
      </span>
    {/if}
  </div>
{/if}

{#if data.view === 'poi'}
  {@const filteredModel = data.kind === 'review' ? data.model : null}
  <div class="mb-3 flex flex-wrap items-center gap-3 text-sm">
    <QueueGroupTabs view="poi" active="all" level={data.level} />
    {#if filteredModel}
      <span class="text-dark-2">
        {#if filteredModel.id === 'none'}
          Images with no linked model.
        {:else}
          Images made with
          <a href={modelLookupUrl(filteredModel.id)} class="link">{filteredModel.name ?? `model #${filteredModel.id}`}</a>.
        {/if}
        <a href={`/images/poi?by=model&level=${data.level}`} class="link">Back to models</a>
      </span>
    {/if}
  </div>
{/if}

{#if data.kind === 'review' || data.kind === 'review-highlight'}
  {@const capturesHref = (() => {
    const url = new URL(page.url);
    clearPaging(url.searchParams);
    if (data.capturesOnly) url.searchParams.delete('captures');
    else url.searchParams.set('captures', '1');
    return `${url.pathname}${url.search}`;
  })()}
  {@const secondHref = (() => {
    const url = new URL(page.url);
    clearPaging(url.searchParams);
    if (data.secondOnly) url.searchParams.delete('second');
    else url.searchParams.set('second', '1');
    return `${url.pathname}${url.search}`;
  })()}
  <div class="mb-3 flex flex-wrap items-center gap-2 text-sm">
    <a
      href={capturesHref}
      class="rounded-full border px-3 py-0.5 text-xs {data.capturesOnly
        ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
        : 'border-border text-dark-2 hover:text-foreground'}">Feedback captures</a
    >
    {#if data.view === 'minor'}
      <a
        href={secondHref}
        class="rounded-full border px-3 py-0.5 text-xs {data.secondOnly
          ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
          : 'border-border text-dark-2 hover:text-foreground'}">Second reviewer only</a
      >
      {#if !data.secondOnly}
        <span class="text-xs text-dark-2">Images for a second reviewer are left out of this view.</span>
      {/if}
    {/if}
  </div>
{/if}

{#snippet userHeader(item: {
  userId: number;
  username: string | null;
  profilePicture?: boolean | null;
  ownerAskedReview?: boolean;
  capture?: FeedbackCaptureStamp | null;
  secondReview?: boolean;
  modelRestricted: boolean;
  coverOf?: { songId: number; title: string | null } | null;
})}
  {#if item.secondReview}
    <Badge class="w-fit bg-violet-500/15 text-violet-300">Second reviewer only</Badge>
  {/if}
  {#if item.coverOf}
    <!-- A song's cover reviewed on its own: the song it belongs to is one click away. -->
    <a href={imageLookupUrl(item.coverOf.songId)} class="link w-fit text-xs">{coverOfSongLabel(item.coverOf)}</a>
  {/if}
  {#if item.capture}
    <!-- A capture's owner is a system account and its reporter is not its subject: never a profile. -->
    <div class="truncate text-xs text-muted-foreground">
      Feedback page capture · reporter
      {#if item.capture.reporterUsername}@{item.capture.reporterUsername}{:else}#{item.capture.reporterId ?? '?'}{/if}
      (reporter, not subject)
      {#if item.capture.feedbackId != null}
        · <a href={`/feedback/${item.capture.feedbackId}`} class="link">report #{item.capture.feedbackId}</a>
      {/if}
    </div>
  {:else}
  <div class="flex items-center gap-1.5">
    <!-- On the report queue a username is the start of an investigation, not a profile visit, so it
         goes to User Lookup. The other queues rule on one image and the profile is the useful page. -->
    <a
      href={reported && item.username
        ? userLookupUrl(item.username)
        : `${data.civitaiUrl}/user/${item.username}`}
      target={reported && item.username ? undefined : '_blank'}
      rel="noreferrer"
      class="truncate text-xs text-muted-foreground hover:text-foreground"
    >
      {item.username ?? `[deleted] #${item.userId}`}
    </a>
    {#if item.profilePicture}
      <Badge class="shrink-0 bg-indigo-500/15 text-indigo-400">Avatar</Badge>
    {/if}
    {#if item.ownerAskedReview}
      <Badge class="shrink-0 bg-amber-500/15 text-amber-400">Owner asked for review</Badge>
    {/if}
  </div>
  {/if}
  <MatureRestrictedBadge restricted={item.modelRestricted} />
{/snippet}

<!-- Accept / Remove for the review queues, Unaction / Remove for the reported one. A `reportId`
     couples the report status (accept → Unactioned, block → Actioned). `minor` adds the explicit
     clear button; plain Accept keeps the flag for SFW and auto-clears it for R+ (server-side),
     except on an R+ image its owner flagged, where only the explicit clear is offered. -->
<!-- When the image is a Model3D's @unique thumbnail: link the parent + one-click unpublish it. -->
{#snippet model3dAffordance(item: { model3d: { id: number; name: string; status: string } | null })}
  {#if item.model3d}
    {@const m = item.model3d}
    {@const unpublished = unpublishedModel3ds.has(m.id) || m.status === 'Unpublished'}
    <div
      class="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-indigo-500/30 bg-indigo-500/5 p-2 text-xs"
    >
      <span class="font-semibold text-indigo-400">3D Model thumbnail</span>
      <a
        href={`${data.civitaiUrl}/3d-models/${m.id}`}
        target="_blank"
        rel="noreferrer"
        class="text-muted-foreground hover:text-foreground">view parent</a
      >
      {#if unpublished}
        <span class="text-muted-foreground">· unpublished</span>
      {:else if canAct}
        <form method="POST" action="?/unpublishModel3d" use:enhance={unpublishSubmit}>
          <input type="hidden" name="model3dId" value={m.id} />
          <button
            type="submit"
            class="rounded border border-rose-500/40 px-2 py-0.5 font-semibold text-rose-400 transition hover:bg-rose-500/10"
          >
            Unpublish parent
          </button>
        </form>
      {/if}
    </div>
  {/if}
{/snippet}

<!-- A removal for the reason this appeal overturned is held for a second moderator (Re-removals). -->
{#snippet appealHistory(item: {
  approvedAppeal: {
    approvedAt: Date;
    approvedByUsername: string | null;
    removalLabel: string | null;
  } | null;
})}
  {#if item.approvedAppeal}
    {@const a = item.approvedAppeal}
    <Badge class="w-fit bg-sky-500/15 text-sky-300">
      Appeal approved {fmt(a.approvedAt)}{a.approvedByUsername ? ` by ${a.approvedByUsername}` : ''}{a.removalLabel
        ? ` (was ${formatEnum(a.removalLabel)})`
        : ''}
    </Badge>
  {/if}
{/snippet}

<!-- One grid per distinct item shape (discriminated by `kind`); the card body then dispatches on
     `data.view`. Both read straight from the server types — no casts, no aliases. -->
{#if data.kind === 'review-highlight'}
  <ImageQueueGrid
    items={data.items}
    civitaiUrl={data.civitaiUrl}
    nextCursor={data.nextCursor}
    empty="No images to review in this queue."
    itemClass={cardClass}
    {selected}
  >
    {#snippet card(item)}
      {@render userHeader(item)}
      {#if data.view === 'minor'}
        <div class="flex flex-col gap-1.5">
          {#if !item.restricted}
            <div class="flex flex-wrap gap-1">
              <Badge variant="secondary">
                Minor flag: <span class={item.minor ? 'text-rose-400' : 'text-emerald-400'}>{item.minor ? 'on' : 'off'}</span>
              </Badge>
              {#if item.acceptableMinor}
                <Badge class="bg-pink-500/15 text-pink-400">Acceptable minor</Badge>
              {/if}
            </div>
            {#if item.promptHighlight.hasHighlights}
              <PromptHighlight result={item.promptHighlight} />
            {/if}
          {/if}
          <ReviewActions
            {item}
            minorQueue
            level={ratedLevels.get(item.id) ?? item.nsfwLevel}
            onrated={(level) =>
              level == null ? ratedLevels.delete(item.id) : ratedLevels.set(item.id, level)}
            verdict={verdictOf(item)}
            {selected}
            {submit}
          />
        </div>
      {:else}
        <div class="flex flex-col gap-1.5">
          {#if !item.restricted}
            <Badge class="w-fit bg-fuchsia-500/15 text-fuchsia-400">Remix source — prompt flagged</Badge>
            <PromptHighlight result={item.promptHighlight} />
          {/if}
          <ReviewActions {item} verdict={verdictOf(item)} {selected} {submit} />
        </div>
      {/if}
      {@render model3dAffordance(item)}
      {@render appealHistory(item)}
    {/snippet}
  </ImageQueueGrid>
{:else if data.kind === 'reported'}
  <ImageQueueGrid
    items={data.items}
    civitaiUrl={data.civitaiUrl}
    nextCursor={data.nextCursor}
    keyOf={(item) => item.report.id}
    empty={data.reportImageDeleted
      ? "This report's image has been deleted."
      : 'No images to review in this queue.'}
    itemClass={cardClass}
    selected={canAct ? selected : undefined}
  >
    {#snippet card(item)}
      {@render userHeader(item)}
      <div class="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs">
        <div class="flex items-center justify-between gap-2">
          {#if !item.restricted}<span class="font-semibold text-amber-400">{item.report.reason}</span>{/if}
          {#if item.removed}
            <Badge
              class="bg-muted"
              title={removedTitle(item)}>Removed</Badge
            >
          {/if}
          {#if item.deleteRequested}
            <Badge class="shrink-0 bg-red-500/15 text-red-400" title="Its owner deleted it; it is kept until its child-safety review is complete">Deletion requested</Badge>
          {/if}
          {#if item.report.count > 0}
            <span class="shrink-0 text-muted-foreground">+{item.report.count} others</span>
          {/if}
        </div>
        <div class="mt-0.5 text-muted-foreground">
          by
          <a
            href={userLookupUrl(item.report.username ?? item.report.userId)}
            class="hover:text-foreground"
          >
            {item.report.username ?? `[deleted] #${item.report.userId}`}
          </a>
          {#if item.report.agentFiled}<AgentBadge />{/if}
          · {new Date(item.report.createdAt).toLocaleDateString()}
        </div>
        {#if !item.restricted}
          {#each reportDetailEntries(item.report.details) as [k, v] (k)}
            <p class="mt-1 wrap-anywhere text-muted-foreground/90">
              <span class="font-semibold">{formatEnum(k)}:</span>
              {v}
            </p>
          {/each}
        {/if}
      </div>
      {@const placementId = reportedPlacementId(item.report.details, item.report.reason)}
      {#if canAct}
        {#if placementId !== null}
          <StickerPlacementRemove {placementId} />
        {/if}
        <ReviewActions {item} reportId={item.report.id} {reported} verdict={verdictOf(item)} {selected} {submit} />
      {/if}
      {@render model3dAffordance(item)}
      {@render appealHistory(item)}
    {/snippet}
  </ImageQueueGrid>
{:else if data.kind === 'appeal'}
  <AppealLinkNotice
    notice={data.appealNotice}
    shown={data.singleAppeal}
    queueHref={data.singleAppeal ? IMAGE_APPEALS_PATH : undefined}
    class="mb-3"
  />
  {#if data.withheldCount > 0}
    <p class="mb-3 text-sm text-dark-2" data-testid="appeals-withheld-count">
      {withheldAppealsNote(data.withheldCount)}
    </p>
  {/if}
  <ImageQueueGrid
    items={data.items}
    civitaiUrl={data.civitaiUrl}
    nextCursor={data.nextCursor}
    empty={data.singleAppeal ? 'Nothing to decide.' : 'No images to review in this queue.'}
    itemClass={cardClass}
    {selected}
  >
    {#snippet card(item)}
      {@render userHeader(item)}
      <div class="flex flex-col gap-1.5 rounded-md border border-sky-500/30 bg-sky-500/5 p-2 text-xs">
        <div>
          <span class="font-semibold text-rose-400">Removed:</span>
          {#if !item.restricted}{formatEnum(item.tosReason ?? item.blockedFor ?? 'TOS violation')}{/if}
          {#if item.removedAt}
            <span class="text-muted-foreground">
              · by {item.moderatorUsername ?? 'moderator'} · {fmt(item.removedAt)}
            </span>
          {/if}
        </div>
        {#if !item.restricted}
          <div>
            <span class="font-semibold text-sky-400">Appeal:</span>
            <span class="wrap-anywhere text-muted-foreground/90">{item.appeal.message}</span>
          </div>
        {/if}
        <div class="text-muted-foreground">
          by
          <a
            href={`${data.civitaiUrl}/user/${item.appeal.username}`}
            target="_blank"
            rel="noreferrer"
            class="hover:text-foreground"
            >{item.appeal.username ?? `[deleted] #${item.appeal.userId}`}</a
          >
          · {fmt(item.appeal.createdAt)} <AgeBadge since={item.appeal.createdAt} />
        </div>
        {#if item.reports.length > 0}
          <div class="flex flex-col gap-1">
            <span class="text-muted-foreground">Triggered by</span>
            {#each item.reports as report (report.id)}
              <div class="flex flex-col gap-0.5">
                <Badge class="w-fit bg-orange-500/15 text-orange-400">{report.reason}</Badge>
                {#each reportDetailEntries(report.details) as [k, v] (k)}
                  <p class="ml-1 wrap-anywhere text-muted-foreground/90">
                    <span class="font-semibold">{formatEnum(k)}:</span>
                    {v}
                  </p>
                {/each}
              </div>
            {/each}
          </div>
        {/if}
      </div>
      {#if item.restricted}
        <p class="text-xs text-dark-2">{WITHHELD_REFUSED}</p>
      {:else}
        <AppealActions {item} verdict={verdictOf(item)} {selected} {messages} {drafts} {submit} />
      {/if}
      {@render model3dAffordance(item)}
      {@render appealHistory(item)}
    {/snippet}
  </ImageQueueGrid>
{:else}
  <ImageQueueGrid
    items={data.items}
    civitaiUrl={data.civitaiUrl}
    nextCursor={data.nextCursor}
    empty="No images to review in this queue."
    itemClass={cardClass}
    {selected}
    heldMedia={data.view === 'csam'}
  >
    {#snippet card(item)}
      {@render userHeader(item)}
      {#if item.restricted}
        <!-- Withheld: nothing that says why. -->
      {:else if data.view === 'poi'}
        <div class="flex flex-wrap gap-1">
          <Badge class="bg-orange-500/15 text-orange-400">POI</Badge>
          {#each item.reviewTags as reviewTag (reviewTag.id)}
            <Badge class="bg-orange-500/15 font-medium text-orange-300">{reviewTag.name}</Badge>
          {/each}
        </div>
      {:else if data.view === 'tag'}
        <div class="flex flex-wrap gap-1">
          {#each item.reviewTags as reviewTag (reviewTag.id)}
            <Badge class="bg-violet-500/15 text-violet-400">{reviewTag.name}</Badge>
          {:else}
            <span class="text-xs text-muted-foreground">no review tags</span>
          {/each}
        </div>
      {:else if data.view === 'newUser'}
        <div class="flex flex-wrap gap-1">
          <Badge class="bg-sky-500/15 text-sky-400">New user</Badge>
          {#if item.blockedFor}<Badge class="bg-muted">{item.blockedFor}</Badge>{/if}
        </div>
      {:else if data.view === 'modRule'}
        <div class="flex flex-col items-start gap-1">
          <p class="text-xs text-amber-400">{item.ruleReason ?? 'Rule violation'}</p>
          {#if item.ruleDefinition}
            <Popover.Root>
              <Popover.Trigger class="text-[11px] font-medium text-primary hover:underline">
                View rule definition
              </Popover.Trigger>
              <Popover.Content align="start" class="w-[min(28rem,calc(100vw-2rem))]">
                <pre
                  class="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(
                    item.ruleDefinition,
                    null,
                    2
                  )}</pre>
              </Popover.Content>
            </Popover.Root>
          {/if}
        </div>
      {:else}
        <div class="flex flex-wrap gap-1">
          <Badge class="w-fit bg-rose-600/20 font-semibold text-rose-500">CSAM — flagged for review</Badge>
          {#if isFlagOnlyRemaining(item)}<Badge class="bg-muted">Removed</Badge>{/if}
        </div>
        <div class="flex gap-2 text-xs">
          {#if item.capture}
            <a
              href={csamCaptureReportUrl(data.civitaiUrl, item.id)}
              target="_blank"
              rel="noreferrer"
              class="link">Report page</a
            >
          {:else}
            <a href={`/images/csam?userId=${item.userId}&level=${data.level}`} class="link">This user's images</a>
            <a
              href={`${csamReportUrl(data.civitaiUrl, item.userId)}?imageId=${item.id}`}
              target="_blank"
              rel="noreferrer"
              class="link">Report page</a
            >
          {/if}
        </div>
      {/if}
      <ReviewActions
        {item}
        dismissFlag={isFlagOnlyRemaining(item)}
        dismissFromQueue={data.view === 'poi'}
        verdict={verdictOf(item)}
        {selected}
        {submit}
      />
      {@render model3dAffordance(item)}
      {@render appealHistory(item)}
    {/snippet}
  </ImageQueueGrid>
{/if}

{#if canAct}
<QueueSelectionBar
  {selected}
  imageIds={selectedImageIds}
  {verdictImageIds}
  {verdictFlags}
  {verdictLevels}
  {verdictNeedsClear}
  onrated={rateBatch}
  reportIds={selectedReportIds}
  submit={bulkSubmit}
  appeal={data.kind === 'appeal'}
  minorQueue={data.view === 'minor'}
  {reported}
/>
{/if}
