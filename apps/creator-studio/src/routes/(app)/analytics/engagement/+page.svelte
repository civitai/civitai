<script lang="ts">
  import * as Table from '@civitai/ui/components/ui/table/index.js';
  import { Chart } from '@civitai/ui/components/ui/chart/index.js';
  import { MultiCombobox } from '@civitai/ui/components/ui/multi-combobox/index.js';
  import {
    IconArrowUp,
    IconArrowDown,
    IconArrowsSort,
    IconExternalLink,
  } from '@tabler/icons-svelte';
  import { page } from '$app/state';
  import { tableSortState } from '$lib/state/table-sort.svelte';
  import { modelUrl } from '$lib/model-url';
  import { analyticsPageSize } from '$lib/stores/analytics-page-size';
  import Pagination from '$lib/components/Pagination.svelte';
  import AnalyticsHeader from '$lib/components/AnalyticsHeader.svelte';
  import { resolveHotRankPicks } from '$lib/analytics/hot-rank-chart';
  import { hotRankPicks } from '$lib/stores/hot-rank-picks';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  const num = (n: number) => n.toLocaleString();
  const perPage = $derived(analyticsPageSize.value);

  // Sort + page live in the URL (shallow routing). Default: most-downvoted first — the models to review.
  const sorting = tableSortState('engagement', () => data.tableSort, {
    sort: 'downvotes',
    dir: 'desc',
  });
  const sortKey = $derived(sorting.key);
  const sortDir = $derived(sorting.dir);
  const pageNum = $derived(Math.max(1, Number(page.url.searchParams.get('page')) || 1));

  const rows = $derived(data.engagement ?? []);
  const needAttention = $derived(rows.filter((m) => m.comments > 0 || m.downvotes > 0).length);
  const hotRank = (modelId: number): number | null => data.hotRanks?.ranks[modelId] ?? null;
  const sortValue = (m: NonNullable<PageData['engagement']>[number], key: string): number =>
    key === 'comments' ? m.comments : key === 'upvotes' ? m.upvotes : m.downvotes;
  const sorted = $derived.by(() => {
    const list = [...rows];
    const dir = sortDir === 'desc' ? -1 : 1;
    if (sortKey === 'hotRank')
      // "desc" = best rank first, like the counts. Unranked models go last in both directions.
      return list.sort((a, b) => {
        const ra = hotRank(a.modelId);
        const rb = hotRank(b.modelId);
        if (ra === null || rb === null) return (ra === null ? 1 : 0) - (rb === null ? 1 : 0);
        return dir * (rb - ra);
      });
    return list.sort((a, b) => dir * (sortValue(a, sortKey) - sortValue(b, sortKey)));
  });
  const totalPages = $derived(Math.max(1, Math.ceil(sorted.length / perPage)));
  const curPage = $derived(Math.min(pageNum, totalPages));
  const pageRows = $derived(sorted.slice((curPage - 1) * perPage, curPage * perPage));

  // Counted for the visible models only, after the page has rendered: for a creator with many models the
  // whole list takes too long to count. So this column can't be sorted.
  const pageIds = $derived(
    pageRows
      .map((m) => m.modelId)
      .sort((a, b) => a - b)
      .join(',')
  );
  let notified = $state.raw<{ ids: string; counts: Record<number, number> | null } | null>(null);
  $effect(() => {
    const ids = pageIds;
    if (!ids) return;
    const request = new AbortController();
    fetch(`/analytics/engagement/notified?ids=${ids}`, { signal: request.signal })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((counts) => {
        if (!request.signal.aborted) notified = { ids, counts };
      });
    return () => request.abort();
  });
  const notifiedLoading = $derived(notified?.ids !== pageIds);
  const notifiedNote = $derived(
    !notifiedLoading && !notified?.counts ? ' · Notified unavailable right now' : ''
  );

  // No snapshot day complete yet (the job is new or off): no column, rather than a column of "—" that
  // reads as "none of your models rank". A failed read still shows it, marked unavailable.
  const showHotRank = $derived(data.hotRanks === null || data.hotRanks.day !== null);
  const hotRankNote = $derived(
    data.hotRanks === null
      ? ' · Hot rank unavailable right now'
      : data.hotRankAsOf
        ? ` · Hot rank ${data.hotRankAsOf}`
        : ''
  );

  const SERIES_COLORS = ['#4dabf7', '#f783ac', '#ffa94d', '#69db7c', '#a78bfa', '#63e6be', '#ff8787', '#ffd43b'];
  const history = $derived(data.hotRanks?.history ?? {});
  const historyDays = $derived(data.hotRanks?.days ?? []);
  const nameById = $derived(new Map(rows.map((m) => [m.modelId, m.name ?? `Model ${m.modelId}`])));
  const modelName = (id: number) => nameById.get(id) ?? `Model ${id}`;
  const pickedIds = $derived(
    resolveHotRankPicks(hotRankPicks.value, data.hotRanks?.ranks ?? {}, history)
  );
  const pickOptions = $derived(
    Object.keys(history)
      .map(Number)
      .sort((a, b) => (hotRank(a) ?? Infinity) - (hotRank(b) ?? Infinity))
      .map((id) => ({ value: String(id), label: modelName(id) }))
  );
  const rankChartData = $derived({
    labels: historyDays.map((d) => d.slice(5)),
    datasets: pickedIds.map((id, i) => {
      const color = SERIES_COLORS[i % SERIES_COLORS.length];
      return {
        label: modelName(id),
        data: history[id] ?? [],
        borderColor: color,
        backgroundColor: color,
        pointRadius: 2,
        tension: 0.2,
      };
    }),
  });
  const rankChartOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      legend: { display: true, position: 'bottom' as const, labels: { boxWidth: 12, font: { size: 11 } } },
      tooltip: {
        callbacks: {
          label: (ctx: { dataset: { label?: string }; parsed: { y: number | null } }) =>
            ctx.parsed.y === null ? '' : `${ctx.dataset.label}: #${ctx.parsed.y.toLocaleString()}`,
        },
      },
    },
    scales: {
      x: { ticks: { maxTicksLimit: 10, autoSkip: true } },
      // Rank 1 is the best, so it sits at the top.
      y: { reverse: true, ticks: { precision: 0, callback: (v: number | string) => `#${Number(v).toLocaleString()}` } },
    },
  };
</script>

<AnalyticsHeader />

{#if data.engagement === null}
  <div class="placeholder">Engagement is temporarily unavailable — please try again shortly.</div>
{:else if rows.length === 0}
  <div class="rounded-lg border border-dashed border-dark-4 p-4 text-sm text-dark-3">
    <strong class="text-dark-2">No published models yet</strong> — they will show up here once you publish
    one.
  </div>
{:else}
  {#if historyDays.length > 1 && pickOptions.length > 0}
    <div class="cs-panel mb-4 p-4">
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p class="text-sm font-medium text-white">
          Hot rank over time
          <span class="text-xs text-dark-3"
            >· last {historyDays.length} nightly snapshots · higher is better · gaps are days a model
            was not ranked</span
          >
        </p>
        <MultiCombobox
          options={pickOptions}
          value={pickedIds.map(String)}
          onValueChange={(v) => hotRankPicks.set(v.map(Number))}
          placeholder="Pick models"
          class="w-full sm:w-96"
        />
      </div>
      {#if pickedIds.length > 0}
        <div class="h-72">
          <Chart type="line" data={rankChartData} options={rankChartOptions} class="h-full" />
        </div>
      {:else}
        <div class="flex h-40 items-center justify-center text-sm text-dark-3">
          Pick one or more models to chart.
        </div>
      {/if}
    </div>
  {/if}
  <div class="cs-panel p-4">
    <p class="mb-3 text-sm font-medium text-white">
      Engagement by model
      <span class="text-xs text-dark-3">· all-time{hotRankNote}{notifiedNote} · click a column to sort</span>
    </p>

    {#snippet sortHead(key: string, label: string, hint: string | undefined = undefined)}
      {@const active = sortKey === key}
      <Table.Head class="text-right {active ? 'bg-dark-5/40' : ''}">
        <button
          type="button"
          title={hint}
          onclick={() => sorting.toggle(key)}
          class="flex w-full cursor-pointer items-center justify-end gap-1 hover:text-white {active
            ? 'font-medium text-white'
            : 'text-dark-3'}"
        >
          <span>{label}</span>
          {#if active}
            {#if sortDir === 'asc'}<IconArrowUp
                size={14}
                class="text-blue-4"
              />{:else}<IconArrowDown size={14} class="text-blue-4" />{/if}
          {:else}
            <IconArrowsSort size={14} class="text-dark-4" />
          {/if}
        </button>
      </Table.Head>
    {/snippet}

    <div class="mb-3">
      <Pagination
        total={sorted.length}
        noun="model"
        {curPage}
        {totalPages}
        note="{num(needAttention)} with comments or downvotes"
      />
    </div>
    <Table.Root>
      <Table.Header>
        <Table.Row>
          <Table.Head>Model</Table.Head>
          {@render sortHead('comments', 'Comments')}
          {@render sortHead('upvotes', 'Upvotes')}
          {@render sortHead('downvotes', 'Downvotes')}
          {#if showHotRank}
            {@render sortHead(
              'hotRank',
              'Hot rank',
              'Position in the Hot feed, among every model it can show, before browsing-level filters. Updated nightly.'
            )}
          {/if}
          <Table.Head
            class="text-right text-dark-2"
            title="People who would be notified if you published a new version now: your followers plus anyone with the bell on for this model, minus people who muted it, turned these notifications off, or are blocked. A version published within 2 hours of the model itself notifies nobody. Updated hourly."
          >
            Notified
          </Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {#each pageRows as m (m.modelId)}
          <Table.Row>
            <Table.Cell>
              <a
                href={modelUrl(m.modelId, m)}
                target="_blank"
                rel="noreferrer"
                class="flex max-w-80 items-center gap-1 text-dark-1 hover:text-white hover:underline"
                title={m.name ?? `Model ${m.modelId}`}
              >
                <span class="block min-w-0 flex-1 truncate">{m.name ?? `Model ${m.modelId}`}</span>
                <IconExternalLink size={13} class="shrink-0 text-dark-3" />
              </a>
            </Table.Cell>
            <Table.Cell class="text-right tabular-nums {m.comments ? 'text-white' : 'text-dark-4'}">
              {m.comments ? num(m.comments) : '—'}
            </Table.Cell>
            <Table.Cell
              class="text-right tabular-nums {m.upvotes ? 'text-green-4' : 'text-dark-4'}"
            >
              {m.upvotes ? num(m.upvotes) : '—'}
            </Table.Cell>
            <Table.Cell
              class="text-right font-medium tabular-nums {m.downvotes
                ? 'text-red-4'
                : 'text-dark-4'}"
            >
              {m.downvotes ? num(m.downvotes) : '—'}
            </Table.Cell>
            {#if showHotRank}
              {@const rank = hotRank(m.modelId)}
              <Table.Cell class="text-right tabular-nums {rank ? 'text-white' : 'text-dark-4'}">
                {rank ? `#${num(rank)}` : '—'}
              </Table.Cell>
            {/if}
            {@const count = notifiedLoading ? undefined : notified?.counts?.[m.modelId]}
            <Table.Cell class="text-right tabular-nums {count ? 'text-white' : 'text-dark-2'}">
              {notifiedLoading ? '…' : count === undefined ? '—' : num(count)}
            </Table.Cell>
          </Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
    {#if totalPages > 1}
      <div class="mt-3">
        <Pagination total={sorted.length} noun="model" {curPage} {totalPages} />
      </div>
    {/if}
  </div>
{/if}
