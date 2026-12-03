<script lang="ts">
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '@civitai/ui/components/ui/table/index.js';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { modelLookupUrl } from '$lib/entity-url';
  import { num, LINK_CLASS } from '$lib/format';
  import type { ReviewQueueModel } from '$lib/server/image-review.service';
  import QueueGroupTabs from './QueueGroupTabs.svelte';

  let {
    data,
  }: {
    data: {
      title: string;
      civitaiUrl: string;
      level: number;
      models: ReviewQueueModel[];
      unlinked: number;
      truncated: boolean;
    };
  } = $props();

  const queueHref = (modelId: number | 'none') => `/images/poi?modelId=${modelId}&level=${data.level}`;
</script>

<header class="page-header flex flex-wrap items-center justify-between gap-2">
  <h1>{data.title}</h1>
  <QueueGroupTabs view="poi" active="grouped" level={data.level} />
</header>

<p class="mb-3 text-sm text-dark-2">
  An image made with several models is counted under each of them.
</p>

{#if data.truncated}
  <p class="mb-3 text-sm text-amber-300" role="status">
    Showing the first {num(data.models.length)} models, PoI models first, then most images.
  </p>
{/if}

{#if data.models.length === 0 && data.unlinked === 0}
  <p class="text-sm text-dark-2">No images to review in this queue.</p>
{:else}
  <Table>
    <TableHeader>
      <TableRow>
        <TableHead>Model</TableHead>
        <TableHead>Type</TableHead>
        <TableHead class="text-right">Images</TableHead>
        <TableHead></TableHead>
      </TableRow>
    </TableHeader>
    <TableBody>
      {#each data.models as model (model.modelId)}
        <TableRow>
          <TableCell>
            <div class="flex items-center gap-2">
              <a href={modelLookupUrl(model.modelId)} class={LINK_CLASS}>{model.name}</a>
              <span class="text-xs text-dark-2">#{model.modelId}</span>
              {#if model.poi}
                <Badge class="bg-orange-500/15 text-orange-400">PoI model</Badge>
              {/if}
            </div>
          </TableCell>
          <TableCell class="text-sm text-dark-2">{model.type}</TableCell>
          <TableCell class="text-right tabular-nums">{num(model.images)}</TableCell>
          <TableCell class="whitespace-nowrap text-right text-sm">
            <a href={queueHref(model.modelId)} class={LINK_CLASS}>Review images</a>
            <span class="text-dark-4">·</span>
            <a
              href={`${data.civitaiUrl}/models/${model.modelId}`}
              target="_blank"
              rel="noreferrer"
              class={LINK_CLASS}>On Civitai</a
            >
          </TableCell>
        </TableRow>
      {/each}
      {#if data.unlinked > 0}
        <TableRow>
          <TableCell>
            No linked model
            <span class="text-xs text-dark-2">flagged by its prompt, tags or a bounty</span>
          </TableCell>
          <TableCell></TableCell>
          <TableCell class="text-right tabular-nums">{num(data.unlinked)}</TableCell>
          <TableCell class="whitespace-nowrap text-right text-sm">
            <a href={queueHref('none')} class={LINK_CLASS}>Review images</a>
          </TableCell>
        </TableRow>
      {/if}
    </TableBody>
  </Table>
{/if}
