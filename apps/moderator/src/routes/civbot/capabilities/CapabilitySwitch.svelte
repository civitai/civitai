<script lang="ts">
  import { actionError } from '$lib/post-action';
  import { tick } from 'svelte';
  import { enhance } from '$app/forms';
  import { Badge } from '@civitai/ui/components/ui/badge/index.js';
  import { Switch } from '@civitai/ui/components/ui/switch/index.js';
  import { toast } from '@civitai/ui/components/ui/sonner/index.js';
  import SettingRow from '$lib/components/config/SettingRow.svelte';

  let {
    name,
    label,
    description,
    gates,
    noTools = false,
    on,
    canEdit,
  }: {
    name: string;
    label: string;
    description: string;
    /** What turning it off stops; empty for the brake. */
    gates: string[];
    noTools?: boolean;
    on: boolean;
    canEdit: boolean;
  } = $props();

  // The value posted while a save is in flight; the page data takes over again once it settles.
  let pending = $state<boolean | null>(null);
  const checked = $derived(pending ?? on);
  let form: HTMLFormElement;

  async function flip(value: boolean) {
    pending = value;
    // The hidden input must show the new value before the form posts it.
    await tick();
    form.requestSubmit();
  }
</script>

<form
  bind:this={form}
  method="POST"
  action="?/toggle"
  use:enhance={() => {
    return async ({ result, update }) => {
      if (result.type === 'success') toast.success(`${label} saved`);
      else
        toast.error(
          result.type === 'failure'
            ? actionError(result.data, 'The switch could not be saved.')
            : 'The switch could not be saved. Try again.'
        );
      await update({ reset: false });
      pending = null;
    };
  }}
>
  <input type="hidden" name="key" value={name} />
  <input type="hidden" name="on" value={checked ? 'on' : 'off'} />
  <SettingRow id="civbot-{name}" {label} {description}>
    <Switch
      id="civbot-{name}"
      aria-labelledby="civbot-{name}-label"
      bind:checked={() => checked, flip}
      disabled={!canEdit || pending !== null}
    />
  </SettingRow>
  {#if gates.length || noTools}
    <div class="-mt-1 flex flex-wrap items-center gap-1 pb-3">
      {#if noTools}<Badge variant="outline">No tools yet</Badge>{/if}
      {#each gates as gate (gate)}
        <code class="rounded bg-dark-6 px-1.5 py-0.5 text-xs text-dark-1">{gate}</code>
      {/each}
    </div>
  {/if}
</form>
