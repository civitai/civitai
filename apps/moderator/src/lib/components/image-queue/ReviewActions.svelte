<script lang="ts">
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import type { SvelteSet } from 'svelte/reactivity';
  import { offersImageFlags } from '$lib/music/song-card';
  import ImageCardModTools from './ImageCardModTools.svelte';
  import TosDeleteButton from './TosDeleteButton.svelte';
  import VerdictBadge from './VerdictBadge.svelte';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { cardRemovals } from '$lib/music/song-tos';
  import { removedCovers } from '$lib/music/removed-covers';
  import {
    MINOR_CLEARS_CLASS,
    clearsOnPlainAccept,
    minorPlainAcceptClass,
    minorPlainAcceptLabel,
  } from '$lib/minor-verdict';

  let {
    item,
    reportId,
    minorQueue = false,
    level,
    onrated,
    reported = false,
    dismissFlag = false,
    dismissFromQueue = false,
    verdict,
    selected,
    submit,
  }: {
    /** `version` comes with a review-queue item, the only kind `dismissFlag` and `dismissFromQueue`
     *  are shown for.
     *  `needsReview`, when the queue shows it, is posted with Accept so a flag changed since is refused. */
    item: {
      id: number;
      nsfwLevel: number;
      minor: boolean;
      poi: boolean;
      type?: string | null;
      version?: string;
      needsReview?: string | null;
      /** A song's cover, while there is one to remove: "Remove cover" beside "Remove song". */
      songCoverId?: number | null;
      /** The server refuses a plain Accept here, so only "Accept + clear minor" is offered. */
      ownerSelfFlagged?: boolean;
    };
    /** Couples the report's status to the verdict: accept → Unactioned, block → Actioned. It is also
     *  the card's selection key on the reported queue, where cards key by report rather than image. */
    reportId?: number;
    /** The minor queue's extra button. Plain Accept keeps the flag for SFW and auto-clears it for R+,
     *  which is decided server-side, except on an owner's own flag (`ownerSelfFlagged`). */
    minorQueue?: boolean;
    /** The image's rating as this page last set it, when that may differ from `item.nsfwLevel`. */
    level?: number;
    onrated?: (level: number | null) => void;
    /** Which queue this is. Not inferred from `reportId`: they agree only by accident today, and a
     *  second report-carrying call site would then label the same gesture two different ways. */
    reported?: boolean;
    /** The image is removed and only its review flag is left (`isFlagOnlyRemaining`), so clearing
     *  the flag is the only verdict offered. */
    dismissFlag?: boolean;
    /** The PoI queue's "Dismiss": published with the flag, rating and review tags kept. */
    dismissFromQueue?: boolean;
    verdict: string | undefined;
    selected: SvelteSet<string | number>;
    submit: SubmitFunction;
  } = $props();

  const button = 'rounded border px-2 py-0.5 text-xs font-semibold transition';

  const acceptLabel = $derived(reported ? 'Unaction' : 'Accept');
  const plainAcceptLabel = $derived(
    minorQueue ? minorPlainAcceptLabel(level ?? item.nsfwLevel, item.minor) : acceptLabel
  );

  const plainAcceptClass = $derived(
    minorQueue
      ? minorPlainAcceptClass([level ?? item.nsfwLevel])
      : 'border-teal-600/40 text-teal-400 hover:bg-teal-500/10'
  );

  // At R and above the plain Accept already clears the flag, so a second clearing button would only
  // repeat it. It stays where the plain Accept is refused (the owner flagged it themselves).
  const offersClearMinor = $derived(
    minorQueue && (item.ownerSelfFlagged || !clearsOnPlainAccept(level ?? item.nsfwLevel))
  );

  const removals = $derived(cardRemovals(item, reportId));

  // "Remove cover" marks this card, not the card the page's `submit` would key by the cover's id
  // (on Image reports that is a report id, which could be another card's). A held removal is not a
  // removal: the page shows the hold, and the button stays. A removed cover drops to the placeholder
  // on every song card showing it (`removedCovers`).
  let coverRemoved = $state(false);
  const coverSubmit: SubmitFunction = ({ formData }) => {
    coverRemoved = true;
    const coverId = Number(formData.get('imageId'));
    return async ({ result, update }) => {
      coverRemoved = result.type === 'success' && !result.data?.held;
      if (coverRemoved) removedCovers.add(coverId);
      await update({ invalidateAll: false });
    };
  };
</script>

{#if verdict}
  <VerdictBadge {verdict} />
{:else}
  <ImageCardModTools
    imageIds={String(item.id)}
    nsfwLevel={item.nsfwLevel}
    minor={item.minor}
    poi={item.poi}
    rating={!dismissFlag}
    flags={offersImageFlags(item)}
    {onrated}
  />
  <!-- Dismiss is per card only, so it stays on the card even while the card is selected. -->
  {#if dismissFlag}
    <form method="POST" action="?/dismissFlag" use:enhance={submit}>
      <input type="hidden" name="imageId" value={item.id} />
      <input type="hidden" name="version" value={item.version} />
      <Button type="submit" variant="outline" size="sm" class="text-amber-400 hover:text-amber-300">
        Dismiss, keep removed
      </Button>
    </form>
  {:else if selected.has(reportId ?? item.id)}
    <!-- A selected card loses its own verdict buttons: pressing Accept there acted on the one image
         while the moderator believed it applied to the batch. -->
    <span class="text-xs text-primary">
      In selection — {acceptLabel.toLowerCase()} or remove it from the bar below.
    </span>
  {:else}
    <div class="flex flex-wrap gap-1.5">
      {#if !(minorQueue && item.ownerSelfFlagged)}
        <form method="POST" action="?/accept" use:enhance={submit}>
          <input type="hidden" name="imageId" value={item.id} />
          {#if item.needsReview !== undefined}<input type="hidden" name="needsReview" value={item.needsReview ?? ''} />{/if}
          {#if reportId}<input type="hidden" name="reportId" value={reportId} />{/if}
          <button
            type="submit"
            class="{button} {plainAcceptClass}"
          >
            {plainAcceptLabel}
          </button>
        </form>
      {/if}
      {#if offersClearMinor}
        <form method="POST" action="?/accept" use:enhance={submit}>
          <input type="hidden" name="imageId" value={item.id} />
          {#if item.needsReview !== undefined}<input type="hidden" name="needsReview" value={item.needsReview ?? ''} />{/if}
          <input type="hidden" name="removeMinorFlag" value="true" />
          <button
            type="submit"
            class="{button} {MINOR_CLEARS_CLASS}"
          >
            Accept + clear minor
          </button>
        </form>
      {/if}
      {#if dismissFromQueue}
        <form method="POST" action="?/dismissFromQueue" use:enhance={submit}>
          <input type="hidden" name="imageId" value={item.id} />
          <input type="hidden" name="version" value={item.version} />
          <button
            type="submit"
            title="Publish it with the PoI flag, rating and tags kept: users with PoI content off still never see it"
            class="{button} border-border text-dark-2 hover:bg-muted hover:text-foreground"
          >
            Dismiss
          </button>
        </form>
      {/if}
      {#each removals as removal (removal.kind)}
        {#if removal.kind !== 'cover'}
          <TosDeleteButton action="?/block" {submit} hidden={removal.hidden} label={removal.label} />
        {:else if coverRemoved}
          <span class="self-center text-xs text-dark-2">Cover removed</span>
        {:else}
          <TosDeleteButton
            action="?/block"
            submit={coverSubmit}
            hidden={removal.hidden}
            label={removal.label}
          />
        {/if}
      {/each}
    </div>
  {/if}
{/if}
