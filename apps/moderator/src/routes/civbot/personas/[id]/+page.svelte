<script lang="ts">
  import { page } from '$app/state';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import WarningAlert from '$lib/components/WarningAlert.svelte';
  import HistoryPanel from '../../HistoryPanel.svelte';
  import LiveCheck from '../../LiveCheck.svelte';
  import PersonaEditor from './PersonaEditor.svelte';
  import SitePromptEditor from './SitePromptEditor.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const canEdit = $derived(!!data.grants['civbot.personas.edit']);
  const creating = $derived(data.id === 'new');
</script>

<div class="flex flex-col gap-6">
  <a href="/civbot/personas" class="text-xs text-dark-2 hover:text-white">← All personas</a>

  {#if !data.configured}
    <WarningAlert message="The knowledge repo is not configured on this deployment." />
  {:else if 'error' in data && data.error}
    <ErrorAlert message={data.error} />
  {:else if 'file' in data}
    <section class="flex flex-col gap-4">
      <h2 class="text-lg font-semibold text-dark-0">
        {creating ? 'New persona' : (data.persona?.name ?? data.id)}
      </h2>
      {#if !creating}
        <p class="text-xs text-dark-2">personas/{data.id}.md</p>
        <LiveCheck action="?/liveCheck" fields={{}} run={page.url.searchParams.get('check')} />
      {/if}
      {#if !creating && !data.file}
        <WarningAlert message="The persona file is deleted. View a version below and restore it." />
      {:else if data.file && !data.persona}
        <WarningAlert
          message="This file doesn't read ({data.invalid}), so the registry skips it. Restore a version below, or fix it in the repo."
        />
        <pre class="max-h-96 overflow-auto rounded-md border border-dark-4 p-2 text-xs">{data.file.text}</pre>
      {:else}
        {#if data.invalid}
          <WarningAlert message="The registry skips this file as it is: {data.invalid}. Saving needs it fixed." />
        {/if}
        {#key data.file?.sha ?? 'new'}
          <PersonaEditor
            persona={data.persona ?? null}
            openedSha={data.file?.sha ?? null}
            {creating}
            {canEdit}
          />
        {/key}
      {/if}
      {#if !creating}
        {#key `${data.id}:${data.file?.sha ?? 'none'}`}
          <HistoryPanel
            history={data.history ?? []}
            current={data.file?.text ?? null}
            versionUrl={(sha) => `/civbot/personas/${data.id}/version?ref=${sha}`}
            restoreFields={{ openedSha: data.file?.sha ?? '', host: '' }}
            canRestore={canEdit}
          />
        {/key}
      {/if}
    </section>

    {#each data.sites as site (site.host)}
      <section class="flex flex-col gap-3 border-t border-dark-4 pt-4">
        <h3 class="text-sm font-semibold text-dark-0">Site prompt for {site.host}</h3>
        <p class="text-xs text-dark-2">personas/{data.id}/{site.host}.md</p>
        {#key site.file?.sha ?? 'none'}
          <SitePromptEditor
            host={site.host}
            text={site.file?.text ?? null}
            openedSha={site.file?.sha ?? null}
            {canEdit}
          />
        {/key}
        {#key `${data.id}:${site.host}:${site.file?.sha ?? 'none'}`}
          <HistoryPanel
            history={site.history}
            current={site.file?.text ?? null}
            versionUrl={(sha) =>
              `/civbot/personas/${data.id}/version?ref=${sha}&host=${encodeURIComponent(site.host)}`}
            restoreFields={{ openedSha: site.file?.sha ?? '', host: site.host }}
            canRestore={canEdit}
          />
        {/key}
      </section>
    {/each}
  {/if}
</div>
