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
  import type { AgreementCell } from '$lib/v3-lab';

  let { cells }: { cells: AgreementCell[] } = $props();

  const v1s = $derived([...new Set(cells.map((c) => c.v1))].sort());
  const v3s = $derived([...new Set(cells.map((c) => c.v3))].sort());
  const count = $derived(new Map(cells.map((c) => [`${c.v1}\u0000${c.v3}`, c.count])));
</script>

{#if cells.length === 0}
  <p class="text-sm text-dark-2">No predictions with a V1 answer in this window.</p>
{:else}
  <Table>
    <TableHeader>
      <TableRow>
        <TableHead>V1 ↓ / V3 →</TableHead>
        {#each v3s as v3 (v3)}<TableHead class="text-right font-mono">{v3}</TableHead>{/each}
      </TableRow>
    </TableHeader>
    <TableBody>
      {#each v1s as v1 (v1)}
        <TableRow>
          <TableCell class="font-mono text-dark-0">{v1}</TableCell>
          {#each v3s as v3 (v3)}
            {@const n = count.get(`${v1}\u0000${v3}`) ?? 0}
            <TableCell
              class="text-right tabular-nums {v1 === v3 ? 'text-white' : n ? 'text-dark-0' : 'text-dark-2'}"
            >
              {num(n)}
            </TableCell>
          {/each}
        </TableRow>
      {/each}
    </TableBody>
  </Table>
{/if}
