<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { num, plural } from '$lib/format';
  import { keepLast } from '$lib/keep-last.svelte';
  import { fileScanFlag } from '$lib/model-preview-file';
  import type { ModelFile } from '$lib/server/model-files.service';
  import { TRAINING_TAGS_VIEW, type TrainingTagsView } from '$lib/training-tags-view';

  /** The training tags one model file's metadata records, read when a mod opens it. */
  let {
    file,
    onviewcaptions,
  }: {
    file: ModelFile;
    /** Opens the version's uploaded training data; absent when there is none or the viewer may not see it. */
    onviewcaptions?: () => void;
  } = $props();

  const CAVEAT =
    'Read from the uploaded file. The uploader can edit or remove it. No tags, or harmless tags, do not clear a model.';

  const STATUS_COPY: Record<Exclude<TrainingTagsView['status'], 'ok'>, string> = {
    'no-header': 'No training metadata stored. The file has none, or it could not be read.',
    'too-large': 'The stored metadata is over 1 MB and is not read here.',
    'no-tag-keys': 'The metadata has no training-tag keys.',
    placeholder: 'The metadata has a training-tag key, but no usable tags in it.',
    'parse-failed': 'The training-tag metadata could not be read.',
  };

  const scanFlag = $derived(fileScanFlag(file));

  let open = $state(false);
  let query = $state('');
  let debounced = $state('');

  $effect(() => {
    const q = query.trim();
    const t = setTimeout(() => (debounced = q.length >= TRAINING_TAGS_VIEW.minQuery ? q : ''), 300);
    return () => clearTimeout(t);
  });

  const read = (q: string) =>
    fetch(`/api/training-tags/${file.id}${q ? `?q=${encodeURIComponent(q)}` : ''}`).then(
      (r): Promise<TrainingTagsView> => {
        if (!r.ok) throw new Error(`training tags ${r.status}`);
        return r.json();
      }
    );

  // Derived, not fetched into $state: an $effect assignment can land an older answer after a newer one.
  const view = $derived(open ? read('') : null);
  // A search narrows a list already on screen, so it keeps the last answer while the next one loads.
  const search = keepLast(() => (open && debounced ? read(debounced) : null));
</script>

{#snippet tagList(t: TrainingTagsView)}
  {#if t.matches !== null}
    <p class="text-xs text-dark-2">
      {plural(t.matches, 'matching tag')}{t.matches > t.tags.length
        ? `, first ${num(t.tags.length)} shown`
        : ''}
    </p>
  {:else if t.distinctTags > t.tags.length}
    <p class="text-xs text-dark-2">Top {num(t.tags.length)} by count.</p>
  {/if}
  <ul class="flex flex-wrap gap-1">
    {#each t.tags as tag (tag.tag)}
      <li class="rounded border border-dark-4 bg-dark-6 px-1.5 py-0.5 text-xs">
        {tag.tag} <span class="text-dark-2">{num(tag.count)}</span>
      </li>
    {/each}
  </ul>
{/snippet}

<details
  class="mt-1 rounded-md border border-dark-4 px-3 py-2"
  ontoggle={(e) => (open = (e.currentTarget as HTMLDetailsElement).open)}
>
  <summary class="cursor-pointer text-xs text-dark-2">
    Training tags · <span class="font-mono">{file.name}</span>
    {#if scanFlag}<Badge class="ml-1 {scanFlag.class}">{scanFlag.label}</Badge>{/if}
  </summary>

  {#if view}
    {#await view}
      <p class="mt-2 text-sm text-dark-2">Reading the file's metadata…</p>
    {:then v}
      <div class="mt-2 space-y-2 text-sm">
        {#if v.status === 'no-header' && scanFlag?.kind === 'pending'}
          <p class="text-dark-2">Not scanned yet, so no metadata has been read.</p>
        {:else if v.status !== 'ok'}
          <p class="text-dark-2">{STATUS_COPY[v.status]}</p>
        {:else}
          <p class="flex flex-wrap gap-x-3 text-xs text-dark-2">
            <span>
              {v.imageCount === null ? 'image count unknown' : plural(v.imageCount, 'image')}
            </span>
            <span>{plural(v.distinctTags, 'distinct tag')}</span>
            {#if v.truncated}<span class="text-amber-300">over a bound, partly read</span>{/if}
          </p>

          <Input
            bind:value={query}
            placeholder="Find a tag (2+ characters)"
            class="h-7 w-64 text-xs"
            aria-label="Find a training tag"
          />
          {#if debounced}
            {#if search.failed}
              <p class="text-xs text-dark-2">Could not search this file's tags.</p>
            {:else if search.loading}
              <p class="text-xs text-dark-2">Searching…</p>
            {/if}
            {#if search.value}{@render tagList(search.value)}{/if}
          {:else}
            {@render tagList(v)}
          {/if}

          {#if v.datasets.length}
            <table class="text-xs">
              <thead class="text-dark-2">
                <tr>
                  <th class="pr-4 text-left font-normal">Dataset</th>
                  <th class="pr-4 text-right font-normal">Images</th>
                  <th class="text-right font-normal">Tags</th>
                </tr>
              </thead>
              <tbody>
                {#each v.datasets as d, i (i)}
                  <tr>
                    <td class="pr-4 font-mono">{d.name}</td>
                    <td class="pr-4 text-right">
                      {d.imageCount === null ? '–' : num(d.imageCount)}
                    </td>
                    <td class="text-right">{num(d.tagCount)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          {/if}
        {/if}

        {#if v.otherKeys.length}
          <details>
            <summary class="cursor-pointer text-xs text-dark-2">
              Other metadata ({num(v.otherKeys.length)}{v.otherKeysTruncated ? '+' : ''})
            </summary>
            <table class="mt-1 text-xs">
              <tbody>
                {#each v.otherKeys as o, i (i)}
                  <tr>
                    <td class="pr-4 align-top font-mono text-dark-2">{o.key}</td>
                    <td class="font-mono break-all">{o.value}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </details>
        {/if}
      </div>
    {:catch}
      <p class="mt-2 text-sm text-dark-2">Could not read this file's training tags.</p>
    {/await}
    {#if onviewcaptions}
      <Button
        type="button"
        size="sm"
        variant="outline"
        class="mt-2 h-6 px-2 text-xs"
        onclick={onviewcaptions}
      >
        View uploaded training data
      </Button>
    {/if}
    <p class="mt-2 text-xs text-dark-2 italic">{CAVEAT}</p>
  {/if}
</details>
