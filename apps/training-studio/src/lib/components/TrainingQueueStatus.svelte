<script lang="ts">
  import { queueLines, type TrainingQueue } from '$lib/data/trainingRows';

  let { queue }: { queue: TrainingQueue } = $props();

  const lines = $derived(queueLines(queue, new Date()));
</script>

<div class="overflow-hidden rounded-xl border border-dark-4 bg-dark-7">
  <div class="flex items-center gap-2 border-b border-dark-4 px-4 py-2.5">
    <span class="h-2 w-2 animate-pulse rounded-full bg-dark-2"></span>
    <span class="text-sm font-semibold text-dark-0">{lines.title}</span>
  </div>
  <div class="space-y-1 px-4 py-3 text-sm text-dark-1">
    {#each lines.details as line (line)}
      <p>{line}</p>
    {/each}
    <p class="text-dark-2">
      It starts on its own — you can leave this page. The live feed appears once {queue.preparing
        ? 'the base model is ready'
        : 'a trainer picks it up'}.
    </p>
  </div>
</div>
