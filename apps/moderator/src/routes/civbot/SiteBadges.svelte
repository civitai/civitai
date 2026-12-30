<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';

  let { sites }: { sites: string[] } = $props();
</script>

{#if sites.length}
  {#each sites as site (site)}
    <Badge variant="secondary">{site}</Badge>
  {/each}
{:else}
  <Badge variant="outline">All sites</Badge>
{/if}
