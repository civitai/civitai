<script lang="ts">
  import { enhance } from '$app/forms';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { imageLookupUrl, modelLookupUrl } from '$lib/entity-url';
  import { LINK_CLASS } from '$lib/format';
  import type { SpotlightSurface } from '$lib/spotlight';
  import SpotlightForm from './SpotlightForm.svelte';
  import type { PageData } from './$types';

  type Row = PageData['rows'][number];

  let {
    row,
    surface,
    error,
    /** The full order with this row moved up, or down; null at either end. */
    orderUp,
    orderDown,
  }: {
    row: Row;
    surface: SpotlightSurface;
    error: string | null;
    orderUp: number[] | null;
    orderDown: number[] | null;
  } = $props();

  let editing = $state(false);

  const confirmDelete = ({ cancel }: { cancel: () => void }) => {
    if (!confirm(`Delete spotlight row "${row.title}"? This cannot be undone.`)) cancel();
  };
</script>

{#snippet move(order: number[] | null, label: string)}
  <form method="POST" action="?/reorder" use:enhance>
    <input type="hidden" name="surface" value={surface} />
    <input type="hidden" name="orderedIds" value={order?.join(',') ?? ''} />
    <Button type="submit" size="sm" variant="ghost" disabled={!order} aria-label={label}>
      {label === 'Move up' ? '↑' : '↓'}
    </Button>
  </form>
{/snippet}

<li class="rounded-xl border border-dark-4 bg-dark-6 p-4">
  <div class="flex gap-4">
    <div class="flex shrink-0 flex-col items-center">
      {@render move(orderUp, 'Move up')}
      <span class="text-xs text-dark-2">{row.position + 1}</span>
      {@render move(orderDown, 'Move down')}
    </div>
    <div class="min-w-0 flex-1 text-sm">
      <div class="flex flex-wrap items-center gap-2">
        <Badge variant={row.enabled ? 'default' : 'outline'}>{row.enabled ? 'Live' : 'Off'}</Badge>
        {#if row.isLaunch}<Badge variant="secondary">New launch</Badge>{/if}
        <span class="font-medium text-white">{row.title}</span>
      </div>
      {#if row.hook}<p class="mt-1 text-dark-2">{row.hook}</p>{/if}
      <p class="mt-1 text-dark-2">
        {#if surface === 'Models'}
          Model <a href={modelLookupUrl(row.entityId)} class={LINK_CLASS}>#{row.entityId}</a>
          {#if row.modelVersionId}· version #{row.modelVersionId}{/if}
          {#if row.coverImageId}
            · cover <a href={imageLookupUrl(row.coverImageId)} class={LINK_CLASS}>#{row.coverImageId}</a>
          {/if}
          {#if row.articleId}· article #{row.articleId}{/if}
        {:else}
          Song <a href={imageLookupUrl(row.entityId)} class={LINK_CLASS}>#{row.entityId}</a>
        {/if}
      </p>
      {#if row.skipReason}
        <p class="mt-1 text-yellow-3">Would not show: {row.skipReason}</p>
      {/if}
    </div>
    <div class="flex shrink-0 items-start gap-2">
      {#if row.enabled}
        <form method="POST" action="?/disable" use:enhance>
          <input type="hidden" name="id" value={row.id} />
          <Button type="submit" size="sm" variant="secondary">Disable</Button>
        </form>
      {:else}
        <form method="POST" action="?/enable" use:enhance>
          <input type="hidden" name="id" value={row.id} />
          <input type="hidden" name="updatedAt" value={row.updatedAt} />
          <Button type="submit" size="sm">Enable</Button>
        </form>
      {/if}
      <Button size="sm" variant="ghost" onclick={() => (editing = !editing)}>
        {editing ? 'Close' : 'Edit'}
      </Button>
      <form method="POST" action="?/delete" use:enhance={confirmDelete}>
        <input type="hidden" name="id" value={row.id} />
        <Button type="submit" size="sm" variant="destructive">Delete</Button>
      </form>
    </div>
  </div>
  {#if error && !editing}
    <ErrorAlert class="mt-3" message={error} />
  {/if}
  {#if editing}
    <div class="mt-4 border-t border-dark-4 pt-4">
      <SpotlightForm
        {surface}
        {row}
        {error}
        onsaved={() => (editing = false)}
        oncancel={() => (editing = false)}
      />
    </div>
  {/if}
</li>
