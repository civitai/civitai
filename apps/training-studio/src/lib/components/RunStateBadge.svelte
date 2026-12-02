<script lang="ts">
  import '$lib/civitai-elements';
  import { runStateBadge, type RunState, type TrainingWaiting } from '$lib/data/trainingRows';
  import { useElementsUi } from '$lib/elements-ui';

  let {
    state,
    waiting,
    class: className = '',
  }: { state: RunState; waiting?: TrainingWaiting; class?: string } = $props();
  const badge = $derived(runStateBadge(state, waiting));
  const elementsUi = useElementsUi();
</script>

{#if elementsUi()}
  <!-- Filled, not light: the kit's light success text is too dark to read on the dark theme. The kit has
       no grey intent, so `neutral` recolours the badge's primary instead. -->
  <civitai-badge
    variant="filled"
    color={badge.intent === 'neutral' ? '' : badge.intent}
    style={badge.intent === 'neutral' ? '--civitai-color-primary: var(--civitai-color-gray-7)' : undefined}
    class="shrink-0 {className}"
  >
    <span class="inline-flex items-center gap-1.5">
      <span class="size-1.5 rounded-full bg-current {badge.pulse ? 'animate-pulse' : ''}"></span>
      {badge.label}
    </span>
  </civitai-badge>
{:else}
  <span
    class="inline-flex shrink-0 items-center gap-1.5 rounded px-2.5 py-1 text-xs font-semibold {badge.cls} {className}"
  >
    <span
      class="h-1.5 w-1.5 rounded-full {badge.dot} {badge.pulse ? 'animate-pulse' : ''}"
    ></span>{badge.label}
  </span>
{/if}
