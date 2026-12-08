<script lang="ts" module>
  import type { WorkflowOrigin } from '$lib/server/user-workflows.service';

  export const ORIGIN_LABEL: Record<WorkflowOrigin, string> = {
    appblock: 'app block',
    onsite: 'site generator',
    comfy: 'Comfy Cloud (sends no prompt)',
    untagged: 'no source tag',
    other: 'other source',
  };
</script>

<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { orchestratorBlockedReasonLabel } from '@civitai/shared/orchestrator-blocked-reason';
  import { clipboardFeedback } from '$lib/clipboard.svelte';
  import { dateTime } from '$lib/format';
  import type { GeneratedWorkflow, WithheldOutput } from '$lib/server/user-workflows.service';
  import { unservedCopy } from '$lib/unserved-output';

  let { workflow, showOrigin }: { workflow: GeneratedWorkflow; showOrigin: boolean } = $props();

  const clipboard = clipboardFeedback();

  const withheldLabel = (o: WithheldOutput) => {
    if (o.reason) return `Blocked for the user: ${orchestratorBlockedReasonLabel(o.reason)}`;
    if (!o.unserved) return 'Not served (expired or no reason given)';
    const copy = unservedCopy(o.unserved);
    return `${copy.badge}: ${copy.detail}`;
  };
</script>

<li class="rounded-md border border-dark-4 p-3">
  <div class="flex flex-wrap items-center gap-2 text-xs text-dark-2">
    <span>{dateTime(workflow.createdAt)}</span>
    {#if showOrigin}
      <Badge variant="outline">{workflow.sourceTag ?? ORIGIN_LABEL[workflow.origin]}</Badge>
    {/if}
    {#if workflow.status && workflow.status.toLowerCase() !== 'succeeded'}
      <Badge variant="destructive">{workflow.status}</Badge>
    {/if}
    {#if workflow.workflow}
      <Badge variant="secondary">{workflow.workflow}</Badge>
    {/if}
    {#if workflow.ecosystem}
      <Badge variant="secondary">{workflow.ecosystem}</Badge>
    {/if}
    <span class="ml-auto flex items-center gap-1">
      {#if workflow.requestUrl}
        <!-- A new tab: the card sits inside a queue or a lookup the moderator is still working. -->
        <a
          href={workflow.requestUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="font-mono text-blue-400 underline"><code data-workflow-id>{workflow.id}</code></a
        >
      {:else}
        <code data-workflow-id class="select-all font-mono text-dark-0">{workflow.id}</code>
      {/if}
      <button
        type="button"
        class="text-blue-400 underline"
        onclick={() => clipboard.copy(workflow.id, 'id')}
      >
        {clipboard.copied('id') ? 'Copied' : clipboard.failed('id') ? 'Copy failed' : 'Copy'}
      </button>
    </span>
  </div>

  {#if workflow.prompt}
    <p class="mt-1 wrap-break-word text-sm text-dark-0">{workflow.prompt}</p>
  {:else if workflow.paramsMissing}
    <p class="mt-1 text-xs text-dark-2">No generation params recorded.</p>
  {/if}
  {#if workflow.negativePrompt}
    <p class="mt-1 wrap-break-word text-xs text-dark-2">
      <span class="text-dark-2">neg:</span>
      {workflow.negativePrompt}
    </p>
  {/if}

  {#if workflow.resources.length}
    <ul data-resources class="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-dark-2">
      {#each workflow.resources as r (r.versionId ?? r.air)}
        <li>
          {#if r.model}
            <a href={r.model.url} target="_blank" rel="noreferrer" class="text-blue-400 underline"
              >{r.model.name ?? `model ${r.model.id}`} · {r.model.versionName ??
                `version ${r.versionId}`}</a
            >
          {:else}
            <span class="font-mono">{r.name ?? r.air ?? `version ${r.versionId}`}</span>
          {/if}
          {#if r.strength !== null}<span>({r.strength})</span>{/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if workflow.media.length || workflow.withheld.length}
    <div class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
      {#each workflow.media as media, i (media.id + '@' + i)}
        <!-- Signed URLs expire; a stale panel shows broken tiles by design (nothing is proxied). -->
        {#if media.type === 'video'}
          <video src={media.url} controls muted class="w-full rounded"></video>
        {:else}
          <img src={media.url} alt="" loading="lazy" class="w-full rounded" />
        {/if}
      {/each}
      {#each workflow.withheld as output, i ((output.id ?? '') + '@' + i)}
        <div
          data-withheld
          class="flex aspect-square flex-col items-center justify-center gap-1 rounded border border-dashed border-dark-4 p-2 text-center text-xs text-amber-300"
        >
          <span>{withheldLabel(output)}</span>
          {#if output.reason}
            <code class="font-mono text-[10px] text-dark-2">{output.reason}</code>
          {/if}
          {#if output.id}<span class="break-all font-mono text-dark-2">{output.id}</span>{/if}
        </div>
      {/each}
    </div>
  {/if}
</li>
