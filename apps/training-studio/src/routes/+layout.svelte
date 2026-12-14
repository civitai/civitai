<script lang="ts">
  import '../global.css';
  import { onMount } from 'svelte';
  import { goto, invalidate } from '$app/navigation';
  import { env } from '$env/dynamic/public';
  import { setHostContext, type StudioLocation } from '$lib/host';
  import { PUBLISH_PATH, publishSearchParams } from '$lib/publish-url-core';
  import { shellBackend } from '$lib/shell-backend';
  import { connectSignals, onSignal } from '$lib/signals';
  import { BUZZ_UPDATE_SIGNAL } from '$lib/signal-events';
  import { buzzBalance } from '$lib/buzz-balance.svelte';
  import { setElementsUi } from '$lib/elements-ui';
  import type { LayoutData } from './$types';

  let { data, children }: { data: LayoutData; children: import('svelte').Snippet } = $props();

  // The shell half of the host seam ($lib/host): flow code never touches $app/$env or a URL path itself,
  // so it can be rehosted as a web component whose wrapper sets a different context. Runs during init
  // (not onMount) so SSR renders (avatar URLs) resolve through it too.
  const hrefFor = (loc: StudioLocation) =>
    loc.view === 'home' ? '/' : loc.view === 'new' ? '/new' : `/${loc.workflowId}`;
  setHostContext({
    backend: shellBackend,
    config: {
      imageLocation: env.PUBLIC_IMAGE_LOCATION || null,
      signalsEndpoint: env.PUBLIC_SIGNALS_ENDPOINT || null,
      // eslint-disable-next-line svelte/no-unused-svelte-ignore -- eslint-plugin-svelte 2 can't see <script> ignores
      // svelte-ignore state_referenced_locally — fixed for the session (false only in the dev-login preview)
      canAutoLabel: data.canAutoLabel,
      // eslint-disable-next-line svelte/no-unused-svelte-ignore -- eslint-plugin-svelte 2 can't see <script> ignores
      // svelte-ignore state_referenced_locally — civitaiUrl is env-derived, constant for the session
      autoLabelUrl: `${data.civitaiUrl}/models/train`,
      // canGenerateUnpublished stays unset: the standalone shell doesn't gate epoch generation.
      // eslint-disable-next-line svelte/no-unused-svelte-ignore -- eslint-plugin-svelte 2 can't see <script> ignores
      // svelte-ignore state_referenced_locally — the session user's tier is fixed for the page's life
      isPaidMember: data.isPaidMember,
      // eslint-disable-next-line svelte/no-unused-svelte-ignore -- eslint-plugin-svelte 2 can't see <script> ignores
      // svelte-ignore state_referenced_locally — fixed for the session
      devPreview: data.devPreview,
      // eslint-disable-next-line svelte/no-unused-svelte-ignore -- eslint-plugin-svelte 2 can't see <script> ignores
      // svelte-ignore state_referenced_locally — civitaiUrl is env-derived, constant for the session
      pricingUrl: `${data.civitaiUrl}/pricing`,
      // The main app redirects this to the ticket portal (next.config.mjs).
      // eslint-disable-next-line svelte/no-unused-svelte-ignore -- eslint-plugin-svelte 2 can't see <script> ignores
      // svelte-ignore state_referenced_locally — civitaiUrl is env-derived, constant for the session
      supportUrl: `${data.civitaiUrl}/support-portal`,
      // eslint-disable-next-line svelte/no-unused-svelte-ignore -- eslint-plugin-svelte 2 can't see <script> ignores
      // svelte-ignore state_referenced_locally — civitaiUrl is env-derived, constant for the session
      dataPolicyUrl: `${data.civitaiUrl}/content/training/data-policy`,
      // eslint-disable-next-line svelte/no-unused-svelte-ignore -- eslint-plugin-svelte 2 can't see <script> ignores
      // svelte-ignore state_referenced_locally — the session user is fixed for the page's life
      userId: data.userId,
    },
    hrefFor,
    navigate: (loc, opts) => goto(hrefFor(loc), opts?.refreshAll ? { invalidateAll: true } : undefined),
    refresh: (key) => invalidate(key),
    // Always provided, even though the main app's /generate ingestion is flag-gated (mod-only for
    // now) and silently drops the params for users without it — the shell can't read that flag, so
    // the link goes live per-user as the flag widens.
    generateUrl: ({ air, workflowId, name }) =>
      `${data.civitaiUrl}/generate?${new URLSearchParams({ air, workflowId, name })}`,
    publishUrl: (req) => `${data.civitaiUrl}${PUBLISH_PATH}?${publishSearchParams(req)}`,
    publishVersionUrl: (req) =>
      `${data.civitaiUrl}${PUBLISH_PATH}?${publishSearchParams({ ...req, asVersion: true })}`,
    modelPageUrl: ({ modelId, modelVersionId }) =>
      `${data.civitaiUrl}/models/${modelId}${modelVersionId ? `?modelVersionId=${modelVersionId}` : ''}`,
  });

  setElementsUi(() => data.elementsUi);

  // Open the shared signals connection once per tab and keep the header balance live: a `buzz:update` fires
  // whenever the user spends or earns, so we re-read the authoritative balance. Best-effort — everything
  // still works on polling if signals never connect.
  onMount(() => {
    if (!data.signalsEnabled) return;
    buzzBalance.seed(data.buzz);
    connectSignals();
    return onSignal(BUZZ_UPDATE_SIGNAL, () => buzzBalance.refresh());
  });
</script>

<div class="mx-auto w-full max-w-6xl overflow-x-clip px-4 py-6 sm:px-6 sm:py-10">
  {@render children()}
</div>
