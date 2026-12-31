<script lang="ts">
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '@civitai/ui/components/ui/table/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import WarningAlert from '$lib/components/WarningAlert.svelte';
  import { dateTime, LINK_CLASS } from '$lib/format';

  let { data, form } = $props();

  const canEdit = $derived(!!data.grants['textScan.thresholds.edit']);
  let saving = $state(false);

  const submit: SubmitFunction = () => {
    saving = true;
    return async ({ update }) => {
      await update();
      saving = false;
    };
  };

  const shown = (threshold: number | null) => threshold ?? 'XGuard default';
</script>

<svelte:head><title>Lyrics thresholds · XGuard Lab</title></svelte:head>

<header class="page-header">
  <h1>Lyrics thresholds</h1>
  <p>
    Production setting. A label below its threshold here no longer counts against a song's lyrics. This
    can only loosen XGuard: a value under its own threshold does nothing. It applies to new XGuard scans
    of song lyrics, not to lyrics the text scan handles. Some labels keep XGuard's own threshold and are not
    offered.
    <a href="/xguard/labels" class={LINK_CLASS}>All labels</a>
  </p>
</header>

{#if form && 'error' in form && form.error}
  <ErrorAlert message={form.error} class="mb-4" />
{:else if form && 'success' in form}
  <p role="status" class="mb-4 text-sm text-dark-1">
    {form.changed ? 'Saved. It applies from the next XGuard scan.' : 'No change: it was already set to that.'}
  </p>
{/if}
{#if data.malformed}
  <WarningAlert
    message="The stored setting is invalid, so no threshold applies. Saving one replaces it."
    class="mb-4"
  />
{/if}

<section class="mb-6 rounded-xl border border-dark-4 bg-dark-6 p-5">
  {#if data.thresholds.length}
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Label</TableHead>
          <TableHead class="text-right">Threshold</TableHead>
          {#if canEdit}<TableHead class="w-0"><span class="sr-only">Actions</span></TableHead>{/if}
        </TableRow>
      </TableHeader>
      <TableBody>
        {#each data.thresholds as t (t.label)}
          <TableRow>
            <TableCell class="text-dark-0">{t.label}</TableCell>
            <TableCell class="text-right tabular-nums text-dark-0">
              {t.threshold}{#if t.ignored}<span class="text-dark-2"> (ignored: this label cannot be raised)</span>{/if}
            </TableCell>
            {#if canEdit}
              <TableCell>
                <form method="POST" action="?/remove" use:enhance={submit}>
                  <input type="hidden" name="label" value={t.label} />
                  <Button
                    type="submit"
                    variant="outline"
                    size="sm"
                    disabled={saving}
                    aria-label="Remove the {t.label} threshold"
                  >
                    Remove
                  </Button>
                </form>
              </TableCell>
            {/if}
          </TableRow>
        {/each}
      </TableBody>
    </Table>
  {:else}
    <p class="text-sm text-dark-2">None set. Every label uses XGuard's own threshold.</p>
  {/if}

  {#if canEdit}
    <form
      method="POST"
      action="?/save"
      use:enhance={submit}
      class="mt-5 flex flex-wrap items-end gap-3 border-t border-dark-4 pt-5"
    >
      <label class="flex flex-col gap-1 text-xs text-dark-2">
        Label
        <select
          name="label"
          required
          class="h-9 rounded-md border border-dark-4 bg-dark-8 px-2 text-sm text-dark-0"
        >
          <option value="">Pick a label</option>
          {#each data.labels as label (label)}
            <option value={label}>{label}</option>
          {/each}
        </select>
      </label>
      <label class="flex flex-col gap-1 text-xs text-dark-2">
        Threshold (0 to 1)
        <Input name="threshold" type="number" min="0" max="1" step="0.01" required class="w-28" />
      </label>
      <Button type="submit" disabled={saving}>Save</Button>
    </form>
  {:else}
    <p class="mt-4 text-sm text-dark-2">
      You can view these. Changing them needs the "Raise scan thresholds for song lyrics" permission.
    </p>
  {/if}
</section>

<section class="rounded-xl border border-dark-4 bg-dark-6 p-5">
  <h2 class="mb-3 text-sm font-semibold text-white">Recent changes</h2>
  {#if data.history.length}
    <ul class="flex flex-col gap-1.5 text-sm text-dark-1">
      {#each data.history as change (change.id)}
        <li>
          <span class="text-dark-2">{dateTime(change.at)}</span>
          {change.by ?? 'Unknown user'} changed {change.label} from {shown(change.from)} to {shown(
            change.to
          )}
        </li>
      {/each}
    </ul>
  {:else}
    <p class="text-sm text-dark-2">No changes yet.</p>
  {/if}
</section>
