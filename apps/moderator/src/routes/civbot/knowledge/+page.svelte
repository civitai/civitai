<script lang="ts">
  import { page } from '$app/state';
  import { KNOWLEDGE_SITES } from '@civitai/shared/civbot';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import * as Select from '@civitai/ui/components/ui/select/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import WarningAlert from '$lib/components/WarningAlert.svelte';
  import LiveCheck from '../LiveCheck.svelte';
  import SiteBadges from '../SiteBadges.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const canEdit = $derived(!!data.grants['civbot.knowledge.edit']);
  const deletedId = $derived(page.url.searchParams.get('deleted'));

  let query = $state('');
  /** `all`, `invalid`, or a host. */
  let site = $state('all');
  const siteFilters = [
    { value: 'all', label: 'Every site' },
    ...KNOWLEDGE_SITES.map((host) => ({ value: host, label: `Used on ${host}` })),
    { value: 'invalid', label: 'Invalid only' },
  ];
  const siteFilterLabel = $derived(
    siteFilters.find((filter) => filter.value === site)?.label ?? 'Every site'
  );

  const documents = $derived((data.configured && data.documents) || []);
  const shown = $derived.by(() => {
    const words = query.trim().toLowerCase();
    return documents.filter((row) => {
      if (site === 'invalid') {
        if (!row.invalid) return false;
      } else if (site !== 'all') {
        const sites = row.document?.sites ?? [];
        if (sites.length && !sites.includes(site)) return false;
      }
      if (!words) return true;
      const doc = row.document;
      return [row.id, doc?.title, doc?.url, doc?.body, ...(doc?.tags ?? [])]
        .filter(Boolean)
        .some((text) => text!.toLowerCase().includes(words));
    });
  });
</script>

{#if !data.configured}
  <WarningAlert
    message="The knowledge repo is not configured on this deployment, so documents can't be listed or edited here."
  />
{:else if 'error' in data && data.error}
  <ErrorAlert message={data.error} />
{:else}
  {#if deletedId}
    <LiveCheck
      action="/civbot/knowledge/{deletedId}?/liveCheck"
      fields={{}}
      run={deletedId}
    />
  {/if}

  <div class="flex flex-wrap items-center gap-2">
    <Input
      class="max-w-sm"
      type="search"
      placeholder="Search titles, tags, links and text"
      aria-label="Search documents"
      bind:value={query}
    />
    <Select.Root type="single" bind:value={site}>
      <Select.Trigger class="w-44" aria-label="Filter by site">{siteFilterLabel}</Select.Trigger>
      <Select.Content>
        {#each siteFilters as filter (filter.value)}
          <Select.Item value={filter.value}>{filter.label}</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
    <span class="text-xs text-dark-2">{shown.length} of {documents.length}</span>
    {#if canEdit}
      <Button href="/civbot/knowledge/new" size="sm" class="ml-auto">New document</Button>
    {/if}
  </div>

  <ul class="divide-y divide-dark-4 rounded-md border border-dark-4">
    {#each shown as row (row.id)}
      <li class="flex flex-col gap-1 px-3 py-2">
        <div class="flex flex-wrap items-center gap-2">
          <a href="/civbot/knowledge/{row.id}" class="font-medium text-dark-0 hover:underline">
            {row.document?.title ?? row.id}
          </a>
          {#if row.document}<SiteBadges sites={row.document.sites} />{/if}
          {#if row.invalid}
            <Badge variant="destructive" title="The registry skips this file">Invalid: {row.invalid}</Badge>
          {/if}
        </div>
        {#if row.document && (row.document.tags.length || row.document.url)}
          <div class="flex flex-wrap items-center gap-2 text-xs text-dark-2">
            {#each row.document.tags as tag, index (`${index}:${tag}`)}
              <span class="rounded bg-dark-6 px-1.5 py-0.5">{tag}</span>
            {/each}
            {#if row.document.url}
              <a href={row.document.url} target="_blank" rel="noopener noreferrer" class="truncate hover:underline">
                {row.document.url}
              </a>
            {/if}
          </div>
        {/if}
      </li>
    {:else}
      <li class="px-3 py-6 text-center text-sm text-dark-2">No document matches.</li>
    {/each}
  </ul>

  {#if 'deleted' in data && data.deleted}
    <section aria-label="Recently deleted" class="flex flex-col gap-2">
      <h2 class="text-sm font-semibold text-dark-0">Recently deleted</h2>
      {#await data.deleted}
        <p class="text-xs text-dark-2">Reading recent commits…</p>
      {:then deleted}
        {#if deleted.length}
          <ul class="divide-y divide-dark-4 rounded-md border border-dark-4 text-sm">
            {#each deleted as item (item.id)}
              <li class="flex items-center gap-2 px-3 py-1.5">
                <a href="/civbot/knowledge/{item.id}" class="text-dark-0 hover:underline">{item.id}</a>
                <span class="text-xs text-dark-2">
                  deleted by {item.author ?? 'unknown'}{item.date
                    ? ` · ${item.date.slice(0, 10)}`
                    : ''}
                </span>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="text-xs text-dark-2">Nothing was deleted in the recent commits.</p>
        {/if}
      {:catch}
        <p class="text-xs text-dark-2">The recent deletions could not be read.</p>
      {/await}
    </section>
  {/if}
{/if}
