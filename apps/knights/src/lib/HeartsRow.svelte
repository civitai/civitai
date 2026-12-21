<script lang="ts">
  import { heartBackLine } from './chrome';
  import { dropped } from './dropped.svelte';

  let {
    hearts,
    maxHearts,
    heartBack = null,
  }: { hearts: number; maxHearts: number; heartBack?: { done: number; needed: number } | null } =
    $props();
  let back = $derived(heartBackLine(heartBack));

  const drop = dropped(() => hearts, 700);
  let drained = $derived(drop.to);
</script>

<span
  class="hearts"
  class:smitten={drained !== null}
  role="img"
  aria-label="{hearts} of {maxHearts} hearts left"
  title="Each smite costs a heart. Lose all {maxHearts} and your career resets.{back ? ` ${back}.` : ''}"
>
  {#each { length: maxHearts } as _, heart (heart)}
    <span aria-hidden="true" class:lost={heart >= hearts} class:draining={drained === heart}>{heart < hearts ? '♥' : '♡'}</span>
  {/each}
</span>

<style>
  .hearts {
    color: var(--io-crimson-text);
    letter-spacing: 0.15em;
    white-space: nowrap;
  }
  .lost {
    color: var(--io-parchment-muted);
  }
  .hearts span {
    display: inline-block;
  }
  .draining {
    animation: mo-heart-drain var(--motion-milestone-min) var(--ease-in-out) both;
  }
  .smitten {
    animation: mo-smite-flash 400ms var(--ease-out-quart);
  }
</style>
