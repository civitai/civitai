<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import LookupSearch from '$lib/components/LookupSearch.svelte';
  import { ORIGIN_LABEL } from '$lib/components/UserWorkflowCard.svelte';
  import { clipboardFeedback } from '$lib/clipboard.svelte';
  import { userLookupUrl } from '$lib/entity-url';
  import { LINK_CLASS, dateTime, num } from '$lib/format';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const clipboard = clipboardFeedback();

  const LEVEL_LABEL: Record<string, string> = {
    pg: 'PG',
    pg13: 'PG-13',
    r: 'R',
    x: 'X',
    xxx: 'XXX',
    na: 'Unrated',
  };
  const levelLabel = (level: string | null) =>
    level ? (LEVEL_LABEL[level.toLowerCase()] ?? level) : 'Unrated';

  const ACCOUNT_DOT: Record<string, string> = {
    blue: 'bg-blue-500',
    green: 'bg-green-500',
    yellow: 'bg-yellow-400',
    red: 'bg-red-500',
  };
</script>

<header class="page-header">
  <h1>Generation request</h1>
  <p>One request's prompt, settings and every output, blocked or not.</p>
</header>

<LookupSearch
  q=""
  path="/generation"
  placeholder="Open another: a workflow id, or a link that contains one"
/>

{#if data.request.kind === 'invalid'}
  <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
    <p class="text-sm text-dark-2">That is not a workflow id.</p>
  </section>
{:else if data.request.kind === 'notFound'}
  <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
    <p class="text-sm text-dark-2">
      The orchestrator has no such request for
      <a href={userLookupUrl(data.request.ownerId)} class={LINK_CLASS}
        >user #{data.request.ownerId}</a
      >. Requests are kept for about 30 days, so an older one is gone; a deleted one is too.
    </p>
  </section>
{:else if data.request.kind === 'unavailable'}
  <section class="rounded-xl border border-red-500/30 bg-red-500/10 p-5">
    <p class="text-sm text-red-300">
      {data.request.error} Whether this request exists is unknown; reload to try again.
    </p>
  </section>
{:else}
  {@const { workflow, outputs, owner, ownerId } = data.request}
  <div class="grid gap-5 xl:grid-cols-[1fr_320px]">
    <div class="min-w-0 space-y-5">
      <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
        <div class="flex flex-wrap items-center gap-2">
          <code data-workflow-id class="font-mono text-sm break-all text-white">{workflow.id}</code>
          <button
            type="button"
            class="text-xs text-blue-400 underline"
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
          Submitted {dateTime(workflow.createdAt)} · {outputs.shown.length + outputs.blocked.length}
          outputs · {outputs.blocked.length} blocked or not served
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

      <section aria-label="Outputs" class="space-y-2">
        <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">OUTPUTS</h2>
        {#if !outputs.shown.length && !outputs.blocked.length}
          <p class="text-sm text-dark-2">This request has no outputs.</p>
        {:else}
          <ul
            class="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3 p-0"
          >
            {#each outputs.blocked as output, i ((output.id ?? '') + '@b' + i)}
              <li
                data-blocked
                class="overflow-hidden rounded-xl border border-red-500/40 bg-dark-6"
              >
                <div
                  class="flex aspect-square flex-col items-center justify-center gap-1 bg-dark-7 p-3 text-center"
                >
                  <span
                    class="rounded bg-red-500/20 px-1.5 py-px text-[11px] font-semibold text-red-200"
                  >
                    {output.reason ? 'Blocked' : 'Not served'}
                  </span>
                  <span class="text-xs text-dark-2">
                    {output.reason
                      ? "The image isn't available to moderators yet."
                      : 'Expired, or the orchestrator gave no reason.'}
                  </span>
                </div>
                <div class="space-y-0.5 p-3 text-xs">
                  {#if output.reason}<p class="break-all text-red-300">{output.reason}</p>{/if}
                  <p class="text-dark-2">
                    Scanner rating <span class="text-white">{levelLabel(output.nsfwLevel)}</span>
                  </p>
                  {#if output.id}<p class="font-mono break-all text-dark-3">{output.id}</p>{/if}
                </div>
              </li>
            {/each}
            {#each outputs.shown as media, i (media.id + '@s' + i)}
              <li data-shown class="overflow-hidden rounded-xl border border-dark-4 bg-dark-6">
                <!-- Signed URLs expire; a stale page shows broken tiles by design (nothing is proxied). -->
                {#if media.type === 'video'}
                  <video
                    src={media.url}
                    controls
                    muted
                    class="aspect-square w-full bg-dark-7 object-contain"
                  ></video>
                {:else}
                  <img
                    src={media.url}
                    alt=""
                    loading="lazy"
                    class="aspect-square w-full bg-dark-7 object-contain"
                  />
                {/if}
                <div class="space-y-0.5 p-3 text-xs">
                  <p class="text-dark-2">
                    Scanner rating <span class="text-white">{levelLabel(media.nsfwLevel)}</span>
                  </p>
                  <p class="font-mono break-all text-dark-3">{media.id}</p>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </div>

    <aside class="space-y-4">
      <section class="rounded-xl border border-dark-4 bg-dark-6 p-4">
        <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">USER</h2>
        <a href={userLookupUrl(ownerId)} class="mt-1 block text-sm font-semibold {LINK_CLASS}">
          {owner?.username ?? `#${ownerId}`}
        </a>
        <p class="text-xs text-dark-2">#{ownerId}</p>
        <div class="mt-2 flex flex-wrap gap-1.5">
          {#if !owner}
            <Badge variant="destructive">No such account</Badge>
          {:else}
            {#if owner.deletedAt}<Badge variant="destructive">Deleted</Badge>{/if}
            {#if owner.bannedAt}<Badge variant="destructive">Banned</Badge>{/if}
            {#if owner.muted}<Badge variant="destructive">Muted</Badge>{/if}
          {/if}
        </div>
        <a
          href={userLookupUrl(ownerId, 'generation')}
          class="mt-3 inline-block text-xs {LINK_CLASS}">Their other generations →</a
        >
      </section>

      <section class="rounded-xl border border-dark-4 bg-dark-6 p-4">
        <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">BUZZ</h2>
        {#if workflow.charges === null}
          <p class="mt-1 text-sm text-dark-2">The orchestrator's answer carried no charges.</p>
        {:else if !workflow.charges.length}
          <p class="mt-1 text-sm text-dark-2">Nothing was charged.</p>
        {:else}
          <ul data-charges class="mt-1 space-y-1 text-sm">
            {#each workflow.charges as charge (charge.accountType)}
              <li class="flex items-center justify-between gap-2">
                <span class="flex items-center gap-1.5 capitalize">
                  <span class="size-2 rounded-full {ACCOUNT_DOT[charge.accountType] ?? 'bg-dark-3'}"
                  ></span>
                  {charge.accountType}
                </span>
                <span class="text-white">
                  {num(charge.debited)}
                  {#if charge.credited}
                    <span class="text-xs text-emerald-300">({num(charge.credited)} refunded)</span>
                  {/if}
                </span>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </aside>
  </div>
{/if}
