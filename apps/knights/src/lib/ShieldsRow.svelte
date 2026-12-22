<script lang="ts">
  import { dropped } from './dropped.svelte';
  import Icon from './Icon.svelte';

  let { shields, maxShields }: { shields: number; maxShields: number } = $props();

  const drop = dropped(() => shields, 1300);
</script>

<span
  class="shields"
  role="img"
  aria-label="{shields} of {maxShields} shields"
  title="A shield keeps your streak through one missed day or blocks the smite of a failed skill check."
>
  {#each { length: maxShields } as _, shield (shield)}
    <span class:held={shield < shields} class:breaking={drop.to === shield}><Icon name="shield" size={15} /></span>
  {/each}
</span>

<style>
  .shields {
    display: inline-flex;
    gap: 3px;
    color: var(--io-parchment-muted);
    white-space: nowrap;
  }
  .shields span {
    display: inline-flex;
  }
  .held {
    color: var(--io-gold);
  }
  .held :global(svg) {
    fill: color-mix(in srgb, var(--io-gold) 35%, transparent);
  }
  .breaking {
    animation: mo-shield-break var(--motion-milestone-max) var(--ease-in-out);
  }
</style>
