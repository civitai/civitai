<script lang="ts">
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '@civitai/ui/components/ui/table/index.js';
  import { num } from '$lib/format';
  import type { DailyRow } from '$lib/v3-lab';

  let { rows }: { rows: DailyRow[] } = $props();

  const pct = (part: number, whole: number) =>
    whole ? `${((part / whole) * 100).toFixed(1)}%` : '—';
</script>

{#if rows.length === 0}
  <p class="text-sm text-dark-2">No predictions in this window.</p>
{:else}
  <Table>
    <TableHeader>
      <TableRow>
        <TableHead>Day (UTC)</TableHead>
        <TableHead class="text-right">Predictions</TableHead>
        <TableHead class="text-right">With a V1 answer</TableHead>
        <TableHead class="text-right">Agree with V1</TableHead>
      </TableRow>
    </TableHeader>
    <TableBody>
      {#each rows as row (row.day)}
        <TableRow>
          <TableCell class="font-mono text-xs text-dark-2">{row.day}</TableCell>
          <TableCell class="text-right tabular-nums">{num(row.predicted)}</TableCell>
          <TableCell class="text-right tabular-nums">{num(row.compared)}</TableCell>
          <TableCell class="text-right tabular-nums">
            {num(row.agreed)} <span class="text-dark-2">{pct(row.agreed, row.compared)}</span>
          </TableCell>
        </TableRow>
      {/each}
    </TableBody>
  </Table>
{/if}
