<svelte:options customElement={{ tag: 'civitai-quant-studio', shadow: 'none' }} />

<script lang="ts">
  import { createBackend } from '$lib/backend';
  import { setHostContext, type HostContext, type QuantLocation } from '$lib/host';
  import StudioApp from '$lib/components/StudioApp.svelte';
  import type { QuantStudioElementHost } from './host';

  // Both arrive as JS properties. `location` is controlled by the host: the element renders the view
  // it names, and its own navigations go out through host.navigate, which sets `location` back.
  // Aliased: a variable named `host` would make `$host` parse as a store subscription.
  let {
    host: elementHost,
    location = { view: 'home' },
  }: { host?: QuantStudioElementHost; location?: QuantLocation } = $props();

  // The host property can land before or after upgrade. Context must be set during init, so the
  // seam reads through to whichever host is current; nothing renders until one has arrived.
  let current = $state<HostContext | null>(null);
  setHostContext({
    get backend() {
      return current!.backend;
    },
    get civitaiUrl() {
      return current!.civitaiUrl;
    },
    get shareEnabled() {
      return current!.shareEnabled;
    },
    hrefFor: (loc) => current!.hrefFor(loc),
    navigate: (loc) => current!.navigate(loc),
  });

  $effect(() => {
    const h = elementHost;
    current = h
      ? {
          backend: createBackend((path, init) => h.studioServer(path, init)),
          civitaiUrl: h.config.civitaiUrl,
          shareEnabled: h.config.shareEnabled,
          hrefFor: (loc) => h.hrefFor(loc),
          navigate: (loc) => h.navigate(loc),
        }
      : null;
  });
</script>

{#if current}
  <StudioApp {location} />
{:else}
  <p class="p-6 text-sm text-dark-2">Loading Quant Studio…</p>
{/if}
