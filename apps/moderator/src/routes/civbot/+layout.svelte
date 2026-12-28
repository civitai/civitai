<script lang="ts">
  import type { Snippet } from 'svelte';
  import { page } from '$app/state';
  import LinkTabs from '$lib/components/LinkTabs.svelte';
  import { isPathActive } from '$lib/nav-links';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: Snippet } = $props();

  const items = $derived(
    data.civbotTabs.map((tab) => ({ value: tab.href, label: tab.label, href: tab.href }))
  );
  const active = $derived(
    data.civbotTabs.find((tab) => isPathActive(tab.href, page.url.pathname))?.href
  );
</script>

<div class="mx-auto flex w-full max-w-5xl flex-col gap-4">
  <header class="page-header">
    <h1>CivBot</h1>
    <p>What the site assistant may do, what it answers from, and who it speaks as.</p>
  </header>
  <LinkTabs {items} {active} />
  {@render children()}
</div>
