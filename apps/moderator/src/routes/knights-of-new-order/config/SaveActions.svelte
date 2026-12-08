<script lang="ts">
  import { Button } from '@civitai/ui/components/ui/button/index.js';

  let {
    count,
    invalid,
    submitting,
    onsave,
    ondiscard,
  }: {
    count: number;
    /** How many fields block the save. */
    invalid: number;
    submitting: boolean;
    onsave: () => void;
    ondiscard: () => void;
  } = $props();
</script>

<div class="flex flex-col gap-1 sm:items-end">
  <div class="flex gap-2">
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={submitting}
      onclick={ondiscard}
      data-touch-target
    >
      Discard
    </Button>
    <Button
      type="button"
      size="sm"
      disabled={submitting || invalid > 0}
      onclick={onsave}
      data-touch-target
    >
      {submitting ? 'Saving…' : `Save ${count} ${count === 1 ? 'change' : 'changes'}`}
    </Button>
  </div>
  {#if invalid}
    <p class="text-xs text-red-300">
      Fix {invalid === 1 ? 'the field' : `${invalid} fields`} marked above to save.
    </p>
  {/if}
</div>
