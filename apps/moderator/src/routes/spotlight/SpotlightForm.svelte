<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Checkbox } from '@civitai/ui/components/ui/checkbox/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { SPOTLIGHT_HOOK_MAX, SPOTLIGHT_TITLE_MAX, type SpotlightSurface } from '$lib/spotlight';
  import type { PageData } from './$types';

  type Row = PageData['rows'][number];

  let {
    surface,
    row,
    error,
    onsaved,
    oncancel,
  }: {
    surface: SpotlightSurface;
    /** The row being edited; absent when creating. */
    row?: Row;
    error?: string | null;
    onsaved?: () => void;
    oncancel?: () => void;
  } = $props();

  const isModels = $derived(surface === 'Models');
</script>

{#snippet field(name: string, label: string, value: string | number | null | undefined, opts: { required?: boolean; maxlength?: number; numeric?: boolean; class?: string } = {})}
  <label class="text-sm {opts.class ?? ''}">
    <span class="mb-1 block text-dark-2">{label}{opts.required ? '' : ' (optional)'}</span>
    <Input
      {name}
      value={value ?? ''}
      required={opts.required}
      maxlength={opts.maxlength}
      inputmode={opts.numeric ? 'numeric' : undefined}
    />
  </label>
{/snippet}

<form
  method="POST"
  action={row ? '?/update' : '?/create'}
  class="grid gap-3"
  use:enhance={() =>
    async ({ result, update }) => {
      await update();
      if (result.type === 'success') onsaved?.();
    }}
>
  <input type="hidden" name="surface" value={surface} />
  {#if row}
    <input type="hidden" name="id" value={row.id} />
  {/if}
  <div class="grid gap-3 sm:grid-cols-2">
    {@render field('title', 'Title', row?.title, { required: true, maxlength: SPOTLIGHT_TITLE_MAX })}
    {@render field('hook', 'Hook', row?.hook, { maxlength: SPOTLIGHT_HOOK_MAX })}
  </div>
  <div class="flex flex-wrap items-end gap-3">
    {#if isModels}
      {@render field('entityId', 'Model id', row?.entityId, { required: true, numeric: true, class: 'w-36' })}
      {@render field('modelVersionId', 'Version id', row?.modelVersionId, { numeric: true, class: 'w-36' })}
      {@render field('coverImageId', 'Cover image id', row?.coverImageId, { required: true, numeric: true, class: 'w-36' })}
      {@render field('articleId', 'Article id', row?.articleId, { numeric: true, class: 'w-36' })}
      <label class="flex items-center gap-2 pb-2 text-sm">
        <Checkbox name="isLaunch" value="true" checked={row?.isLaunch ?? false} />
        New launch
      </label>
    {:else}
      {@render field('entityId', 'Song image id', row?.entityId, { required: true, numeric: true, class: 'w-36' })}
    {/if}
  </div>
  {#if error}
    <ErrorAlert message={error} />
  {/if}
  <div class="flex gap-2">
    <Button type="submit" size="sm">{row ? 'Save' : 'Add row'}</Button>
    {#if oncancel}
      <Button type="button" size="sm" variant="ghost" onclick={oncancel}>Cancel</Button>
    {/if}
  </div>
  {#if row}
    <p class="text-xs text-dark-2">Saving takes the row out of the hero until it is enabled again.</p>
  {:else}
    <p class="text-xs text-dark-2">A new row goes first, disabled; enable it once it reads right.</p>
  {/if}
</form>
