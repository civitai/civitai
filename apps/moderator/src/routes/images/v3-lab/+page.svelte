<script lang="ts">
  import { applyAction, enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { browsingLevelLabels, type BrowsingLevel } from '@civitai/shared/browsing-levels';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Label } from '@civitai/ui/components/ui/label/index.js';
  import { Textarea } from '@civitai/ui/components/ui/textarea/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { LINK_CLASS } from '$lib/format';
  import { page } from '$app/state';
  import { NOT_AVAILABLE, browseSchema } from '$lib/v3-lab';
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

  const refused = $derived(form && 'refused' in form ? (form.refused ?? []) : []);
  const scores = $derived(form && 'scores' in form ? (form.scores ?? []) : []);
  const classes = $derived(form && 'classes' in form ? (form.classes ?? []) : []);
  // The same schema the server parses with, so both sides agree on the defaults.
  const browse = $derived(browseSchema.parse(Object.fromEntries(page.url.searchParams)));
  const matched = $derived(!!data.headSha && data.headSha === data.producerSha);

  const level = (value: number) => browsingLevelLabels[value as BrowsingLevel] ?? String(value);
  const pct = (p: number) => `${(p * 100).toFixed(1)}%`;
  const top = (probs: Record<string, number>) =>
    Object.entries(probs).reduce((best, entry) => (entry[1] > best[1] ? entry : best));
</script>

<svelte:head><title>V3 Lab</title></svelte:head>

<div class="flex flex-col gap-5">
  <div>
    <h1 class="text-xl text-white">V3 Lab</h1>
    <p class="text-sm text-dark-2">
      Scores images you choose with the V3 rater, next to V1's rating, the V2 shadow axes and any Knights or
      moderator answer. Shows scores only, never the image. Up to {data.limits.perRun} ids per run,
      {data.limits.perModeratorPerHour} an hour. We store no embedding; the orchestrator's embedding cache holds
      one for up to about 30 days.
    </p>
  </div>

  <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
    <dt class="text-dark-2">Lab head</dt>
    <dd class="font-mono text-white">
      {#if data.headError}malformed{:else}{data.headSha ?? 'not configured'}{/if}
    </dd>
    <dt class="text-dark-2">Producers' head</dt>
    <dd class="font-mono text-white">
      {#if data.producerSha}{data.producerSha}
      {:else if data.producerState === 'none'}no producer yet
      {:else if data.producerState === 'split'}producers disagree
      {:else}could not read{/if}
    </dd>
  </dl>
  {#if data.headSha && data.producerSha && !matched}
    <ErrorAlert message="The Lab's head is not the producers' head. Scoring is refused until they match." />
  {/if}

  {#if !data.enabled}
    <p class="text-sm text-dark-2">The Lab is turned off.</p>
  {/if}

  {#if data.stopped === null}
    <ErrorAlert message="Could not load the Lab's state." />
  {:else if data.stopped}
    <div class="rounded-xl border border-red-500/30 bg-red-500/10 p-5 text-sm text-red-300">
      <p>The Lab is stopped: a submit's outcome could not be read, so it may have run.</p>
      {#if data.tripped?.length}
        <p class="mt-1">{data.tripped.map((r) => `Run ${r.id} (image ${r.imageId})`).join(', ')}</p>
      {/if}
      {#if data.canReset && data.tripped?.length}
        <form method="POST" action="?/resetBreaker" use:enhance={applyAndReload} class="mt-3">
          <input type="hidden" name="runIds" value={data.tripped.map((r) => r.id).join(',')} />
          <Button type="submit" variant="destructive">Reset the Lab</Button>
        </form>
      {/if}
    </div>
  {/if}

  {#if data.enabled && data.grants['image.v3Lab.run'] && data.stopped === false && matched}
    <form method="POST" action="?/run" class="rounded-xl border border-dark-4 bg-dark-6 p-5" use:enhance={applyAndReload}>
      <Label for="ids">Image ids</Label>
      <Textarea id="ids" name="ids" rows={2} placeholder="123, 456" class="mt-1" />
      <Button type="submit" class="mt-3" disabled={submitting}>
        {submitting ? 'Scoring…' : 'Score'}
      </Button>
    </form>
  {:else if data.enabled && !data.grants['image.v3Lab.run']}
    <p class="text-sm text-dark-2">You do not hold the grant to run the Lab.</p>
  {/if}

  {#if form && 'error' in form && form.error}
    <ErrorAlert message={form.error} />
  {:else if form && 'reset' in form}
    <p class="text-sm text-dark-2">The Lab is reset.</p>
  {/if}
  {#if form && 'stopped' in form && form.stopped}
    <p class="text-sm text-dark-2">The batch stopped early; the rest were not submitted.</p>
  {/if}
  {#if refused.length}
    <p class="text-sm text-dark-2">{refused.join(', ')}: {NOT_AVAILABLE}</p>
  {/if}

  {#if scores.length}
    <div class="overflow-x-auto rounded-xl border border-dark-4 bg-dark-6">
      <table class="w-full text-sm">
        <thead class="text-left text-dark-2">
          <tr>
            <th class="p-2">Image</th>
            <th class="p-2">V3</th>
            {#each classes as c (c)}<th class="p-2 font-mono">{c}</th>{/each}
            <th class="p-2">V1</th>
            <th class="p-2">V2 (S / V)</th>
            <th class="p-2">Knights</th>
          </tr>
        </thead>
        <tbody>
          {#each scores as score (score.imageId)}
            <tr class="border-t border-dark-4">
              <td class="p-2 font-mono">
                <a class="font-mono {LINK_CLASS}" href="/retool/image-lookup?q={score.imageId}">{score.imageId}</a>
              </td>
              {#if score.state === 'scored'}
                {@const [cls, p] = top(score.probs)}
                <td class="p-2 text-white">{cls} <span class="text-dark-2">{pct(p)}</span></td>
                {#each classes as c (c)}<td class="p-2 font-mono text-dark-2">{pct(score.probs[c] ?? 0)}</td>{/each}
                {#if score.context}
                  <td class="p-2">
                    {level(score.context.v1NsfwLevel)}{score.context.modLocked ? ' (mod)' : ''}
                  </td>
                  <td class="p-2">
                    {#if score.context.v2}
                      {score.context.v2.sexual ?? '–'} / {score.context.v2.violence ?? '–'}{score.context.v2.moderator
                        ? ' (mod)'
                        : ''}
                    {:else}–{/if}
                  </td>
                  <td class="p-2">{score.context.knights ?? '–'}</td>
                {:else}
                  <td class="p-2 text-dark-2" colspan="3">–</td>
                {/if}
              {:else}
                <td class="p-2 text-dark-2" colspan={classes.length + 4}>
                  {score.state === 'failed' ? 'No embedding came back.' : 'Not submitted.'}
                </td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}

  <h2 class="mt-4 text-lg text-white">Browse the shadow</h2>
  <p class="text-sm text-dark-2">
    What the V3 producers predicted, beside V1's answer at the time. Counts only, except the
    disagreement list, which leaves out any image no longer allowed.
  </p>

  {#snippet failed(what: string)}
    <ErrorAlert message={`Could not load ${what}.`} />
  {/snippet}

  {#if data.options === null}
    {@render failed('the V3 predictions')}
  {:else if !data.options.ref}
    <p class="text-sm text-dark-2">No V3 predictions in this window.</p>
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
        <Disagreements currentPage={browse.page} />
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
