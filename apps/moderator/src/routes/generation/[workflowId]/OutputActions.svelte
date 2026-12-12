<script lang="ts">
  import { enhance } from '$app/forms';
  import { page } from '$app/state';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import {
    ORCHESTRATOR_NSFW_LEVELS,
    ORCHESTRATOR_NSFW_LEVEL_LABELS,
  } from '@civitai/shared/orchestrator-nsfw-level';
  import {
    BLOB_ACTIONS,
    blockedByCeiling,
    RERATE_NOTE,
    REVIEW_VERDICT_LABELS,
    REVIEW_VERDICTS,
  } from '$lib/blob-actions';
  import { denied } from '$lib/permissions';
  import type { BlobView } from '$lib/server/manager-blobs';

  // What a moderator can do to one withheld output. Rating has no orchestrator route yet, so its
  // picker is shown, disabled. Release and review go to the orchestrator as the moderator, each behind
  // a confirm and `generation.output.moderate`, and only once `BLOB_ACTIONS.ready` is set.
  let { blobId, view }: { blobId: string; view: BlobView | null } = $props();

  const canModerate = $derived(!!page.data.grants?.['generation.output.moderate']);
  const enabled = $derived(BLOB_ACTIONS.ready && canModerate);
  const why = $derived(
    !BLOB_ACTIONS.ready ? BLOB_ACTIONS.waitingNote : denied('generation.output.moderate')
  );
  const level = $derived(view?.nsfwLevel?.toLowerCase() ?? null);
  const ceilingHolds = $derived(!!view && blockedByCeiling(view.nsfwLevel, view.nsfwCeiling));
  const result = $derived(
    (page.form as { blobId?: string; error?: string; done?: string } | null)?.blobId === blobId
      ? (page.form as { error?: string; done?: string })
      : null
  );

  const confirmed = (question: string) => (event: SubmitEvent) => {
    if (!confirm(question)) event.preventDefault();
  };
</script>

<div data-output-actions class="space-y-2 border-t border-dark-4 pt-2 text-xs">
  <div>
    <p class="mb-1 text-dark-2">Rating</p>
    <div class="grid grid-cols-5 gap-1" title={RERATE_NOTE}>
      {#each ORCHESTRATOR_NSFW_LEVELS as lv (lv)}
        <button
          type="button"
          disabled
          class={[
            'rounded-md border py-1 text-[11px] font-semibold',
            level === lv
              ? 'border-teal-600 bg-teal-600/40 text-white'
              : 'border-dark-4 bg-dark-7 text-dark-2',
          ]}
        >
          {ORCHESTRATOR_NSFW_LEVEL_LABELS[lv]}
        </button>
      {/each}
    </div>
    <p class="mt-1 text-[11px] text-dark-2">{RERATE_NOTE}</p>
  </div>

  {#if ceilingHolds}
    <form
      method="POST"
      action="?/release"
      use:enhance
      onsubmit={confirmed(
        `Release this output? Its ${view?.nsfwCeiling} ceiling is cleared, so its owner can see it.`
      )}
    >
      <input type="hidden" name="blobId" value={blobId} />
      <Button type="submit" size="sm" variant="outline" disabled={!enabled} title={enabled ? undefined : why}>
        Release (clear the {view?.nsfwCeiling} ceiling)
      </Button>
    </form>
  {/if}

  <form
    method="POST"
    action="?/review"
    use:enhance
    onsubmit={confirmed('Record this review verdict on the output, as you?')}
    class="flex flex-wrap items-center gap-1"
  >
    <input type="hidden" name="blobId" value={blobId} />
    <span class="mr-1 text-dark-2">Review</span>
    {#each REVIEW_VERDICTS as verdict (verdict)}
      <Button
        type="submit"
        name="verdict"
        value={verdict}
        size="sm"
        variant="outline"
        disabled={!enabled}
        title={enabled ? undefined : why}
      >
        {REVIEW_VERDICT_LABELS[verdict]}
      </Button>
    {/each}
  </form>

  {#if !enabled}<p class="text-[11px] text-dark-2">{why}</p>{/if}
  {#if result?.error}<p class="text-red-300">{result.error}</p>{/if}
  {#if result?.done}<p class="text-emerald-300">Done.</p>{/if}
</div>
