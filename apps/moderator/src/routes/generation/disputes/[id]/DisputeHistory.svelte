<script lang="ts">
  import { dateTime, relativeTime } from '$lib/format';
  import type { DisputeHistoryEntry } from '$lib/server/generation-disputes.service';

  // Everything done on the dispute, newest first, failed attempts included.
  let { entries }: { entries: DisputeHistoryEntry[] } = $props();

  const TONE = { default: 'text-dark-1', success: 'text-emerald-300', error: 'text-red-300' };
</script>

<section data-dispute-history class="space-y-2 rounded-xl border border-dark-4 bg-dark-6 p-4 text-xs">
  <h2 class="text-[11px] font-semibold tracking-[0.5px] text-dark-2">HISTORY</h2>
  <ol class="m-0 list-none space-y-1.5 p-0">
    {#each entries as e (e.key)}
      <li data-history-entry>
        <p class="m-0 {TONE[e.tone]}">{e.text}</p>
        <p class="m-0 text-[11px] text-dark-2">
          {e.by ?? 'Someone'} ·
          <time datetime={new Date(e.at).toISOString()} title={dateTime(e.at)}>{relativeTime(e.at)}</time>
        </p>
      </li>
    {/each}
  </ol>
</section>
