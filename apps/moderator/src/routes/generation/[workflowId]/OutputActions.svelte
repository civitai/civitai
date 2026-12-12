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
    RERATE_NOTE,
    REVIEW_VERDICT_LABELS,
    REVIEW_VERDICTS,
  } from '$lib/blob-actions';
  import { FormState } from '$lib/form-state.svelte';
  import { denied } from '$lib/permissions';
  import type { BlobView } from '$lib/server/manager-blobs';

  // What a moderator can do to one withheld output. Rating has no orchestrator route yet, so its
  // picker is shown, disabled. Release and review go to the orchestrator as the moderator, each behind
  // a confirm and `generation.output.moderate`, and each only once its own `BLOB_ACTIONS` entry is ready.
  let { blobId, view }: { blobId: string; view: BlobView } = $props();

  const canModerate = $derived(!!page.data.grants?.['generation.output.moderate']);
  const why = (action: BlobAction) =>
    !BLOB_ACTIONS[action].ready ? BLOB_ACTIONS[action].note : denied('generation.output.moderate');
  const enabled = (action: BlobAction) => BLOB_ACTIONS[action].ready && canModerate;
  const level = $derived(view.nsfwLevel?.toLowerCase() ?? '');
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
  const review = new FormState({
    onSuccess: () => (done = 'Verdict recorded.'),
    reload: true,
    reset: false,
    onSubmit: confirmFirst('Record this review verdict on the output, as you?'),
  });
</script>

<div data-output-actions class="space-y-2 border-t border-dark-4 pt-2 text-xs">
  <div>
    <p class="mb-1 text-dark-2">Rating</p>
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      disabled
      value={level}
      class="w-full"
      title={RERATE_NOTE}
    >
      {#each ORCHESTRATOR_NSFW_LEVELS as lv (lv)}
        <ToggleGroupItem value={lv} class="flex-1 text-[11px]">
          {ORCHESTRATOR_NSFW_LEVEL_LABELS[lv]}
        </ToggleGroupItem>
      {/each}
    </ToggleGroup>
    <p class="mt-1 text-[11px] text-dark-2">{RERATE_NOTE}</p>
  </div>

  {#if ceilingHolds}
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

  {#if done}<p class="text-emerald-300">{done}</p>{/if}
</div>
