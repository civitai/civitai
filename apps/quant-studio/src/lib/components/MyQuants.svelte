<script lang="ts">
  import { onMount } from 'svelte';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { getHost } from '$lib/host';
  import { Live } from '$lib/live.svelte';
  import QuantCard from './QuantCard.svelte';

  const host = getHost();
  const POLL_MS = 5_000;

  const quants = new Live(() => host.backend.list());
  const running = $derived(quants.value?.some((q) => q.state === 'running') ?? false);

  onMount(() => {
    void quants.refresh();
  });

  // Re-read the list only while something is converting.
  $effect(() => {
    if (running) return quants.poll(POLL_MS);
  });

  const newHref = host.hrefFor({ view: 'new' });
</script>

<section>
  <div class="mb-6 flex flex-wrap items-end justify-between gap-3">
    <div>
      <h1 class="text-2xl font-bold text-white">My quants</h1>
      <p class="text-sm text-dark-2">Quants you made in the last 30 days. One nobody downloads may go away sooner.</p>
    </div>
    <Button href={newHref}>+ New quant</Button>
  </div>

  {#if quants.error && !quants.value}
    <p class="text-sm text-red-400" role="alert">{quants.error}</p>
    <Button class="mt-2" size="sm" variant="outline" onclick={() => quants.refresh()}>Try again</Button>
  {:else if !quants.value}
    <p class="text-sm text-dark-2" role="status">Loading your quants…</p>
  {:else if quants.value.length === 0}
    <div class="rounded-lg border border-dashed border-dark-4 p-10 text-center">
      <h2 class="text-lg font-semibold text-white">No quants yet</h2>
      <p class="mx-auto mt-1 max-w-md text-sm text-dark-2">
        Make a smaller copy of any model you can download, to run it locally. Start from a model page,
        or pick one here.
      </p>
      <Button class="mt-4" href={newHref}>+ New quant</Button>
    </div>
  {:else}
    {#if quants.error}
      <p class="mb-2 text-sm text-red-400" role="alert">
        Couldn't refresh the list ({quants.error}). Retrying.
      </p>
    {/if}
    <div class="grid gap-3">
      {#each quants.value as row (row.workflowId)}
        <QuantCard {row} />
      {/each}
    </div>
  {/if}
</section>
