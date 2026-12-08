<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { SPOTLIGHT_SURFACES } from '$lib/spotlight';
  import SpotlightForm from './SpotlightForm.svelte';
  import SpotlightRow from './SpotlightRow.svelte';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  // Each failure renders where it happened: the create panel, its row, or here when it names neither.
  const failure = $derived(form && 'error' in form ? form : null);
  const failedRow = $derived(failure && 'id' in failure ? failure.id : null);
  const createError = $derived(failure && 'action' in failure ? failure.error : null);
  const pageError = $derived(
    failure && failedRow === null && createError === null ? failure.error : null
  );

  const swapped = (index: number, other: number) => {
    if (other < 0 || other >= data.rows.length) return null;
    const ids = data.rows.map((row) => row.id);
    [ids[index], ids[other]] = [ids[other], ids[index]];
    return ids;
  };
</script>

<header class="page-header flex items-center justify-between gap-4">
  <h1>Landing spotlight</h1>
  <Button size="sm" variant="ghost" onclick={() => invalidateAll()}>Reload</Button>
</header>

<p class="mb-4 text-sm text-dark-2">
  The Featured hero at the top of /models and /music. It shows the first 7 live rows that pass their
  checks, in this order. Agents can prepare and disable rows; enabling and ordering happen here.
</p>

<nav class="mb-4 flex gap-2" aria-label="Surface">
  {#each SPOTLIGHT_SURFACES as surface (surface)}
    <Button
      href="?surface={surface}"
      size="sm"
      variant={data.surface === surface ? 'secondary' : 'ghost'}
      aria-current={data.surface === surface ? 'page' : undefined}
    >
      {surface}
    </Button>
  {/each}
</nav>

{#if data.loadError}
  <ErrorAlert class="mb-4" message={data.loadError} />
{/if}
{#if pageError}
  <ErrorAlert class="mb-4" message={pageError} />
{/if}

{#key data.surface}
  <section class="mb-6 rounded-xl border border-dark-4 bg-dark-6 p-5">
    <h2 class="mb-3 font-medium text-white">Add a {data.surface === 'Models' ? 'model' : 'song'}</h2>
    <SpotlightForm surface={data.surface} error={createError} />
  </section>

  {#if !data.loadError && data.rows.length === 0}
    <p class="text-sm text-dark-2">No {data.surface} rows yet.</p>
  {:else}
    <ul class="space-y-2">
      {#each data.rows as row, index (row.id)}
        <SpotlightRow
          {row}
          surface={data.surface}
          error={failedRow === row.id ? (failure?.error ?? null) : null}
          orderUp={swapped(index, index - 1)}
          orderDown={swapped(index, index + 1)}
        />
      {/each}
    </ul>
  {/if}
{/key}
