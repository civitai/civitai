<script lang="ts">
  import { IconDownload } from '@tabler/icons-svelte';
  import type { TrainingDetailEpoch } from '$lib/data/trainingRows';

  // Every checkpoint's weights one click away, so a run's epochs can be fetched one by one without
  // selecting each card first.
  let {
    epochs,
    href,
  }: {
    /** Ascending by epoch. */
    epochs: TrainingDetailEpoch[];
    href: (e: TrainingDetailEpoch) => string | undefined;
  } = $props();

  const links = $derived(
    epochs.flatMap((e) => {
      const url = href(e);
      return url ? [{ id: e.id, number: e.number, url }] : [];
    })
  );
</script>

{#if links.length}
  <span class="flex basis-full flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-dark-2">
    <span>Each checkpoint:</span>
    {#each links as link (link.id)}
      <a
        href={link.url}
        download
        class="inline-flex items-center gap-1 text-primary hover:underline"
        title="Download epoch {link.number}'s weights"
      >
        <IconDownload size={12} stroke={2} />Epoch {link.number}
      </a>
    {/each}
  </span>
{/if}
