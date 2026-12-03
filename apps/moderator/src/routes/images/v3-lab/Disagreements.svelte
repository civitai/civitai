<script lang="ts">
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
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
  import NumberedPager from '$lib/components/NumberedPager.svelte';
  import { LINK_CLASS, dateTime } from '$lib/format';
  import { keepLast } from '$lib/keep-last.svelte';
  import { PAGE_SIZE, V3_LAB_PATH, type DisagreementRow } from '$lib/v3-lab';
  import { urlWith } from '$lib/url';

  let { currentPage }: { currentPage: number } = $props();

  // keepLast, not a derived promise: paging refines a list the moderator is reading.
  const list = keepLast(() => {
    if (!browser) return null;
    return fetch(`${V3_LAB_PATH}/list${page.url.search}`).then(
      (r): Promise<{ rows: DisagreementRow[]; total: number }> => {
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
  {@const { rows, total } = list.value}
  <div class={list.loading ? 'opacity-60' : ''}>
    {#if rows.length === 0}
      <p class="text-sm text-dark-2">{total ? 'No rows to show on this page.' : 'No disagreements in this window.'}</p>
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
          {#each rows as row (`${row.imageId}:${row.surface}`)}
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

    <NumberedPager
      page={currentPage}
      {total}
      perPage={PAGE_SIZE}
      label="predictions"
      onPageChange={(p) => goto(urlWith(page.url, { page: p }), { noScroll: true, keepFocus: true })}
    />
  </div>
{:else if !list.failed}
  <p class="text-sm text-dark-2">Loading…</p>
{/if}
