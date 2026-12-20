<script lang="ts">
  import { enhance } from '$app/forms';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import NumberedPager from '$lib/components/NumberedPager.svelte';
  import { dateTime, LINK_CLASS } from '$lib/format';
  import { DELETED_PURGE_DAYS, TRAINING_PURGE_DAYS } from '$lib/training-data-purge';
  import { urlWith } from '$lib/url';
  import type { ActionData, PageData } from './$types';

  let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<header class="page-header">
  <h1>Training Data Purge</h1>
  <p>
    Training Data files the nightly purge has not finished: deleted files {DELETED_PURGE_DAYS} days
    past their deletion, and datasets {TRAINING_PURGE_DAYS} days past their training run. Oldest
    first, whether or not the purge marked them.
  </p>
</header>

<div class="mb-4 flex flex-wrap items-center gap-3">
  <Button variant="outline" size="sm" href="/audit/training-data-purge/export" download>
    Export CSV
  </Button>
  <span class="text-sm text-dark-2">{data.list.total} file(s)</span>
</div>

{#if form?.error}
  <ErrorAlert class="mb-4" message={form.error} />
{:else if form?.message}
  <p role="status" class="mb-4 rounded-md border border-green-500/40 bg-green-500/10 p-3 text-sm">
    {form.message}
  </p>
{/if}

<section class="mb-6 grid gap-4 md:grid-cols-2">
  <form method="POST" action="?/retry" use:enhance class="flex flex-wrap items-end gap-2">
    <label class="flex flex-col gap-1 text-xs text-dark-2">
      Retry every file marked with reason
      <Input name="reason" placeholder="e.g. version-remains" class="w-56" />
    </label>
    <Button type="submit" size="sm">Retry</Button>
  </form>

  <form method="POST" action="?/confirmDeleted" use:enhance class="flex flex-wrap items-end gap-2">
    <label class="flex flex-col gap-1 text-xs text-dark-2">
      File id
      <Input name="fileId" inputmode="numeric" class="w-28" />
    </label>
    <label class="flex flex-col gap-1 text-xs text-dark-2">
      Store
      <select name="backend" class="h-9 rounded-md border border-dark-4 bg-transparent px-2 text-sm">
        <option value="b2">B2</option>
        <option value="default">R2</option>
      </select>
    </label>
    <label class="flex flex-col gap-1 text-xs text-dark-2">
      Bucket
      <Input name="bucket" class="w-48" />
    </label>
    <label class="flex flex-col gap-1 text-xs text-dark-2">
      Key where it was found
      <Input name="key" class="w-72" />
    </label>
    <Button type="submit" size="sm">Confirm deleted</Button>
  </form>
</section>

{#if data.list.total === 0}
  <p class="text-sm text-dark-2">No due files.</p>
{:else if data.list.items.length === 0}
  <p class="text-sm text-dark-2">
    No files on this page. <a class={LINK_CLASS} href={urlWith(page.url, { page: 1 })}>First page</a>
  </p>
{:else}
  <table class="w-full text-left text-sm">
    <thead class="text-xs text-dark-2">
      <tr>
        <th class="py-2 pr-3">File</th>
        <th class="py-2 pr-3">Version</th>
        <th class="py-2 pr-3">Due since</th>
        <th class="py-2 pr-3">Mark</th>
        <th class="py-2 pr-3">Attempts</th>
        <th class="py-2 pr-3">Last run</th>
        <th class="py-2 pr-3"></th>
      </tr>
    </thead>
    <tbody>
      {#each data.list.items as file (file.id)}
        <tr class="border-t border-dark-4 align-top">
          <td class="py-2 pr-3">{file.id}</td>
          <td class="py-2 pr-3">
            <a class={LINK_CLASS} href="/audit/training-data/{file.modelVersionId}">
              {file.modelVersionId}
            </a>
          </td>
          <td class="py-2 pr-3">
            {dateTime(file.dueSince)}
            <span class="block text-xs text-dark-2">
              {file.dueBy === 'deleted'
                ? `${DELETED_PURGE_DAYS} days after deletion`
                : `${TRAINING_PURGE_DAYS} days after training`}
            </span>
          </td>
          <td class="py-2 pr-3">
            {#if file.confirmDeleted && file.lastReport?.reason === 'waiting-for-lookup'}
              <span>deleted by hand, waiting for the lookup</span>
            {:else if file.confirmDeleted}
              <span>confirmed deleted, awaiting check</span>
            {:else if file.reason}
              <span>{file.reason}</span>
              {#if file.skipSharer}
                <span class="block text-xs text-dark-2">file {file.skipSharer} uses it</span>
              {/if}
              {#if file.markedAt}
                <span class="block text-xs text-dark-2">since {dateTime(file.markedAt)}</span>
              {/if}
            {:else}
              <span class="text-dark-2">none</span>
            {/if}
            {#if file.heldAsOf}
              <span class="block text-xs text-dark-2">held as of {dateTime(file.heldAsOf)}</span>
            {/if}
          </td>
          <td class="py-2 pr-3">{file.attempts ?? 0}</td>
          <td class="py-2 pr-3 text-xs text-dark-2">
            {#if file.lastReport}
              {file.lastReport.outcome}{file.lastReport.reason ? `: ${file.lastReport.reason}` : ''}
              <span class="block">{dateTime(file.lastReport.at)}</span>
            {/if}
          </td>
          <td class="py-2 pr-3">
            {#if file.reason || file.confirmDeleted}
              <form method="POST" action="?/retry" use:enhance>
                <input type="hidden" name="fileId" value={file.id} />
                <Button type="submit" size="sm" variant="outline">Retry</Button>
              </form>
            {/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>

  <NumberedPager
    page={data.page}
    total={data.list.total}
    perPage={data.pageSize}
    label="files"
    onPageChange={(p) => goto(urlWith(page.url, { page: p }))}
  />
{/if}
