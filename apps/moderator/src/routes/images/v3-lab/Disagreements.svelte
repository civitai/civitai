<script lang="ts">
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '@civitai/ui/components/ui/table/index.js';
  import ErrorAlert from '$lib/components/ErrorAlert.svelte';
  import { LINK_CLASS, dateTime } from '$lib/format';
  import { keepLast } from '$lib/keep-last.svelte';
  import { V3_LAB_PATH, type DisagreementPage } from '$lib/v3-lab';
  import { urlWith } from '$lib/url';

  let {
    currentPage,
    headRef,
    surface,
  }: { currentPage: number; headRef: string; surface: string } = $props();

  // keepLast, not a derived promise: paging refines a list the moderator is reading.
  const list = keepLast(() => {
    if (!browser) return null;
    const params = new URLSearchParams(page.url.search);
    params.set('ref', headRef);
    params.set('surface', surface);
    return fetch(`${V3_LAB_PATH}/list?${params}`).then(
      (r): Promise<DisagreementPage> => {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      }
    );
  });
</script>

{#if list.failed}
  <ErrorAlert
    class="mb-3"
    message={list.value ? 'Could not load this page; showing the last one.' : 'Could not load the disagreements.'}
  />
{/if}

{#if list.value}
  {@const { rows, more, capped } = list.value}
  <div class={list.loading ? 'opacity-60' : ''}>
    {#if rows.length === 0}
      <p class="text-sm text-dark-2">
        {currentPage > 1 || more || capped ? 'No rows to show on this page.' : 'No disagreements in this window.'}
      </p>
    {:else}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Image</TableHead>
            <TableHead>V1 → V3</TableHead>
            <TableHead class="text-right">V3 confidence</TableHead>
            <TableHead>Surface</TableHead>
            <TableHead>Scored</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {#each rows as row (`${row.imageId}:${row.question}`)}
            <TableRow>
              <TableCell>
                <a href="/retool/image-lookup?q={row.imageId}" class="font-mono {LINK_CLASS}">{row.imageId}</a>
              </TableCell>
              <TableCell class="font-mono text-dark-0">{row.v1} → {row.v3}</TableCell>
              <TableCell class="text-right tabular-nums">{row.confidence.toFixed(3)}</TableCell>
              <TableCell class="text-dark-2">{row.surface}</TableCell>
              <TableCell class="text-xs text-dark-2">{dateTime(row.createdAt)}</TableCell>
            </TableRow>
          {/each}
        </TableBody>
      </Table>
    {/if}

    <div class="mt-3 flex items-center gap-3 text-sm">
      {#if currentPage > 1}
        <a href={urlWith(page.url, { page: currentPage - 1 })} class={LINK_CLASS} data-sveltekit-noscroll>← Previous</a>
      {/if}
      <span class="text-dark-2">
        Page {currentPage}{more ? '; more may exist' : ''}{capped ? '; older rows are not read' : ''}
      </span>
      {#if more}
        <a href={urlWith(page.url, { page: currentPage + 1 })} class={LINK_CLASS} data-sveltekit-noscroll>Next →</a>
      {/if}
    </div>
  </div>
{:else if !list.failed}
  <p class="text-sm text-dark-2">Loading…</p>
{/if}
