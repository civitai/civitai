<script lang="ts">
  import { IconDownload } from '@tabler/icons-svelte';
  import type { TrainingDetailEpoch } from '$lib/data/trainingRows';
  import { formatBytes } from '$lib/epoch-sizes';

  let {
    epochs,
    href,
    size,
  }: {
    /** Ascending by epoch. */
    epochs: TrainingDetailEpoch[];
    href: (e: TrainingDetailEpoch) => string | undefined;
    size: (e: TrainingDetailEpoch) => Promise<number | null>;
  } = $props();

  const links = $derived(
    epochs.flatMap((e) => {
      const url = href(e);
      return url ? [{ id: e.id, number: e.number, url, bytes: size(e) }] : [];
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
        <IconDownload size={12} stroke={2} />Epoch {link.number}{#await link.bytes then bytes}{#if bytes}<span
              class="text-dark-2">· {formatBytes(bytes)}</span
            >{/if}{:catch}{/await}
      </a>
    {/each}
  </span>
{/if}
