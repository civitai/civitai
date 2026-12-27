<script lang="ts">
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { dateTime, relativeTime } from '$lib/format';

  type Time = Date | string | null;
  let { due, warn, closed }: { due: Time; warn: Time; closed: boolean } = $props();

  const past = (t: Time) => t != null && new Date(t).getTime() <= Date.now();
  const tone = $derived(
    past(due) ? 'font-semibold text-red-300' : past(warn) ? 'text-amber-300' : ''
  );
</script>

{#if due && !closed}
  <Badge variant="secondary" title="Due {dateTime(due)}" class={tone}>
    {past(due) ? 'Overdue,' : 'Due'}
    {relativeTime(due)}
  </Badge>
{/if}
