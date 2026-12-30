<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import WarningAlert from '$lib/components/WarningAlert.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const canEdit = $derived(!!data.grants['civbot.personas.edit']);
</script>

{#if !data.configured}
  <WarningAlert
    message="The knowledge repo is not configured on this deployment, so personas can't be listed or edited here."
  />
{:else if 'error' in data && data.error}
  <ErrorAlert message={data.error} />
{:else if 'personas' in data}
  <div class="flex items-center gap-2">
    <p class="text-sm text-dark-2">
      A persona is the system prompt CivBot speaks with, plus a prompt per site.
    </p>
    {#if canEdit}
      <Button href="/civbot/personas/new" size="sm" class="ml-auto">New persona</Button>
    {/if}
  </div>
  <ul class="divide-y divide-dark-4 rounded-md border border-dark-4">
    {#each data.personas as row (row.id)}
      <li class="flex flex-col gap-1 px-3 py-2">
        <div class="flex flex-wrap items-center gap-2">
          <a href="/civbot/personas/{row.id}" class="font-medium text-dark-0 hover:underline">
            {row.persona?.name ?? row.id}
          </a>
          <span class="text-xs text-dark-2">{row.id}</span>
          {#each row.sites as site (site)}
            <Badge variant="secondary">{site} prompt</Badge>
          {/each}
          {#if row.invalid}
            <Badge variant="destructive" title="The registry skips this file">Invalid: {row.invalid}</Badge>
          {/if}
        </div>
        {#if row.persona?.description}
          <p class="text-xs text-dark-2">{row.persona.description}</p>
        {/if}
      </li>
    {:else}
      <li class="px-3 py-6 text-center text-sm text-dark-2">No personas in the repo.</li>
    {/each}
  </ul>
{/if}
