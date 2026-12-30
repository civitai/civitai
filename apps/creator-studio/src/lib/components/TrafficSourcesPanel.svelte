<script lang="ts">
  import { Chart } from '@civitai/ui/components/ui/chart/index.js';
  import { ToggleGroup, ToggleGroupItem } from '@civitai/ui/components/ui/toggle-group/index.js';
  import ChartTypeToggle from '$lib/components/ChartTypeToggle.svelte';
  import { chartType } from '$lib/stores/chart-type';
  import { formatRange, type DateRange } from '$lib/date-range';
  import {
    SOURCE_STYLES,
    bucketSources,
    sourceTotals,
    type SourceInterval,
    type SourceKey,
    type SourcePoint,
  } from '$lib/analytics/model-view-sources';

  let {
    points,
    range,
    through,
  }: { points: SourcePoint[] | null; range: DateRange; through: string } = $props();

  let interval = $state<SourceInterval>('day');
  let hidden = $state<SourceKey[]>([]);

  const totals = $derived(sourceTotals(points ?? []));
  const allViews = $derived([...totals.values()].reduce((sum, n) => sum + n, 0));
  const hasSources = $derived([...totals.keys()].some((key) => key !== 'unrecorded'));
  const present = $derived(SOURCE_STYLES.filter((s) => (totals.get(s.key) ?? 0) > 0));
  const shown = $derived(present.filter((s) => !hidden.includes(s.key)));

  const share = (views: number) => {
    const pct = (views / allViews) * 100;
    return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
  };
  const dayLabel = (iso: string) => iso.slice(5).replace('-', '/');

  const bars = $derived(chartType.value === 'bar');
  const chartData = $derived.by(() => {
    const { buckets, valuesFor } = bucketSources(points ?? [], { range, through, interval });
    return {
      labels: buckets.map((b) => (interval === 'week' ? `From ${dayLabel(b)}` : dayLabel(b))),
      datasets: shown.map((s) => ({
        label: s.label,
        data: valuesFor(s.key),
        borderColor: s.color,
        backgroundColor: s.color,
        borderDash: s.dashed ? [5, 4] : [],
        borderWidth: bars ? 0 : 2,
        tension: 0.3,
        fill: false,
        pointRadius: interval === 'week' ? 3 : 0,
        maxBarThickness: 48,
      })),
    };
  });
  const options = $derived({
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      // The source buttons above the chart are its legend.
      legend: { display: false },
      tooltip: {
        filter: (item: { raw: unknown }) => Number(item.raw) > 0,
        itemSort: (a: { raw: unknown }, b: { raw: unknown }) => Number(b.raw) - Number(a.raw),
      },
    },
    scales: {
      x: { stacked: bars, ticks: { maxTicksLimit: 8, autoSkip: true, maxRotation: 0 } },
      y: { stacked: bars, beginAtZero: true, ticks: { precision: 0 } },
    },
  });
</script>

<div class="mb-4 cs-panel p-4">
  <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
    <p class="text-sm font-medium text-white">
      Where page views came from
      <span class="text-xs text-dark-3">· for {formatRange(range)}</span>
    </p>
    {#if hasSources}
      <div class="flex flex-wrap items-center gap-2">
        <ToggleGroup
          type="single"
          value={interval}
          onValueChange={(v: string) => {
            if (v) interval = v as SourceInterval;
          }}
          variant="outline"
          size="sm"
        >
          <ToggleGroupItem value="day" class="text-xs">Daily</ToggleGroupItem>
          <ToggleGroupItem value="week" class="text-xs">Weekly</ToggleGroupItem>
        </ToggleGroup>
        <ChartTypeToggle />
      </div>
    {/if}
  </div>

  {#if !points}
    <div class="flex h-24 items-center justify-center text-center text-sm text-dark-3">
      Traffic sources couldn't be loaded. Try again in a few minutes.
    </div>
  {:else if !hasSources}
    <div class="flex h-24 items-center justify-center text-center text-sm text-dark-3">
      {allViews > 0
        ? 'Sources were not recorded yet in this period.'
        : 'No page views in this period.'}
    </div>
  {:else}
    <ToggleGroup
      type="multiple"
      value={shown.map((s) => s.key)}
      onValueChange={(v: string[]) => {
        hidden = present.map((s) => s.key).filter((key) => !v.includes(key));
      }}
      variant="outline"
      size="sm"
      spacing={1.5}
      class="mb-3 flex-wrap"
    >
      {#each present as s (s.key)}
        {@const views = totals.get(s.key) ?? 0}
        <ToggleGroupItem value={s.key} class="gap-1.5 text-xs">
          <span class="inline-block h-2 w-2 rounded-full" style="background:{s.color}"></span>
          {s.label}
          <span class="text-dark-2 tabular-nums">{views.toLocaleString()} · {share(views)}</span>
        </ToggleGroupItem>
      {/each}
    </ToggleGroup>

    {#if shown.length > 0}
      <div class="h-72">
        {#key chartType.value}
          <Chart type={chartType.value} data={chartData} {options} class="h-full" />
        {/key}
      </div>
    {:else}
      <div class="flex h-40 items-center justify-center text-center text-sm text-dark-3">
        Pick one or more sources.
      </div>
    {/if}
    <p class="mt-3 text-xs text-dark-3">
      Counts page views, not people. Days are in UTC.
      {#if totals.has('unrecorded')}
        “Not recorded” is views the site couldn't trace, including any from before sources were
        tracked.
      {/if}
    </p>
  {/if}
</div>
