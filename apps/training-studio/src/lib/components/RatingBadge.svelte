<script lang="ts">
  import '$lib/civitai-elements';
  import { asNsfwRating, isMatureNsfwLevel, nsfwLevelLabel } from '$lib/nsfw-rating';
  import { useElementsUi } from '$lib/elements-ui';

  let { level, class: className = '' }: { level: string | null | undefined; class?: string } = $props();

  const label = $derived(nsfwLevelLabel(level));
  const rating = $derived(asNsfwRating(level));
  const elementsUi = useElementsUi();
</script>

{#if label}
  {#if elementsUi()}
    <!-- The kit's rating ladder stops at `x` and shows an unknown value verbatim, so `xxx` goes in as its
         label and borrows the `r`/`x` colours (a page rule beats the element's `:host` rule). -->
    <civitai-rating-badge
      rating={rating === 'xxx' ? label : rating}
      style={rating === 'xxx'
        ? 'background: var(--civitai-color-error); border-color: var(--civitai-color-error); color: var(--civitai-color-primary-fg)'
        : undefined}
      class={className}
      title="Rated {label}"
    ></civitai-rating-badge>
  {:else}
    <span
      class="rounded px-1.5 py-0.5 font-mono text-xs font-semibold {isMatureNsfwLevel(level)
        ? 'bg-buzz text-black'
        : 'bg-black/60 text-on-accent'} {className}"
      title="Rated {label}">{label}</span
    >
  {/if}
{/if}
