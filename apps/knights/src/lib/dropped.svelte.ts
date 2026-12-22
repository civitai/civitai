import { untrack } from 'svelte';

/**
 * Marks a drop in `value` for `ms`: `to` is the value it dropped to while the mark lasts, else null. Only a drop seen while
 * the component is mounted counts, never the first read, so a page load does not animate a loss that happened elsewhere.
 */
export function dropped(value: () => number, ms: number) {
  let to = $state<number | null>(null);
  let seen = untrack(value);
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const now = value();
    untrack(() => {
      if (now < seen) {
        to = now;
        clearTimeout(timer);
        timer = setTimeout(() => (to = null), ms);
      }
      seen = now;
    });
  });
  $effect(() => () => clearTimeout(timer));
  return {
    get to() {
      return to;
    },
  };
}
