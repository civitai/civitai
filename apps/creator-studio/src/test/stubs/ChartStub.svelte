<script lang="ts">
  let { data }: { data: { datasets: { label: string }[] } } = $props();
</script>

<ul data-testid="chart">
  {#each data.datasets as d (d.label)}<li>{d.label}</li>{/each}
</ul>
