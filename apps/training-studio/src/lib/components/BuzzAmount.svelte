<script lang="ts">
  import { IconBoltFilled } from '@tabler/icons-svelte';
  import type { ChargeSplit } from '$lib/mature-charge';

  // A price drawn as the Buzz actually charged: a blue bolt for the Blue part, then the paid account's
  // colour for the rest; a run Blue no longer reaches is all paid colour. Without a split it is one amount in
  // the theme's `buzz` colour, as before.
  let {
    amount,
    split = null,
    size = 15,
    class: className = '',
  }: { amount: number; split?: ChargeSplit | null; size?: number; class?: string } = $props();

  const restClass = $derived(split?.currency === 'green' ? 'text-emerald-400' : 'text-yellow-400');
</script>

{#if split && split.blue > 0}
  <span class="inline-flex flex-wrap items-baseline gap-x-1.5 {className}">
    <span class="text-blue-400" data-buzz="blue"
      ><IconBoltFilled {size} stroke={2} class="mb-px inline" />{split.blue.toLocaleString()}</span
    >
    {#if split.rest > 0}
      <span class={restClass} data-buzz={split.currency}
        >+ <IconBoltFilled {size} stroke={2} class="mb-px inline" />{split.rest.toLocaleString()}</span
      >
    {/if}
  </span>
{:else}
  <span class="{split ? restClass : 'text-buzz'} {className}" data-buzz="paid"
    ><IconBoltFilled {size} stroke={2} class="mb-px inline" />{amount.toLocaleString()}</span
  >
{/if}
