<script lang="ts">
  import '../global.css';
  import { goto } from '$app/navigation';
  import { createBackend } from '$lib/backend';
  import { locationHref, setHostContext } from '$lib/host';
  import BuzzAmount from '$lib/components/BuzzAmount.svelte';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: import('svelte').Snippet } = $props();

  // The shell's half of the host seam ($lib/host); the web component sets its own.
  setHostContext({
    backend: createBackend((path, init) => fetch(path, init)),
    get civitaiUrl() {
      return data.civitaiUrl;
    },
    get shareEnabled() {
      return data.shareEnabled;
    },
    hrefFor: locationHref,
    navigate: (location) => void goto(locationHref(location)),
  });
</script>

<header class="border-b border-dark-4">
  <div class="mx-auto flex max-w-5xl items-center gap-4 px-4 py-3 sm:px-6">
    <a href="/" class="font-bold text-white">Quant Studio</a>
    <nav class="flex gap-3 text-sm text-dark-2">
      <a href="/" class="hover:text-white">My quants</a>
      <a href="/new" class="hover:text-white">New quant</a>
    </nav>
    <div class="ml-auto flex items-center gap-3 text-sm">
      {#if data.buzz}<BuzzAmount amount={data.buzz.yellow + data.buzz.blue} />{/if}
      {#if data.username}<span class="text-dark-1">@{data.username}</span>{/if}
      {#if data.logoutUrl}<a href={data.logoutUrl} class="text-dark-2 hover:text-white">Sign out</a>{/if}
    </div>
  </div>
</header>

<main class="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 sm:py-10">
  {@render children()}
</main>
