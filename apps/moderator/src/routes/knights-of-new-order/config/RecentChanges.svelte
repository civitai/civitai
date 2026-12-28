<script lang="ts" generics="T">
  import * as Collapsible from '@civitai/ui/components/ui/collapsible/index.js';
  import type { ConfigChange } from '$lib/server/knights/config-audit';

  let {
    lastChange,
    summary,
  }: {
    lastChange: ConfigChange<T> | null;
    summary: (before: T | null, after: T | null) => string;
  } = $props();

  let open = $state(false);
  const who = (change: ConfigChange<T>) =>
    change.moderatorUsername ?? (change.moderatorId ? `#${change.moderatorId}` : 'unknown');
</script>

{#if lastChange}
  <Collapsible.Root bind:open class="text-xs text-dark-2">
    <Collapsible.Trigger class="cursor-pointer text-left hover:text-dark-0" data-touch-target>
      Recent changes: last changed {lastChange.at.toISOString().slice(0, 16).replace('T', ' ')} UTC by
      {who(lastChange)} · <span class="underline">{open ? 'Hide' : 'Show'} details</span>
    </Collapsible.Trigger>
    <Collapsible.Content>
      <p class="mt-1">{summary(lastChange.before, lastChange.after)}.</p>
    </Collapsible.Content>
  </Collapsible.Root>
{:else}
  <p class="text-xs text-dark-2">No change has been recorded yet.</p>
{/if}
