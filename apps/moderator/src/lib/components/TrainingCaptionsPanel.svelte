<script lang="ts">
  import { Input } from '@civitai/ui/components/ui/input/index.js';
  import { num, plural } from '$lib/format';
  import { fetchJson } from '$lib/fetch-json';
  import { CAPTIONS_CAVEAT, type TrainingCaptions } from '$lib/training-captions';

  /** A version's training captions, as text, read when a mod opens the panel. */
  let { versionId }: { versionId: number } = $props();

  const SHOWN = 200;

  let query = $state('');
  // Read once on first open, from the toggle handler rather than an $effect.
  let read = $state<Promise<TrainingCaptions> | null>(null);
  let failed = false;
  const toggle = (open: boolean) => {
    if (!open || (read && !failed)) return;
    failed = false;
    read = fetchJson<TrainingCaptions>(`/api/training-captions/${versionId}`);
    read.catch(() => (failed = true));
  };

  const filter = (c: Extract<TrainingCaptions, { status: 'ok' }>, q: string) => {
    const needle = q.trim().toLowerCase();
    return needle
      ? c.captions.filter(
          (x) => x.file.toLowerCase().includes(needle) || x.text?.toLowerCase().includes(needle)
        )
      : c.captions;
  };
</script>

<details
  class="mt-1 rounded-md border border-dark-4 px-3 py-2"
  ontoggle={(e) => toggle((e.currentTarget as HTMLDetailsElement).open)}
>
  <summary
    class="cursor-pointer rounded-sm text-xs text-dark-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
  >
    Training captions
  </summary>

  {#if read}
    {#await read}
      <p class="mt-2 text-sm text-dark-2">Reading the dataset's captions…</p>
    {:then c}
      <div class="mt-2 space-y-2 text-sm">
        {#if c.status === 'purged'}
          <p class="text-dark-2">The training data was purged, so no captions remain.</p>
        {:else if c.status === 'studio'}
          <p class="text-dark-2">Captions are unavailable for Training Studio runs.</p>
        {:else if c.status === 'unavailable'}
          <p class="text-dark-2">Captions are unavailable for this version.</p>
        {:else if c.captionFiles === 0}
          <p class="text-dark-2">The training dataset has no caption files.</p>
        {:else}
          {@const rows = filter(c, query)}
          <p class="flex flex-wrap gap-x-3 text-xs text-dark-2">
            <span>{plural(c.captionFiles, 'caption file')}</span>
            {#if c.truncated}
              <span class="text-amber-300">over a bound, first {num(c.captions.length)} read</span>
            {/if}
          </p>
          <Input
            bind:value={query}
            type="search"
            placeholder="Filter captions"
            class="h-7 w-64 text-xs"
            aria-label="Filter training captions"
          />
          {#if query.trim()}
            <p class="text-xs text-dark-2">
              {plural(rows.length, 'match', 'matches')}{rows.length > SHOWN
                ? `, first ${num(SHOWN)} shown`
                : ''}
            </p>
          {:else if rows.length > SHOWN}
            <p class="text-xs text-dark-2">First {num(SHOWN)} shown; filter to find others.</p>
          {/if}
          <ul class="max-h-96 space-y-1 overflow-y-auto text-xs">
            <!-- A zip can repeat an entry name, so names are not keys. -->
            {#each rows.slice(0, SHOWN) as row, i (i)}
              <li>
                <span class="font-mono text-dark-2">{row.file}</span>
                {#if row.text === null}
                  <span class="text-dark-2 italic">not readable as text</span>
                {:else}
                  <span class="wrap-break-word">{row.text}</span>
                  {#if row.cut}<span class="text-amber-300">(cut)</span>{/if}
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {:catch}
      <p class="mt-2 text-sm text-dark-2">Could not read this version's captions.</p>
    {/await}
    <p class="mt-2 text-xs text-dark-2 italic">{CAPTIONS_CAVEAT}</p>
  {/if}
</details>
