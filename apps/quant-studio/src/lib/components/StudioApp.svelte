<script lang="ts">
  import type { QuantLocation } from '$lib/host';
  import MyQuants from './MyQuants.svelte';
  import NewQuant from './NewQuant.svelte';

  let { location }: { location: QuantLocation } = $props();
</script>

{#if location.view === 'new'}
  {#key `${location.modelVersionId}:${location.format}`}
    <NewQuant modelVersionId={location.modelVersionId} format={location.format} />
  {/key}
{:else}
  <MyQuants />
{/if}
