<script lang="ts">
  import { page } from '$app/state';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import WarningAlert from '$lib/components/WarningAlert.svelte';
  import HistoryPanel from '../../HistoryPanel.svelte';
  import LiveCheck from '../../LiveCheck.svelte';
  import DocumentEditor from './DocumentEditor.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const canEdit = $derived(!!data.grants['civbot.knowledge.edit']);
  const creating = $derived(data.id === 'new');
</script>

<div class="flex flex-col gap-4">
  <a href="/civbot/knowledge" class="text-xs text-dark-2 hover:text-white">← All documents</a>

  {#if !data.configured}
    <WarningAlert message="The knowledge repo is not configured on this deployment." />
  {:else if 'error' in data && data.error}
    <ErrorAlert message={data.error} />
  {:else if 'file' in data}
    <h2 class="text-lg font-semibold text-dark-0">
      {creating ? 'New document' : (data.document?.title ?? data.id)}
    </h2>
    {#if !creating}
      <p class="text-xs text-dark-2">documents/{data.id}.md</p>
      <LiveCheck
        action="?/liveCheck"
        fields={{}}
        run={page.url.searchParams.get('check')}
      />
    {/if}

    {#if !creating && !data.file}
      <WarningAlert message="This document is deleted. View a version below and restore it." />
    {:else if data.file && !data.document}
      <WarningAlert
        message="This file doesn't read ({data.invalid}), so the registry skips it. Restore a version below, or fix it in the repo."
      />
      <pre class="max-h-96 overflow-auto rounded-md border border-dark-4 p-2 text-xs">{data.file.text}</pre>
    {:else}
      {#if data.invalid}
        <WarningAlert message="The registry skips this file as it is: {data.invalid}. Saving needs it fixed." />
      {/if}
      {#key data.file?.sha ?? 'new'}
        <DocumentEditor
          document={data.document ?? null}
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
          versionUrl={(sha) => `/civbot/knowledge/${data.id}/version?ref=${sha}`}
          restoreFields={{ openedSha: data.file?.sha ?? '' }}
          canRestore={canEdit}
        />
      {/key}
    {/if}
  {/if}
</div>
