<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { ToggleGroup, ToggleGroupItem } from '@civitai/ui/components/ui/toggle-group/index.js';
  import {
    ORCHESTRATOR_NSFW_LEVELS,
    ORCHESTRATOR_NSFW_LEVEL_LABELS,
  } from '@civitai/shared/orchestrator-nsfw-level';
  import {
    BLOB_ACTIONS,
    type BlobAction,
    blockedByCeiling,
    isRerateLevel,
    REVIEW_VERDICT_LABELS,
    REVIEW_VERDICTS,
  } from '$lib/blob-actions';
  import { FormState } from '$lib/form-state.svelte';
  import { dateTime, relativeTime } from '$lib/format';
  import { denied } from '$lib/permissions';
  import type { BlobView } from '$lib/server/manager-blobs';

  // What a moderator can do to one output of a request, withheld or served. Each write goes to the orchestrator as the
  // moderator, behind a confirm and `generation.output.moderate`, and only once its own `BLOB_ACTIONS`
  // entry is ready. Each reloads the page, so the tile shows the blob as the orchestrator now has it.
  // Release and review apply to withheld outputs only (the server refuses them on a served one);
  // the rating is any output's.
  let { blobId, view, withheld }: { blobId: string; view: BlobView; withheld: boolean } = $props();

  const canModerate = $derived(!!page.data.grants?.['generation.output.moderate']);
  const why = (action: BlobAction) =>
    !BLOB_ACTIONS[action].ready ? BLOB_ACTIONS[action].note : denied('generation.output.moderate');
  const enabled = (action: BlobAction) => BLOB_ACTIONS[action].ready && canModerate;
  const level = $derived(view.nsfwLevel?.toLowerCase() ?? '');
  // What the picker shows: the pick while it is being confirmed and sent, the blob's rating otherwise.
  let shown = $derived(level);
  // A plain variable read in the submit hook, never a hidden input: Svelte writes the DOM in a
  // microtask, and requestSubmit() would post the previous pick.
  let picked = '';
  let rerateForm = $state<HTMLFormElement | null>(null);
  const ceilingHolds = $derived(blockedByCeiling(view.nsfwLevel, view.nsfwCeiling));

  // Per form, so a refusal shows on the output that asked, in the tile or the lightbox alike.
  let done = $state<string | null>(null);
  const confirmFirst =
    (question: string) =>
    ({ cancel }: { cancel: () => void }) => {
      done = null;
      if (!confirm(question)) cancel();
    };
  const release = new FormState({
    onSuccess: () => (done = 'Released.'),
    reload: true,
    reset: false,
    onSubmit: (input) =>
      confirmFirst(
        `Release this output? Its ${view.nsfwCeiling} ceiling is cleared, so its owner can see it.`
      )(input),
  });
  const rerate = new FormState({
    onSuccess: (data) => {
      done = data?.unchanged ? 'It already had that rating.' : 'Rating changed.';
      shown = level;
    },
    reload: true,
    reset: false,
    onSettled: (result) => {
      if (result.type !== 'success') shown = level;
    },
    onSubmit: (input) => {
      done = null;
      input.formData.set('nsfwLevel', picked);
      const label = isRerateLevel(picked) ? ORCHESTRATOR_NSFW_LEVEL_LABELS[picked] : picked;
      if (
        !confirm(
          `Rate this output ${label}, as you? Who can see it follows its new rating: if the request ` +
            `doesn't allow ${label}, the owner won't be able to see it.`
        )
      ) {
        shown = level;
        input.cancel();
      }
    },
  });
  // Controlled through a function binding: a click never leaves the group holding a value of its own
  // (re-clicking the current rating would otherwise blank it). `shown` is set before the submit,
  // whose confirm runs synchronously inside requestSubmit() and may restore it.
  const pick = (value: string) => {
    if (!value || value === level) {
      shown = level;
      return;
    }
    picked = value;
    shown = value;
    rerateForm?.requestSubmit();
  };
  const review = new FormState({
    onSuccess: () => (done = 'Verdict recorded.'),
    reload: true,
    reset: false,
    onSubmit: confirmFirst('Record this review verdict on the output, as you?'),
  });
</script>

<div data-output-actions class="space-y-2 border-t border-dark-4 pt-2 text-xs">
  <form
    bind:this={rerateForm}
    method="POST"
    action="?/rerate"
    use:enhance={rerate.enhance}
  >
    <input type="hidden" name="blobId" value={blobId} />
    <p class="mb-1 text-dark-2">Rating</p>
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      disabled={!enabled('rerate') || rerate.submitting}
      bind:value={() => shown, pick}
      class="w-full"
      title={enabled('rerate') ? undefined : why('rerate')}
    >
      {#each ORCHESTRATOR_NSFW_LEVELS as lv (lv)}
        <ToggleGroupItem value={lv} class="flex-1 text-[11px]">
          {ORCHESTRATOR_NSFW_LEVEL_LABELS[lv]}
        </ToggleGroupItem>
      {/each}
    </ToggleGroup>
    {#if view.ratedBy}
      <p class="mt-1 text-[11px] text-dark-2">
        Rated by {view.ratedBy.username ?? view.ratedBy.id}
        {#if view.ratedBy.at}
          <time datetime={view.ratedBy.at} title={dateTime(view.ratedBy.at)}
            >{relativeTime(view.ratedBy.at)}</time
          >
        {/if}
      </p>
    {/if}
    {#if !enabled('rerate')}<p class="mt-1 text-[11px] text-dark-2">{why('rerate')}</p>{/if}
    {#if rerate.error}<p class="mt-1 text-red-300">{rerate.error}</p>{/if}
  </form>

  {#if withheld && ceilingHolds}
    <form method="POST" action="?/release" use:enhance={release.enhance}>
      <input type="hidden" name="blobId" value={blobId} />
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={!enabled('release') || release.submitting}
        title={enabled('release') ? undefined : why('release')}
      >
        Release (clear the {view.nsfwCeiling} ceiling)
      </Button>
      {#if !enabled('release')}<p class="mt-1 text-[11px] text-dark-2">{why('release')}</p>{/if}
      {#if release.error}<p class="mt-1 text-red-300">{release.error}</p>{/if}
    </form>
  {/if}

{#if withheld}
    <form method="POST" action="?/review" use:enhance={review.enhance}>
    <input type="hidden" name="blobId" value={blobId} />
    <div class="flex flex-wrap items-center gap-1">
      <span class="mr-1 text-dark-2">Review</span>
      {#each REVIEW_VERDICTS as verdict (verdict)}
        <Button
          type="submit"
          name="verdict"
          value={verdict}
          size="sm"
          variant="outline"
          disabled={!enabled('review') || review.submitting}
          title={enabled('review') ? undefined : why('review')}
        >
          {REVIEW_VERDICT_LABELS[verdict]}
        </Button>
      {/each}
    </div>
    {#if !enabled('review')}<p class="mt-1 text-[11px] text-dark-2">{why('review')}</p>{/if}
    {#if review.error}<p class="mt-1 text-red-300">{review.error}</p>{/if}
  </form>
  {/if}

  {#if done}<p class="text-emerald-300">{done}</p>{/if}
</div>
