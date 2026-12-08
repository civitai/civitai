<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { ORIGIN_LABEL } from '$lib/components/UserWorkflowCard.svelte';
  import { clipboardFeedback } from '$lib/clipboard.svelte';
  import { LINK_CLASS, dateTime } from '$lib/format';
  import type { GeneratedWorkflow } from '$lib/server/user-workflows.service';

  let { workflow }: { workflow: GeneratedWorkflow } = $props();

  const clipboard = clipboardFeedback();
</script>

<section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
  <div class="flex flex-wrap items-center gap-2">
    <code data-workflow-id class="font-mono text-sm break-all text-white">{workflow.id}</code>
    <button
      type="button"
      class="text-xs {LINK_CLASS}"
      onclick={() => clipboard.copy(workflow.id, 'id')}
    >
      {clipboard.copied('id') ? 'Copied' : clipboard.failed('id') ? 'Copy failed' : 'Copy'}
    </button>
    {#if workflow.status}
      <Badge
        variant={workflow.status.toLowerCase() === 'succeeded' ? 'secondary' : 'destructive'}
        >{workflow.status}</Badge
      >
    {/if}
    <Badge variant="outline">{workflow.sourceTag ?? ORIGIN_LABEL[workflow.origin]}</Badge>
    {#if workflow.workflow}<Badge variant="secondary">{workflow.workflow}</Badge>{/if}
    {#if workflow.ecosystem}<Badge variant="secondary">{workflow.ecosystem}</Badge>{/if}
  </div>
  <p class="mt-1 text-xs text-dark-2">
    Submitted {dateTime(workflow.createdAt)} · {workflow.media.length + workflow.withheld.length}
    outputs · {workflow.withheld.length} blocked or not served
  </p>

  <div class="mt-4 grid gap-4 lg:grid-cols-2">
    <div class="space-y-3">
      <div>
        <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">PROMPT</h2>
        {#if workflow.prompt}
          <p
            data-prompt
            class="mt-1 rounded-lg bg-dark-7 p-3 text-sm wrap-break-word whitespace-pre-wrap text-dark-0"
          >
            {workflow.prompt}
          </p>
        {:else}
          <p class="mt-1 text-sm text-dark-2">
            {workflow.paramsMissing ? 'No generation params recorded.' : 'None recorded.'}
          </p>
        {/if}
      </div>
      {#if workflow.negativePrompt}
        <div>
          <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">
            NEGATIVE PROMPT
          </h2>
          <p
            class="mt-1 rounded-lg bg-dark-7 p-3 text-sm wrap-break-word whitespace-pre-wrap text-dark-1"
          >
            {workflow.negativePrompt}
          </p>
        </div>
      {/if}
    </div>

    <div class="space-y-3">
      <div>
        <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">SETTINGS</h2>
        {#if workflow.settings.length}
          <dl
            data-settings
            class="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg bg-dark-7 p-3 text-sm"
          >
            {#each workflow.settings as setting (setting.key)}
              <dt class="text-dark-2">{setting.key}</dt>
              <dd class="min-w-0 break-all text-dark-0">{setting.value}</dd>
            {/each}
          </dl>
        {:else}
          <p class="mt-1 text-sm text-dark-2">None recorded.</p>
        {/if}
      </div>
      {#if workflow.resources.length}
        <div>
          <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">RESOURCES</h2>
          <ul data-resources class="mt-1 space-y-1 rounded-lg bg-dark-7 p-3 text-sm">
            {#each workflow.resources as r (r.versionId ?? r.air)}
              <li class="break-all">
                {#if r.model}
                  <a href={r.model.url} target="_blank" rel="noreferrer" class={LINK_CLASS}
                    >{r.model.name ?? `model ${r.model.id}`} · {r.model.versionName ??
                      `version ${r.versionId}`}</a
                  >
                {:else}
                  <span class="font-mono text-dark-0"
                    >{r.name ?? r.air ?? `version ${r.versionId}`}</span
                  >
                {/if}
                {#if r.strength !== null}<span class="text-dark-2">({r.strength})</span>{/if}
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    </div>
  </div>
</section>
