<script lang="ts">
  import { clipboardFeedback } from '$lib/clipboard.svelte';
  import { LINK_CLASS } from '$lib/format';

  // An inline "Copy" link for a value the page does not spell out (an id), with its outcome in place.
  let {
    text,
    label = 'Copy',
    ariaLabel,
  }: { text: string; label?: string; ariaLabel?: string } = $props();

  const clipboard = clipboardFeedback();
</script>

<button
  type="button"
  class="text-xs {LINK_CLASS}"
  title={text}
  aria-label={ariaLabel}
  onclick={() => clipboard.copy(text, 'text')}
>
  {clipboard.copied('text') ? 'Copied' : clipboard.failed('text') ? 'Copy failed' : label}
</button>
