<script lang="ts">
  import { untrack } from 'svelte';
  import { IconDownload, IconTerminal2 } from '@tabler/icons-svelte';
  import '$lib/civitai-elements';
  import { browser } from '$lib/host';
  import type { EpochTrace } from '$lib/data/trainingRows';
  import { saveBlob } from '$lib/dataset-zip';
  import { readRunLog, runLogFile, type LogSection } from '$lib/run-log';
  import { interpretTraceLine, traceLineNote, traceLineText } from '$lib/trace';

  // The live panel only exists while training, so a finished run's log is read back from its epochs'
  // traces here.
  let { traces, name, base }: { traces: EpochTrace[]; name: string; base: string } = $props();

  const destroyed = new AbortController();
  $effect(() => () => destroyed.abort());

  // Read only once the panel is first opened; `attempt` re-reads on Retry.
  let requested = $state(false);
  let attempt = $state(0);
  const log = $derived(
    browser && requested
      ? (void attempt, readRunLog(() => untrack(() => traces), destroyed.signal))
      : new Promise<LogSection[]>(() => {})
  );

  // Per-step loss readings are the loss graph's; on screen they'd bury every other line.
  const visibleLines = (section: LogSection) =>
    section.lines.filter((l) => interpretTraceLine(l).kind !== 'loss').map(traceLineText);

  function download(sections: LogSection[]) {
    const file = runLogFile(sections, name, base);
    if (file) saveBlob(new Blob([file.text], { type: 'text/plain' }), file.fileName);
  }
</script>

<details
  ontoggle={(e) => {
    if (e.currentTarget.open) requested = true;
  }}
  class="overflow-hidden rounded-xl border border-dark-4 bg-dark-6"
>
  <summary
    class="flex select-none items-center gap-2 px-5 py-3 text-sm font-semibold text-dark-0 hover:bg-dark-5/40 [&::-webkit-details-marker]:hidden"
  >
    <IconTerminal2 size={16} stroke={2} class="text-dark-2" />
    Raw log
  </summary>

  <div class="border-t border-dark-4 p-5">
    {#await log}
      <span class="flex items-center gap-2 font-mono text-xs text-dark-2">
        <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-dark-2"></span>
        Reading the log…
      </span>
    {:then sections}
      {@const shown = sections.map((s) => ({ ...s, text: visibleLines(s) }))}
      {@const unreadable = sections.filter((s) => !s.readable)}
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <civitai-button
          variant="outline"
          size="sm"
          disabled={!sections.some((s) => s.lines.length)}
          onclick={() => download(sections)}
        >
          <span slot="left"><IconDownload size={14} stroke={2} /></span>Download log
        </civitai-button>
        {#if unreadable.length}
          <span class="font-mono text-xs text-red-400">
            Couldn't read the log for {unreadable.map((s) => `E${s.epoch}`).join(', ')}.
          </span>
          <civitai-button variant="outline" size="sm" onclick={() => attempt++}>Retry</civitai-button>
        {/if}
      </div>

      <div
        role="log"
        class="max-h-96 overflow-y-auto rounded border border-dark-5 bg-dark-8 px-3 py-2 font-mono text-xs leading-relaxed"
      >
        {#each shown as section (section.path)}
          {#if section.text.length}
            <div class="sticky top-0 bg-dark-8 py-1 text-dark-1">Epoch {section.epoch}</div>
            {#each section.text as text, i (i)}
              {@const note = traceLineNote(text)}
              <div class="whitespace-pre-wrap break-all text-dark-2">{text}</div>
              {#if note}<div class="font-sans text-dark-1">↳ {note}</div>{/if}
            {/each}
          {/if}
        {/each}
        {#if !shown.some((s) => s.text.length)}
          <div class="text-dark-2">No log lines were recorded for this run.</div>
        {/if}
      </div>
    {:catch}
      <p class="m-0 text-sm text-red-400">
        Couldn't read the log.
        <civitai-button variant="outline" size="sm" onclick={() => attempt++}>Retry</civitai-button>
      </p>
    {/await}
  </div>
</details>
