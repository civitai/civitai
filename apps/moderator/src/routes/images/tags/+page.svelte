<script lang="ts">
  import { enhance } from '$app/forms';
  import { SvelteMap } from 'svelte/reactivity';
  import type { SubmitFunction } from '@sveltejs/kit';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import ImageQueueGrid from '$lib/components/ImageQueueGrid.svelte';
  import SelectionBar from '$lib/components/SelectionBar.svelte';
  import TipButton from '$lib/components/TipButton.svelte';
  import { SelectionSet } from '@civitai/ui/hooks/selection-set.svelte.js';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();
  type Item = PageData['items'][number];

  const resolved = new SvelteMap<string, 'removed' | 'kept'>();
  const selected = new SelectionSet<string | number>();
  $effect(() => {
    data.items;
    resolved.clear();
    selected.clear();
  });

  const key = (imageId: number, tagId: number) => `${imageId}:${tagId}`;
  const selectedImageIds = $derived([...selected].join(','));

  /** Marks the image's flagged tags, or just `tagId`, and returns each with the mark it had. */
  function markResolved(imageId: number, outcome: 'removed' | 'kept', tagId: number | undefined) {
    const tagIds =
      tagId !== undefined
        ? [tagId]
        : (data.items.find((i) => i.id === imageId)?.tags ?? [])
            .filter((t) => t.needsReview)
            .map((t) => t.tagId);
    return tagIds.map((id) => {
      const k = key(imageId, id);
      const before = resolved.get(k);
      resolved.set(k, outcome);
      return { imageId, key: k, before };
    });
  }

  /** The marks show before the server answers, so a refusal takes back those it did not write. */
  const settle =
    (marks: ReturnType<typeof markResolved>): Awaited<ReturnType<SubmitFunction>> =>
    async ({ result, update }) => {
      if (result.type !== 'success') {
        const refused: number[] | undefined =
          result.type === 'failure' ? result.data?.refused : undefined;
        for (const { imageId, key, before } of marks) {
          if (refused && !refused.includes(imageId)) continue;
          if (before) resolved.set(key, before);
          else resolved.delete(key);
        }
      }
      await update({ invalidateAll: false });
    };

  const submit: SubmitFunction = ({ formData }) => {
    const imageId = Number(formData.get('imageId'));
    const outcome = formData.get('disable') === 'true' ? 'removed' : 'kept';
    const rawTagId = formData.get('tagId');
    return settle(markResolved(imageId, outcome, rawTagId ? Number(rawTagId) : undefined));
  };

  const bulkSubmit: SubmitFunction = ({ formData }) => {
    const outcome = formData.get('disable') === 'true' ? 'removed' : 'kept';
    const marks = [...selected].flatMap((id) => markResolved(Number(id), outcome, undefined));
    selected.clear();
    return settle(marks);
  };

  function cardClass(item: Item) {
    const flagged = item.tags.filter((t) => t.needsReview);
    const done = flagged.length > 0 && flagged.every((t) => resolved.has(key(item.id, t.tagId)));
    return done ? 'opacity-60' : '';
  }
</script>

<header class="page-header">
  <h1>Tags Needing Review</h1>
  <p class="text-sm text-muted-foreground">
    Images with a moderation tag the community voted to remove. Approve the removal or keep the tag.
  </p>
</header>

{#if form?.error}
  <ErrorAlert class="mb-4" message={form.error} />
{/if}

<div class="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
  <span class="inline-flex items-center gap-1.5">
    <span class="inline-block h-3 w-5 rounded ring-2 ring-inset ring-violet-400"></span> flagged for review
  </span>
  <span class="text-muted-foreground/70">· Remove = approve removal · Keep = decline · one click commits</span>
</div>

{#snippet tagCard(item: Item)}
  {@const flagged = item.tags.filter((t) => t.needsReview)}
  {@const pending = flagged.filter((t) => !resolved.has(key(item.id, t.tagId)))}
  {#each item.tags as tag (tag.tagId)}
    {@const outcome = resolved.get(key(item.id, tag.tagId))}
    <div
      class="flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm {tag.needsReview
        ? 'ring-2 ring-inset ring-violet-400'
        : 'border-border opacity-60'} {outcome ? 'opacity-50' : ''}"
    >
      <span class="flex-1 font-medium">{tag.name}</span>
      <span class="text-xs tabular-nums text-muted-foreground">↑{tag.upVotes} ↓{tag.downVotes}</span>
      {#if tag.needsReview}
        {#if outcome}
          <span
            class="text-xs font-semibold {outcome === 'removed'
              ? 'text-rose-500'
              : 'text-teal-500'}"
          >
            {outcome === 'removed' ? '✓ Removed' : '✓ Kept'}
          </span>
        {:else}
          <form method="POST" action="?/moderate" use:enhance={submit} class="flex gap-1">
            <input type="hidden" name="imageId" value={item.id} />
            <input type="hidden" name="tagId" value={tag.tagId} />
            <button
              type="submit"
              name="disable"
              value="true"
              class="rounded border border-rose-500/40 px-2 py-0.5 text-xs font-semibold text-rose-400 transition hover:bg-rose-500/10"
            >
              Remove
            </button>
            <button
              type="submit"
              name="disable"
              value="false"
              class="rounded border border-teal-600/40 px-2 py-0.5 text-xs font-semibold text-teal-400 transition hover:bg-teal-500/10"
            >
              Keep
            </button>
          </form>
        {/if}
      {/if}
    </div>
  {/each}

  {#if pending.length > 1}
    <form method="POST" action="?/moderate" use:enhance={submit} class="mt-1 flex gap-2">
      <input type="hidden" name="imageId" value={item.id} />
      <button
        type="submit"
        name="disable"
        value="true"
        class="flex-1 rounded-md border border-rose-500/40 py-1 text-xs font-semibold text-rose-400 transition hover:bg-rose-500/10"
      >
        Remove all ({pending.length})
      </button>
      <button
        type="submit"
        name="disable"
        value="false"
        class="flex-1 rounded-md border border-teal-600/40 py-1 text-xs font-semibold text-teal-400 transition hover:bg-teal-500/10"
      >
        Keep all
      </button>
    </form>
  {/if}
{/snippet}

<ImageQueueGrid
  items={data.items}
  civitaiUrl={data.civitaiUrl}
  nextCursor={data.nextCursor}
  itemClass={cardClass}
  card={tagCard}
  {selected}
  empty="No tags to review."
/>

<SelectionBar count={selected.size} onclear={() => selected.clear()}>
  {#snippet actions()}
    <div class="ml-auto flex flex-wrap gap-2">
      <form method="POST" action="?/bulkModerate" use:enhance={bulkSubmit}>
        <input type="hidden" name="imageIds" value={selectedImageIds} />
        <TipButton
          tip="Turn off every moderation tag awaiting review on the selected images. The images stay up."
          type="submit"
          name="disable"
          value="true"
          size="sm"
          variant="outline"
          class="border-rose-500/40 text-rose-400 hover:bg-rose-500/10"
        >
          Remove all flagged
        </TipButton>
      </form>
      <form method="POST" action="?/bulkModerate" use:enhance={bulkSubmit}>
        <input type="hidden" name="imageIds" value={selectedImageIds} />
        <TipButton
          tip="Confirm every moderation tag awaiting review on the selected images, and clear them from this queue."
          type="submit"
          name="disable"
          value="false"
          size="sm"
          variant="outline"
          class="border-teal-600/40 text-teal-400 hover:bg-teal-500/10"
        >
          Keep all flagged
        </TipButton>
      </form>
    </div>
  {/snippet}
</SelectionBar>
