<script lang="ts">
  import { orchestratorBlockedReasonLabel } from '@civitai/shared/orchestrator-blocked-reason';
  import {
    ORCHESTRATOR_NSFW_LEVEL_LABELS,
    type OrchestratorNsfwLevel,
  } from '@civitai/shared/orchestrator-nsfw-level';
  import type { BlobOriginal } from '$lib/server/manager-blobs';
  import type { GeneratedMedia, WithheldOutput } from '$lib/server/user-workflows.service';
  import { unservedCopy } from '$lib/unserved-output';

  let {
    media,
    withheld,
    originals,
  }: {
    media: GeneratedMedia[];
    withheld: WithheldOutput[];
    /** Withheld outputs' originals by blob id; a missing or url-less one keeps its placeholder. */
    originals: Record<string, BlobOriginal>;
  } = $props();

  const originalOf = (o: WithheldOutput) => (o.id ? (originals[o.id] ?? null) : null);

  // A level this list does not know is shown as written: reading it as "Unrated" would be false.
  const levelLabel = (level: string | null) =>
    !level || level.toLowerCase() === 'na'
      ? 'Unrated'
      : (ORCHESTRATOR_NSFW_LEVEL_LABELS[level.toLowerCase() as OrchestratorNsfwLevel] ?? level);

  // Blocked outputs the orchestrator gives moderators no original for (moderation-blocked, CSAM-reviewed).
  const withoutOriginal = $derived(withheld.filter((o) => o.reason && !originalOf(o)?.url).length);
</script>

<section aria-label="Outputs" class="space-y-2">
  <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">OUTPUTS</h2>
  {#if !media.length && !withheld.length}
    <p class="text-sm text-dark-2">This request has no outputs.</p>
  {:else}
    {#if withoutOriginal}
      <p data-blocked-note class="text-xs text-dark-2">
        {withoutOriginal === 1 ? 'One blocked output has' : `${withoutOriginal} blocked outputs have`}
        no original moderators can view, so {withoutOriginal === 1 ? 'it shows' : 'they show'} as a
        placeholder.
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
          {#if original?.url}
            <!-- The unblurred original, on a link that expires in minutes. Never cached: the page is
                 no-store, and the link is not kept anywhere else. -->
            <div class="relative">
              {#if original.contentType?.startsWith('video/')}
                <video
                  src={original.url}
                  controls
                  muted
                  preload="metadata"
                  class="aspect-square w-full bg-dark-7 object-contain"
                ></video>
              {:else}
                <img
                  src={original.url}
                  alt=""
                  loading="lazy"
                  referrerpolicy="no-referrer"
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
