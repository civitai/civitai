<script lang="ts">
  import { orchestratorBlockedReasonLabel } from '@civitai/shared/orchestrator-blocked-reason';
  import {
    ORCHESTRATOR_NSFW_LEVEL_LABELS,
    type OrchestratorNsfwLevel,
  } from '@civitai/shared/orchestrator-nsfw-level';
  import { SvelteSet } from 'svelte/reactivity';
  import { generationOriginalUrl } from '$lib/generation-original';
  import type { BlobView } from '$lib/server/manager-blobs';
  import type { GeneratedMedia, WithheldOutput } from '$lib/server/user-workflows.service';
  import { unservedCopy } from '$lib/unserved-output';

  let {
    workflowId,
    media,
    withheld,
    originals,
  }: {
    workflowId: string;
    media: GeneratedMedia[];
    withheld: WithheldOutput[];
    /** What each withheld output's blob offers a moderator, by blob id. */
    originals: Record<string, BlobView>;
  } = $props();

  const originalOf = (o: WithheldOutput) => (o.id ? (originals[o.id] ?? null) : null);

  // A level this list does not know is shown as written: reading it as "Unrated" would be false.
  const levelLabel = (level: string | null) =>
    !level || level.toLowerCase() === 'na'
      ? 'Unrated'
      : (ORCHESTRATOR_NSFW_LEVEL_LABELS[level.toLowerCase() as OrchestratorNsfwLevel] ?? level);

  // No original for moderators: the route withholds it (moderation-blocked, CSAM-reviewed).
  const withheldOriginals = $derived(
    withheld.filter((o) => o.reason && originalOf(o)?.status === 'withheld').length
  );
  // The route could not be asked: whether an original exists is unknown, and a reload may show it.
  const unreadable = $derived(
    withheld.filter((o) => originalOf(o)?.status === 'unreadable').length
  );
  // Originals the proxy refused when the browser asked (the output changed, or the orchestrator failed).
  const failed = new SvelteSet<string>();
</script>

<section aria-label="Outputs" class="space-y-2">
  <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">OUTPUTS</h2>
  {#if !media.length && !withheld.length}
    <p class="text-sm text-dark-2">This request has no outputs.</p>
  {:else}
    {#if withheldOriginals}
      <p data-blocked-note class="text-xs text-dark-2">
        {withheldOriginals === 1
          ? 'One blocked output has'
          : `${withheldOriginals} blocked outputs have`}
        no original moderators can view, so {withheldOriginals === 1 ? 'it shows' : 'they show'} as a
        placeholder.
      </p>
    {/if}
    {#if unreadable}
      <p data-unreadable-note class="text-xs text-red-300">
        The orchestrator could not be asked for {unreadable === 1
          ? "one blocked output's original"
          : `${unreadable} blocked outputs' originals`}; reload to try again.
      </p>
    {/if}
    <ul
      class="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3 p-0"
    >
      {#each withheld as output, i ((output.id ?? '') + '@b' + i)}
        {@const original = originalOf(output)}
        <li
          data-blocked={output.reason ? '' : undefined}
          data-unserved={output.reason ? undefined : (output.unserved ?? 'unknown')}
          class={[
            'overflow-hidden rounded-xl border bg-dark-6',
            output.reason || output.unserved !== 'generating' ? 'border-red-500/40' : 'border-dark-4',
          ]}
        >
          {#if original?.status === 'original' && output.id && !failed.has(output.id)}
            <!-- Streamed from this app per view (resolved fresh, never cached, every view recorded):
                 the orchestrator's link never reaches the browser. -->
            <div class="relative">
              {#if original.contentType?.startsWith('video/')}
                <video
                  src={generationOriginalUrl(workflowId, output.id)}
                  onerror={() => output.id && failed.add(output.id)}
                  controls
                  muted
                  preload="metadata"
                  class="aspect-square w-full bg-dark-7 object-contain"
                ></video>
              {:else}
                <img
                  src={generationOriginalUrl(workflowId, output.id)}
                  onerror={() => output.id && failed.add(output.id)}
                  alt=""
                  loading="lazy"
                  class="aspect-square w-full bg-dark-7 object-contain"
                />
              {/if}
              {#if output.reason}
                <span
                  class="absolute top-2 left-2 rounded bg-red-600/90 px-1.5 py-px text-[11px] font-semibold text-white"
                >
                  Blocked for the user
                </span>
              {/if}
            </div>
          {:else}
            <div
              class="flex aspect-square flex-col items-center justify-center gap-1 bg-dark-7 p-3 text-center"
            >
              {#if output.reason}
                <span
                  class="rounded bg-red-500/20 px-1.5 py-px text-[11px] font-semibold text-red-200"
                >
                  Blocked for the user
                </span>
                {#if output.id && failed.has(output.id)}
                  <span class="text-xs text-red-300">The original didn't load; reload to try again.</span>
                {/if}
              {:else}
                {@const copy = unservedCopy(output.unserved)}
                <span
                  class={[
                    'rounded px-1.5 py-px text-[11px] font-semibold',
                    output.unserved === 'generating'
                      ? 'bg-blue-500/20 text-blue-200'
                      : 'bg-red-500/20 text-red-200',
                  ]}
                >
                  {copy.badge}
                </span>
                <span class="text-xs text-dark-2">{copy.detail}</span>
              {/if}
            </div>
          {/if}
          <div class="space-y-0.5 p-3 text-xs">
            {#if output.reason}
              <p data-reason class="break-all text-red-300">
                {orchestratorBlockedReasonLabel(output.reason)}
                <code class="ml-1 font-mono text-[10px] text-dark-2">{output.reason}</code>
              </p>
            {/if}
            <p class="text-dark-2">
              Scanner rating <span class="text-white">{levelLabel(output.nsfwLevel)}</span>
            </p>
            {#if original?.blockedReason}
              <p data-blob-blocked class="break-all text-dark-2">
                Blob blocked: <span class="text-red-300"
                  >{orchestratorBlockedReasonLabel(original.blockedReason)}</span
                >
              </p>
            {/if}
            {#if original?.review}
              <p data-blob-review class="break-all text-dark-2">
                Review: <span class="text-white">{original.review}</span>
              </p>
            {/if}
            {#if output.id}<p class="font-mono break-all text-dark-2">{output.id}</p>{/if}
          </div>
        </li>
      {/each}
      {#each media as output, i (output.id + '@s' + i)}
        <li data-shown class="overflow-hidden rounded-xl border border-dark-4 bg-dark-6">
          <!-- Signed URLs expire; a stale page shows broken tiles by design (nothing is proxied). -->
          {#if output.type === 'video'}
            <video
              src={output.url}
              controls
              muted
              class="aspect-square w-full bg-dark-7 object-contain"
            ></video>
          {:else}
            <img
              src={output.url}
              alt=""
              loading="lazy"
              class="aspect-square w-full bg-dark-7 object-contain"
            />
          {/if}
          <div class="space-y-0.5 p-3 text-xs">
            <p class="text-dark-2">
              Scanner rating <span class="text-white">{levelLabel(output.nsfwLevel)}</span>
            </p>
            <p class="font-mono break-all text-dark-2">{output.id}</p>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>
