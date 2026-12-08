<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { userLookupUrl } from '$lib/entity-url';
  import { LINK_CLASS, num } from '$lib/format';
  import type { RequestOwner } from '$lib/server/generation-request';
  import type { WorkflowCharge } from '$lib/server/user-workflows.service';

  let {
    owner,
    ownerId,
    charges,
  }: { owner: RequestOwner | null; ownerId: number; charges: WorkflowCharge[] | null } = $props();

  const ACCOUNT_DOT: Record<string, string> = {
    blue: 'bg-blue-500',
    green: 'bg-green-500',
    yellow: 'bg-yellow-400',
    red: 'bg-red-500',
  };
</script>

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
        {#if owner.deletedAt}<Badge variant="secondary">Deleted</Badge>{/if}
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
    {#if charges === null}
      <p class="mt-1 text-sm text-dark-2">The orchestrator's answer carried no charges.</p>
    {:else if !charges.length}
      <p class="mt-1 text-sm text-dark-2">Nothing was charged.</p>
    {:else}
      <ul data-charges class="mt-1 space-y-1 text-sm">
        {#each charges as charge (charge.accountType)}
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
