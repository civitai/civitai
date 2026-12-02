<script lang="ts">
  import { runStateBadge, type RunState, type TrainingWaiting } from '$lib/data/trainingRows';

  let {
    state,
    waiting,
    class: className = '',
  }: { state: RunState; waiting?: TrainingWaiting; class?: string } = $props();
  const badge = $derived(runStateBadge(state, waiting));
</script>

<span
  class="inline-flex shrink-0 items-center gap-1.5 rounded px-2.5 py-1 text-xs font-semibold {badge.cls} {className}"
>
  <span class="h-1.5 w-1.5 rounded-full {badge.dot}"></span>{badge.label}
</span>
