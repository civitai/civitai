<script lang="ts">
  import { browser } from '$app/environment';
  import { Spinner } from '@civitai/ui/components/ui/spinner/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import WarningAlert from '$lib/components/WarningAlert.svelte';
  import { actionError, postAction } from '$lib/post-action';
  import { SSR_PENDING } from '$lib/ssr-pending';

  let {
    action,
    fields,
    run,
  }: {
    /** The `liveCheck` form action to post to. */
    action: string;
    fields: Record<string, string>;
    /** Changes on every save to start a new check; null runs none. */
    run: string | null;
  } = $props();

  type Live = {
    live: boolean;
    summary: string;
    sites: { site: string; expected: boolean; found: boolean | null }[];
  };

  const check = $derived.by((): Promise<Live> | null => {
    if (!run) return null;
    if (!browser) return SSR_PENDING;
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return postAction(action, body).then((result) => {
      if (result.type === 'success') return result.data as Live;
      throw new Error(
        result.type === 'failure'
          ? actionError(result.data, 'The live check failed.')
          : 'The live check failed.'
      );
    });
  });
</script>

{#if check}
  <section aria-label="Live check" class="rounded-md border border-dark-4 p-3 text-sm">
    {#await check}
      <p class="flex items-center gap-2 text-dark-2">
        <Spinner class="size-4" /> Checking the registry for the saved version. This can take up to 2
        minutes.
      </p>
    {:then live}
      {#if live.live}
        <p class="text-dark-0">{live.summary}</p>
      {:else}
        <WarningAlert message={live.summary} />
      {/if}
      {#if live.sites.length}
        <ul class="mt-2 grid gap-1 text-xs">
          {#each live.sites as site (site.site)}
            <li class={site.found === site.expected ? 'text-dark-2' : 'text-amber-200'}>
              {site.site}: {site.found === null
                ? 'search failed'
                : site.found
                  ? 'found by search'
                  : 'not found by search'}
              ({site.expected ? 'should be found' : 'should not be found'})
            </li>
          {/each}
        </ul>
      {/if}
    {:catch error}
      <ErrorAlert message={error instanceof Error ? error.message : 'The live check failed.'} />
    {/await}
  </section>
{/if}
