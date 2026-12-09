<script lang="ts">
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { browsingLevels, getBrowsingLevelLabel } from '@civitai/shared';
  import { cn } from '@civitai/ui/utils.js';
  import EdgeMedia from '$lib/components/EdgeMedia.svelte';
  import TriageCard from '$lib/components/triage/TriageCard.svelte';
  import { getEdgeUrl } from '$lib/media/edge-url';
  import type { ArticleRatingInputs } from '$lib/server/article-rating-inputs';

  let {
    inputs,
    reviewId,
    actionHref,
    canRate,
  }: {
    inputs: ArticleRatingInputs;
    reviewId: number;
    actionHref: (action: string) => string;
    /** The server takes a re-rate only while the dispute is Pending. */
    canRate: boolean;
  } = $props();

  const label = (level: number) => getBrowsingLevelLabel(level);
  const ROLE_LABEL = { body: 'Body image', cover: 'Cover', banner: 'Banner' } as const;
  const textFloorSets = $derived(
    inputs.derivedLevel > 0 && inputs.textScanFloor === inputs.derivedLevel
  );
  const otherFloorSets = $derived(
    inputs.derivedLevel > 0 &&
      inputs.floor === inputs.derivedLevel &&
      inputs.textScanFloor < inputs.derivedLevel
  );
  const authorSets = $derived(
    inputs.derivedLevel > 0 && inputs.authorLevel === inputs.derivedLevel
  );

  let busy = $state<number | null>(null);
  let refusal = $state<{ imageId: number; error: string } | null>(null);
  const rate =
    (imageId: number): SubmitFunction =>
    () => {
      busy = imageId;
      refusal = null;
      return async ({ result, update }) => {
        if (result.type === 'failure')
          refusal = { imageId, error: String(result.data?.error ?? 'Could not set that rating.') };
        try {
          await update({ reset: false });
        } finally {
          busy = null;
        }
      };
    };
</script>

<TriageCard title="What sets this rating" dense>
  <p class="m-0 text-sm text-dark-2">
    Derived from its inputs <span class="font-semibold text-white">{label(inputs.derivedLevel)}</span>
    · author {label(inputs.authorLevel)}
    {#if inputs.moderatorLevel != null}
      · pinned by a moderator at {label(inputs.moderatorLevel)}: a re-rate fixes the image, not
      the article
    {/if}
  </p>

  {#if inputs.setters.length}
    <ul class="m-0 mt-3 list-none space-y-2 p-0">
      {#each inputs.setters as s (s.id)}
        <li class="flex gap-3 rounded-lg border border-dark-4 p-2">
          <div class="size-20 shrink-0 overflow-hidden rounded bg-dark-6">
            {#if s.withheld}
              <div class="flex size-full items-center justify-center text-xs text-dark-2">
                Withheld
              </div>
            {:else}
              <a
                href={getEdgeUrl(s.url, { type: s.type === 'video' ? 'video' : 'image', original: true })}
                target="_blank"
                rel="noreferrer"
                aria-label="Open image #{s.id} original"
                class="block size-full"
              >
                <EdgeMedia
                  src={s.url}
                  type={s.type === 'video' ? 'video' : 'image'}
                  anim={false}
                  width={160}
                  class="size-full object-cover object-top"
                />
              </a>
            {/if}
          </div>
          <div class="min-w-0 flex-1 space-y-1.5">
            <p class="m-0 text-xs text-dark-2">
              {ROLE_LABEL[s.role]} #{s.id} ·
              <span class="font-semibold text-white">{label(s.nsfwLevel)}</span>
              {#if s.minor}· <span class="text-rose-300">minor-flagged</span>{/if}
            </p>
            {#if canRate && !s.withheld}
              <form
                method="POST"
                action={actionHref('rateInput')}
                use:enhance={rate(s.id)}
                class="flex flex-wrap gap-1"
              >
                <input type="hidden" name="reviewId" value={reviewId} />
                <input type="hidden" name="imageId" value={s.id} />
                {#each browsingLevels as bit (bit)}
                  <button
                    type="submit"
                    name="nsfwLevel"
                    value={bit}
                    disabled={busy != null || s.nsfwLevel === bit}
                    title="Rate image #{s.id} {label(bit)}"
                    class={cn(
                      'rounded border px-1.5 py-0.5 text-xs font-semibold transition disabled:opacity-50',
                      s.nsfwLevel === bit
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-dark-4 text-dark-2 hover:border-dark-2'
                    )}
                  >
                    {label(bit)}
                  </button>
                {/each}
              </form>
              {#if refusal?.imageId === s.id}
                <p class="m-0 text-xs text-red-400" role="alert">{refusal.error}</p>
              {/if}
            {/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if inputs.setterTotal > inputs.setters.length}
      <p class="m-0 mt-2 text-xs text-dark-2">
        and {inputs.setterTotal - inputs.setters.length} more images at {label(inputs.derivedLevel)}
      </p>
    {/if}
  {/if}

  <ul class="m-0 mt-3 list-none space-y-1 p-0 text-sm text-dark-2">
    {#if textFloorSets}
      <li>Text scan sets {label(inputs.textScanFloor)}</li>
    {/if}
    {#if otherFloorSets}
      <li>An XGuard flag or an actioned NSFW report sets {label(inputs.floor)}</li>
    {/if}
    {#if authorSets}
      <li>The author's own rating is {label(inputs.authorLevel)}</li>
    {/if}
    {#if inputs.belowCount}
      <li>{inputs.belowCount} other {inputs.belowCount === 1 ? 'image' : 'images'} below</li>
    {/if}
    {#if !inputs.setters.length && !textFloorSets && !otherFloorSets && !authorSets}
      <li>No input sets this rating{inputs.derivedLevel ? '' : ': it is unrated'}</li>
    {/if}
    {#if inputs.uncountedCount}
      <li>
        {inputs.uncountedCount} {inputs.uncountedCount === 1 ? 'image does' : 'images do'} not count
        (unscanned, failed or hidden)
      </li>
    {/if}
  </ul>
  {#if canRate}
  <p class="m-0 mt-2 text-xs text-dark-2">
    A re-rate updates the image now; an unpinned article follows within a minute. Ruling the
    dispute pins the article at the level applied.
  </p>
  {/if}
</TriageCard>
