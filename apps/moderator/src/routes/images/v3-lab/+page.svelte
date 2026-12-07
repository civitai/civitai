<script lang="ts">
  import { applyAction, enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { browsingLevelLabels, type BrowsingLevel } from '@civitai/shared/browsing-levels';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '@civitai/ui/components/ui/table/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { LINK_CLASS } from '$lib/format';
  import { page } from '$app/state';
  import {
    NOT_AVAILABLE,
    browseSchema,
    shadowLabel,
    type LabChip,
    type LabRunView,
  } from '$lib/v3-lab';
  import Agreement from './Agreement.svelte';
  import BrowseFilters from './BrowseFilters.svelte';
  import Daily from './Daily.svelte';
  import Disagreements from './Disagreements.svelte';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  let submitting = $state(false);

  // A refusal can mean the breaker just tripped: reload page data either way, which the default
  // handling only does on success.
  const applyAndReload: SubmitFunction = () => {
    submitting = true;
    return async ({ result }) => {
      try {
        await applyAction(result);
        await invalidateAll();
      } finally {
        submitting = false;
      }
    };
  };

  // Held here, not read from `form`: SvelteKit clears `form` on any navigation, and changing a browse
  // filter must not throw away a run that already counted against the limits.
  let lastRun = $state<LabRunView | null>(null);

  const runAndKeep: SubmitFunction = () => {
    submitting = true;
    lastRun = null;
    return async ({ result }) => {
      try {
        // A refusal of the whole request carries no per-id list, so only a success sets a run.
        if (result.type === 'success' && result.data?.scores) lastRun = result.data as LabRunView;
        await applyAction(result);
        await invalidateAll();
      } finally {
        submitting = false;
      }
    };
  };
  // The same schema the server parses with, so both sides agree on the defaults; the surface is the
  // one the server resolved, which drops a surface the shown head does not have.
  const browse = $derived({
    ...browseSchema.parse(Object.fromEntries(page.url.searchParams)),
    surface: data.options?.surface ?? '',
  });
  const live = $derived(data.heads.some((h) => h.status === 'live'));

  const level = (value: number) => browsingLevelLabels[value as BrowsingLevel] ?? String(value);
  const pct = (p: number) => `${(p * 100).toFixed(1)}%`;
  const allProbs = (chip: LabChip) =>
    Object.entries(chip.probs ?? {})
      .map(([c, p]) => `${c} ${pct(p)}`)
      .join(' · ');
</script>

<svelte:head><title>V3 Lab</title></svelte:head>

<div class="flex flex-col gap-5">
  <div>
    <h1 class="text-xl text-white">V3 Lab</h1>
    <p class="text-sm text-dark-2">
      Scores images you choose with every loaded V3 head, next to V1's rating, the V2 shadow axes and any Knights
      or moderator answer. Shows scores only, never the image. Up to {data.limits.perRun} images per run,
      {data.limits.perModeratorPerHour} an hour. We store no embedding; the orchestrator's embedding cache holds
      one for up to about 30 days.
    </p>
  </div>

  <div class="flex flex-wrap items-center gap-2 text-sm">
    <span class="text-dark-2">Heads</span>
    {#if data.headError}
      <span class="text-red-300">malformed</span>
    {:else}
      {#each data.heads as head (head.name)}
        <Badge
          variant={head.status === 'live' ? 'secondary' : 'outline'}
          class={head.status === 'live' ? '' : 'opacity-50'}
        >
          {head.name} <span class="text-dark-2">({head.question})</span>
          <span class="font-mono text-xs">{head.sha}</span>
          {#if head.status === 'pending'}pending ·{/if}
          {shadowLabel(head)}
        </Badge>
      {:else}
        <span class="text-white">not configured</span>
      {/each}
    {/if}
  </div>

  {#if !data.enabled}
    <p class="text-sm text-dark-2">The Lab is turned off.</p>
  {/if}

  {#if data.stopped === null}
    <ErrorAlert message="Could not load the Lab's state." />
  {:else if data.stopped}
    <div class="rounded-xl border border-red-500/30 bg-red-500/10 p-5 text-sm text-red-300">
      <p>The Lab is stopped: a submit's outcome could not be read, so it may have run.</p>
      {#if data.tripped?.length}
        <p class="mt-1">{data.tripped.map((r) => `Run ${r.id} (${r.imageId === null ? 'a link' : `image ${r.imageId}`})`).join(', ')}</p>
      {/if}
      {#if data.canReset && data.tripped?.length}
        <form method="POST" action="?/resetBreaker" use:enhance={applyAndReload} class="mt-3">
          <input type="hidden" name="runIds" value={data.tripped.map((r) => r.id).join(',')} />
          <Button type="submit" variant="destructive" disabled={submitting}>Reset the Lab</Button>
        </form>
      {/if}
    </div>
  {/if}

  {#if data.enabled && data.canBrowse && data.stopped === false && live}
    <form method="POST" action="?/run" class="rounded-xl border border-dark-4 bg-dark-6 p-5" use:enhance={runAndKeep}>
      <Label for="ids">Civitai image links or image ids{data.linksEnabled ? ', or https image links' : ''}</Label>
      <Textarea id="ids" name="ids" rows={2} placeholder="123, https://civitai.com/images/456" class="mt-1" />
      <Button type="submit" class="mt-3" disabled={submitting}>
        {submitting ? 'Scoring…' : 'Score'}
      </Button>
    </form>
  {:else if data.enabled && !data.canBrowse}
    <p class="text-sm text-dark-2">You do not hold the grant to run the Lab.</p>
  {/if}

  {#if form && 'error' in form && form.error}
    <ErrorAlert message={form.error} />
  {:else if form && 'reset' in form}
    <p class="text-sm text-dark-2">The Lab is reset.</p>
  {/if}
  {#if lastRun?.contextFailed}
    <ErrorAlert message="Could not read V1, V2 and Knights for these images; their columns are blank." />
  {/if}
  {#if lastRun?.rejected}
    <ErrorAlert message="The orchestrator refused a submit, so the batch stopped. The server log has the status." />
  {:else if lastRun?.stopped}
    <p class="text-sm text-dark-2">The batch stopped early; the rest were not submitted.</p>
  {/if}
  {#if lastRun?.refused.length}
    <p class="text-sm text-dark-2">{lastRun.refused.join(', ')}: {NOT_AVAILABLE}</p>
  {/if}

  {#if lastRun?.scores.length}
    <div class="rounded-xl border border-dark-4 bg-dark-6 p-5">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Image</TableHead>
            <TableHead>V3 heads</TableHead>
            <TableHead>V1</TableHead>
            <TableHead>V2 (S / V)</TableHead>
            <TableHead>Knights</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {#each lastRun.scores as score (score.label)}
            <TableRow>
              <TableCell class="max-w-64 truncate">
                {#if score.imageId !== null}
                  <a class="font-mono {LINK_CLASS}" href="/retool/image-lookup?q={score.imageId}">{score.imageId}</a>
                {:else}
                  <span class="font-mono text-dark-0" title={score.label}>{score.label}</span>
                {/if}
              </TableCell>
              {#if score.state === 'scored'}
                <TableCell>
                  <div class="flex flex-wrap gap-1">
                    {#each score.chips as chip (chip.name)}
                      {#if chip.withheld}
                        <Badge variant="outline" class="opacity-50">{chip.name}: not shown</Badge>
                      {:else if chip.probs && chip.top}
                        <Badge variant="secondary">
                          {chip.name}: {chip.top} <span class="text-dark-2">{pct(chip.probs[chip.top] ?? 0)}</span>
                        </Badge>
                      {:else}
                        <Badge variant="outline" class="opacity-50">{chip.name}: pending</Badge>
                      {/if}
                    {/each}
                  </div>
                  <details class="mt-1 text-xs text-dark-2">
                    <summary>All classes</summary>
                    {#each score.chips as chip (chip.name)}
                      {#if chip.probs}<p>{chip.name}: {allProbs(chip)}</p>{/if}
                    {/each}
                  </details>
                </TableCell>
                {#if score.context}
                  <TableCell class="text-dark-0">
                    {level(score.context.v1NsfwLevel)}{score.context.modLocked ? ' (mod)' : ''}
                  </TableCell>
                  <TableCell class="text-dark-0">
                    {#if score.context.v2}
                      {score.context.v2.sexual ?? '–'} / {score.context.v2.violence ?? '–'}{score.context.v2.moderator
                        ? ' (mod)'
                        : ''}
                    {:else}–{/if}
                  </TableCell>
                  <TableCell class="text-dark-0">{score.context.knights ?? '–'}</TableCell>
                {:else}
                  <TableCell class="text-dark-2" colspan={3}>–</TableCell>
                {/if}
              {:else}
                <TableCell class="text-dark-2" colspan={4}>
                  {score.state === 'failed'
                    ? 'No embedding came back.'
                    : score.state === 'unfetchable'
                      ? 'Could not fetch an image from this link.'
                      : 'Not submitted.'}
                </TableCell>
              {/if}
            </TableRow>
          {/each}
        </TableBody>
      </Table>
    </div>
  {/if}

  <h2 class="mt-4 text-lg text-white">Browse the shadow</h2>
  <p class="text-sm text-dark-2">
    What the V3 producers predicted, beside V1's answer at the time.
  </p>

  {#snippet failed(what: string)}
    <ErrorAlert message={`Could not load ${what}.`} />
  {/snippet}

  {#if !data.canBrowse}
    <p class="text-sm text-dark-2">Browsing needs the V3 Lab run grant.</p>
  {:else if data.options === null}
    {@render failed('the V3 predictions')}
  {:else if !data.options.ref}
    <p class="text-sm text-dark-2">
      {data.options.hiddenOnly
        ? 'V3 predictions in this window are only from heads the Lab does not show. Check each head has a role in its config.'
        : 'No V3 predictions in this window.'}
    </p>
  {:else}
    <BrowseFilters filters={browse} options={data.options} />

    <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
      <h3 class="mb-3 text-base font-semibold text-white">By day</h3>
      {#await data.daily}
        <p class="text-sm text-dark-2">Counting…</p>
      {:then rows}
        <Daily rows={rows ?? []} />
      {:catch}
        {@render failed('the daily counts')}
      {/await}
    </section>

    <div class="grid gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
        <h3 class="mb-3 text-base font-semibold text-white">Disagreements</h3>
        <!-- Remounted per subject: the last page is worth keeping while paging, not under new filters. -->
        {#key `${browse.days}|${data.options.ref}|${browse.surface}`}
          <Disagreements currentPage={browse.page} headRef={data.options.ref} surface={browse.surface} />
        {/key}
      </section>
      <section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
        <h3 class="mb-3 text-base font-semibold text-white">Agreement</h3>
        {#await data.agreement}
          <p class="text-sm text-dark-2">Counting…</p>
        {:then cells}
          <Agreement cells={cells ?? []} />
        {:catch}
          {@render failed('the agreement table')}
        {/await}
      </section>
    </div>
  {/if}
</div>
