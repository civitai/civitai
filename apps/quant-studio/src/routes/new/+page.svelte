<script lang="ts">
  import { page } from '$app/state';
  import NewQuant from '$lib/components/NewQuant.svelte';

  const modelVersionId = $derived(Number(page.url.searchParams.get('modelVersionId')) || undefined);
  const format = $derived(page.url.searchParams.get('format') ?? undefined);
</script>

{#key `${modelVersionId}:${format}`}
  <NewQuant {modelVersionId} {format} />
{/key}
