<script lang="ts">
  import LinkTabs from '$lib/components/LinkTabs.svelte';

  // The `?by=` grouping each queue offers beside its plain image grid.
  const GROUPING = {
    csam: { value: 'user', label: 'By user' },
    poi: { value: 'model', label: 'By model' },
  } as const;

  let {
    view,
    active,
    level,
  }: { view: keyof typeof GROUPING; active: 'all' | 'grouped'; level: number } = $props();

  const by = $derived(GROUPING[view]);
  const items = $derived([
    { value: 'all', label: 'All images', href: `/images/${view}?level=${level}` },
    { value: 'grouped', label: by.label, href: `/images/${view}?by=${by.value}&level=${level}` },
  ]);
</script>

<LinkTabs {items} {active} />
