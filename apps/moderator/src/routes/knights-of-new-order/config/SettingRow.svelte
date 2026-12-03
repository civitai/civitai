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
    env,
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
    /** The Knights environment variable that can override the default, named in the badge tooltip. */
    env?: string;
    /** The built-in default as the control shows it, e.g. "5%", read on the badge. */
    defaultValue?: string;
    /** The badge tooltip for a default no environment variable overrides. */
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
      : (defaultHint ?? 'Built-in default.')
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
                <span {...props} class="inline-flex">
                  <Badge variant={custom ? 'secondary' : 'outline'}>{badge}</Badge>
                </span>
              {/snippet}
            </Tooltip.Trigger>
            <Tooltip.Content class="max-w-xs">
              {#if !custom && env}
                <p>
                  Knights' built-in default. <code class="break-all">{env}</code> on the Knights server
                  overrides it when set; this page can't see that.
                </p>
              {:else}
                {tip}
              {/if}
            </Tooltip.Content>
          </Tooltip.Root>
        </Tooltip.Provider>
      {/if}
    </div>
    <p class="text-xs text-dark-2">{description}</p>
    {#if error}<p class="text-xs text-red-400" id="{id}-error">{error}</p>{/if}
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
                <Button {...props} type="button" variant="ghost" size="sm" onclick={onreset} data-touch-target>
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
