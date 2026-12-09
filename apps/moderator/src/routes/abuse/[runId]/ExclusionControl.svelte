<script lang="ts">
  import { enhance } from '$app/forms';

  let {
    excluded,
    unchecked,
  }: {
    /** This card's accounts that are excluded now; `null` when the exclusion read failed. */
    excluded: number[] | null;
    /** Accounts the capped exclusion list could not speak for. */
    unchecked: number[];
  } = $props();
</script>

{#if unchecked.length}
  <p class="text-dark-2 mt-4 text-sm">
    Could not check whether {unchecked.length === 1 ? 'account' : 'accounts'}
    {unchecked.join(', ')}
    {unchecked.length === 1 ? 'is' : 'are'} excluded from reaction metrics.
  </p>
{/if}
{#if excluded === null}
  <p class="text-dark-2 mt-4 text-sm">
    Could not check whether these accounts are excluded from reaction metrics.
  </p>
{:else if excluded.length}
  <div class="border-dark-4 mt-4 space-y-2 border-t pt-4">
    {#each excluded as userId (userId)}
      <form
        method="POST"
        action="?/undoExclusion"
        use:enhance={() =>
          async ({ result, update }) =>
            update({ invalidateAll: result.type === 'success' })}
        class="flex flex-wrap items-center gap-3"
      >
        <input type="hidden" name="userId" value={userId} />
        <span class="text-sm">Account {userId} is excluded from reaction metrics.</span>
        <button
          type="submit"
          class="border-dark-4 hover:bg-dark-5 rounded border px-3 py-1 text-sm font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >Undo exclusion</button
        >
      </form>
    {/each}
  </div>
{/if}
