<script lang="ts">
  import { orchestratorBlockedReasonLabel } from '@civitai/shared/orchestrator-blocked-reason';
  import {
    ORCHESTRATOR_NSFW_LEVEL_LABELS,
    type OrchestratorNsfwLevel,
  } from '@civitai/shared/orchestrator-nsfw-level';
  import type { GeneratedMedia, WithheldOutput } from '$lib/server/user-workflows.service';
  import { unservedCopy } from '$lib/unserved-output';

  let { media, withheld }: { media: GeneratedMedia[]; withheld: WithheldOutput[] } = $props();

  // A level this list does not know is shown as written: reading it as "Unrated" would be false.
  const levelLabel = (level: string | null) =>
    !level || level.toLowerCase() === 'na'
      ? 'Unrated'
      : (ORCHESTRATOR_NSFW_LEVEL_LABELS[level.toLowerCase() as OrchestratorNsfwLevel] ?? level);

  const anyBlocked = $derived(withheld.some((o) => o.reason));
</script>

<section aria-label="Outputs" class="space-y-2">
  <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">OUTPUTS</h2>
  {#if !media.length && !withheld.length}
    <p class="text-sm text-dark-2">This request has no outputs.</p>
  {:else}
    {#if anyBlocked}
      <p data-blocked-note class="text-xs text-dark-2">
        Blocked outputs show as placeholders: their images aren't available to moderators yet.
      </p>
    {/if}
    <ul
      class="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3 p-0"
    >
      {#each withheld as output, i ((output.id ?? '') + '@b' + i)}
        <li
          data-blocked={output.reason ? '' : undefined}
          data-unserved={output.reason ? undefined : (output.unserved ?? 'unknown')}
          class={[
            'overflow-hidden rounded-xl border bg-dark-6',
            output.reason || output.unserved !== 'generating' ? 'border-red-500/40' : 'border-dark-4',
          ]}
        >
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
