<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Button } from '@civitai/ui/components/ui/button/index.js';
  import * as Tooltip from '@civitai/ui/components/ui/tooltip/index.js';

  let {
    id,
    label,
    description,
    custom,
    defaultValue,
    defaultHint,
    error = null,
    onreset,
    children,
  }: {
    id: string;
    label: string;
    description: string;
    /** Null for a row with no Knights default (it is always saved). */
    custom?: boolean | null;
    /** The built-in default as the control shows it, e.g. "5%", read on the badge. */
    defaultValue?: string;
    defaultHint?: string;
    error?: string | null;
    onreset?: () => void;
    children: Snippet;
  } = $props();

  const badge = $derived(
    custom ? 'Custom' : defaultValue === undefined ? 'Default' : `Default (${defaultValue})`
  );
  const tip = $derived(
    custom
      ? 'Saved on this page.'
      : (defaultHint ?? "Knights' built-in default, used while nothing is saved here.")
  );
</script>

<div class="grid gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-6">
  <div class="min-w-0">
    <div class="flex flex-wrap items-center gap-2">
      <span id="{id}-label" class="text-sm font-medium text-dark-0">{label}</span>
      {#if custom !== undefined && custom !== null}
        <Tooltip.Provider delayDuration={200}>
          <Tooltip.Root>
            <Tooltip.Trigger>
              {#snippet child({ props })}
                <!-- A button, so keyboard users can reach the tooltip; it does nothing on click. -->
                <button
                  {...props}
                  type="button"
                  class="inline-flex min-h-6 items-center rounded-4xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <Badge variant={custom ? 'secondary' : 'outline'}>{badge}</Badge>
                </button>
              {/snippet}
            </Tooltip.Trigger>
            <Tooltip.Content class="max-w-xs">
              {tip}
            </Tooltip.Content>
          </Tooltip.Root>
        </Tooltip.Provider>
      {/if}
    </div>
    <p class="text-xs text-dark-2">{description}</p>
    {#if error}<p class="text-xs text-red-300" id="{id}-error">{error}</p>{/if}
  </div>
  <div class="flex items-center gap-1 sm:justify-end">
    {@render children()}
    <!-- A fixed slot, so controls stay in one column whether or not a row can be reset. -->
    <div class="flex w-16 shrink-0 justify-end">
      {#if custom && onreset}
        <Tooltip.Provider delayDuration={200}>
          <Tooltip.Root>
            <Tooltip.Trigger>
              {#snippet child({ props })}
                <Button
                  {...props}
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Reset {label} to default"
                  onclick={onreset}
                  data-touch-target
                >
                  Reset
                </Button>
              {/snippet}
            </Tooltip.Trigger>
            <Tooltip.Content>
              Use the default{defaultValue === undefined ? '' : ` (${defaultValue})`}
            </Tooltip.Content>
          </Tooltip.Root>
        </Tooltip.Provider>
      {/if}
    </div>
  </div>
</div>
