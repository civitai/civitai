<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { IconZoomCancel } from '@tabler/icons-svelte';
  import NumberedPager from '$lib/components/NumberedPager.svelte';
  import TriageFilterChips, {
    type ChipGroup,
  } from '$lib/components/triage/TriageFilterChips.svelte';
  import TriagePageHeader from '$lib/components/triage/TriagePageHeader.svelte';
  import TriageParamTabs from '$lib/components/triage/TriageParamTabs.svelte';
  import { shortAge } from '$lib/format';
  import { GENERATION_DISPUTE_PAGE_SIZE, generationDisputeUrl } from '$lib/generation-dispute';
  import { urlWith } from '$lib/url';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const f = $derived(data.filters);
  const tabs = [
    { value: 'Pending', label: 'Pending' },
    { value: 'Overturned', label: 'Overturned' },
    { value: 'Upheld', label: 'Upheld' },
    { value: 'Expired', label: 'Expired' },
  ];
  const waitingGroup = $derived({
    key: 'waiting',
    label: 'Waiting',
    values: ['all', '1'],
    labels: { all: 'All', '1': 'Waiting over 24h' },
    active: f.waiting ? '1' : 'all',
    defaultValue: 'all',
    toggle: true,
    compact: true,
  } satisfies ChipGroup);
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
</script>

<div class="flex flex-col gap-4">
  <TriagePageHeader
    title="Generation disputes"
    subtitle="Users who think a generator block is wrong. Overturning re-rates the outputs and refunds the request's Buzz; upholding tells the user why."
    placeholder="Username, user id or workflow id"
    searchLabel="Search generation disputes"
  />

  <div class="flex flex-wrap items-center gap-3">
    <TriageParamTabs
      {tabs}
      current={f.tab}
      param="tab"
      defaultValue="Pending"
      label="Dispute status"
      selectionParam="selected"
      counts={data.counts ?? undefined}
    />
    {#if f.tab === 'Pending'}
      <TriageFilterChips groups={[waitingGroup]} selectionParam="selected" />
    {/if}
  </div>

  {#if !data.items.length}
    <div class="flex flex-col items-center gap-1 rounded-xl border border-dark-4 bg-dark-6 p-8 text-center">
      <IconZoomCancel class="mb-1 size-5 text-dark-2" aria-hidden="true" />
      <p class="m-0 text-sm font-medium text-white">
        No {f.tab.toLowerCase()} disputes{f.q ? ` match "${f.q}"` : ''}.
      </p>
    </div>
  {:else}
    <ul class="m-0 flex list-none flex-col gap-2 p-0" data-dispute-list>
      {#each data.items as d (d.id)}
        <li>
          <a
            href={generationDisputeUrl(d.id)}
            class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-dark-4 bg-dark-6 px-4 py-3 hover:bg-dark-5"
          >
            <span class="font-semibold text-white">{d.username ?? `#${d.userId}`}</span>
            <span class="text-xs text-dark-2">#{d.id}</span>
            <span class="text-xs {d.status === 'Pending' ? 'text-amber-300' : 'text-dark-2'}">
              {d.status === 'Pending' || d.status === 'Resolving' ? 'waiting' : 'filed'}
              {shortAge(d.createdAt)}
            </span>
            <span class="text-xs text-dark-1">{plural(d.outputs.length, 'disputed output')}</span>
            {#if d.status === 'Resolving'}
              <span class="rounded bg-blue-500/20 px-1.5 py-px text-[11px] text-blue-200">
                Overturn in progress{d.resolvingBy ? ` · ${d.resolvingBy}` : ''}
              </span>
            {/if}
            {#if d.mayHaveExpired && (d.status === 'Pending' || d.status === 'Resolving')}
              <span class="rounded bg-red-500/20 px-1.5 py-px text-[11px] text-red-200">
                May have expired
              </span>
            {/if}
            {#if d.userNote}
              <span class="basis-full truncate text-xs text-dark-2 italic">“{d.userNote}”</span>
            {/if}
          </a>
        </li>
      {/each}
    </ul>
    <NumberedPager
      page={data.page}
      total={data.total}
      perPage={GENERATION_DISPUTE_PAGE_SIZE}
      label="disputes"
      onPageChange={(p) => goto(urlWith(page.url, { page: p > 1 ? p : null }))}
    />
  {/if}
</div>
