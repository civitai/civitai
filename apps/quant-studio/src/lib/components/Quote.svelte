<script lang="ts">
  import { getHost } from '$lib/host';
  import BuzzAmount from './BuzzAmount.svelte';

  // Rendered only once the source is known to be quantizable, so a refused source never asks for a price.
  let { modelVersionId, format }: { modelVersionId: number; format: string } = $props();
  const host = getHost();

  const quotePromise = $derived(host.backend.quote(modelVersionId, format));
</script>

{#await quotePromise}
  <span class="text-dark-2">…</span>
{:then total}
  {#if total == null}<span class="text-dark-2">—</span>{:else}<BuzzAmount amount={total} />{/if}
{:catch err}
  <span class="text-sm text-red-400" role="alert">{err.message}</span>
{/await}
